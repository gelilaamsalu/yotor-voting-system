import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../db/pool';
import { broadcastElectionUpdate } from '../ws/broadcast';

export type ElectionStatus = 'DRAFT' | 'SCHEDULED' | 'OPEN' | 'CLOSED' | 'PUBLISHED';

// BR-01: DRAFT -> SCHEDULED -> OPEN -> CLOSED -> PUBLISHED (DRAFT may open directly; spec route
// /open accepts DRAFT or SCHEDULED).
export const VALID_TRANSITIONS: Record<ElectionStatus, ElectionStatus[]> = {
  DRAFT: ['SCHEDULED', 'OPEN'],
  SCHEDULED: ['OPEN'],
  OPEN: ['CLOSED'],
  CLOSED: ['PUBLISHED'],
  PUBLISHED: [],
};

type Failure = { error: readonly [number, string, string] };
type Success<T> = { data: T };

export interface TransitionOptions {
  reason?: string | null;
  /** BR-09: admin confirms the physical tally has been reconciled. Required to publish. */
  reconciled?: boolean;
  /** true when the backend (not an admin) triggers the change, e.g. closing at ends_at */
  auto?: boolean;
}

export async function transitionInTx(
  client: PoolClient,
  electionId: string,
  target: ElectionStatus,
  actorId: string | null,
  opts: TransitionOptions = {}
): Promise<Failure | Success<Record<string, unknown>>> {
  const elRes = await client.query(`SELECT * FROM elections WHERE id = $1 FOR UPDATE`, [electionId]);
  if (elRes.rows.length === 0) return { error: [404, 'NOT_FOUND', 'Election not found'] as const };

  const current = elRes.rows[0];
  const allowed = VALID_TRANSITIONS[current.status as ElectionStatus] || [];
  if (!allowed.includes(target)) {
    return { error: [409, 'INVALID_TRANSITION', `Cannot transition from ${current.status} to ${target}`] as const };
  }

  if (target === 'OPEN') {
    const cand = await client.query(
      `SELECT COUNT(*)::int AS count FROM candidates WHERE election_id = $1 AND is_active = true`,
      [electionId]
    );
    if (cand.rows[0].count < 2) {
      return { error: [409, 'INSUFFICIENT_CANDIDATES', 'At least 2 active candidates are required to open voting'] as const };
    }
    if (new Date(current.ends_at) <= new Date()) {
      return { error: [409, 'SCHEDULE_ENDED', 'The scheduled end time has already passed; extend the schedule first'] as const };
    }
  }

  if (target === 'PUBLISHED') {
    // BR-09: public results only after CLOSED and explicit reconciliation confirmation.
    if (!opts.reconciled) {
      return { error: [409, 'RECONCILIATION_REQUIRED', 'Confirm that the physical tally has been reconciled before publishing'] as const };
    }
    const neg = await client.query(
      `SELECT 1 FROM (
         SELECT candidate_id, SUM(vote_delta) AS total
         FROM manual_vote_batches WHERE election_id = $1 GROUP BY candidate_id
       ) t WHERE t.total < 0 LIMIT 1`,
      [electionId]
    );
    if (neg.rows.length > 0) {
      return { error: [409, 'NEGATIVE_TALLY', 'A candidate has a negative on-site tally; fix it before publishing'] as const };
    }
  }

  const upd = await client.query(
    `UPDATE elections
     SET status = $1::varchar,
         published_at = CASE WHEN $1::text = 'PUBLISHED' THEN now() ELSE published_at END,
         updated_at = now()
     WHERE id = $2
     RETURNING id, title, starts_at, ends_at, status, published_at`,
    [target, electionId]
  );

  await client.query(
    `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
     VALUES ($1, $2, 'ELECTION_STATUS_CHANGED', $2, $3::jsonb)`,
    [
      actorId,
      electionId,
      JSON.stringify({
        from: current.status,
        to: target,
        reason: opts.reason || null,
        reconciled: target === 'PUBLISHED' ? true : undefined,
        automatic: opts.auto || undefined,
      }),
    ]
  );

  return { data: upd.rows[0] };
}

export async function transitionElection(
  electionId: string,
  target: ElectionStatus,
  actorId: string | null,
  opts: TransitionOptions = {}
) {
  const outcome = await withTransaction((client) => transitionInTx(client, electionId, target, actorId, opts));
  if ('data' in outcome) {
    // Only after COMMIT (spec section 11)
    await broadcastElectionUpdate(electionId, 'election.status_changed');
    if (target === 'PUBLISHED') await broadcastElectionUpdate(electionId, 'election.results_published');
  }
  return outcome;
}

export interface ScheduleInput {
  startsAt: string;
  endsAt: string;
  reason: string;
}

/** BR-06: schedule edits require a reason and are audited. Allowed while DRAFT, SCHEDULED or OPEN. */
export async function updateSchedule(electionId: string, actorId: string, input: ScheduleInput) {
  const outcome = await withTransaction(async (client): Promise<Failure | Success<Record<string, unknown>>> => {
    const cur = await client.query(
      `SELECT status, starts_at, ends_at FROM elections WHERE id = $1 FOR UPDATE`,
      [electionId]
    );
    if (cur.rows.length === 0) return { error: [404, 'NOT_FOUND', 'Election not found'] as const };
    const row = cur.rows[0];
    if (!['DRAFT', 'SCHEDULED', 'OPEN'].includes(row.status)) {
      return { error: [409, 'INVALID_STATE', 'Schedule can only be changed before the election is closed'] as const };
    }
    const newStart = new Date(input.startsAt);
    const newEnd = new Date(input.endsAt);
    if (newEnd <= newStart) {
      return { error: [400, 'INVALID_SCHEDULE', 'endsAt must be after startsAt'] as const };
    }
    if (row.status === 'OPEN') {
      if (newStart.getTime() !== new Date(row.starts_at).getTime()) {
        return { error: [409, 'INVALID_STATE', 'Start time cannot change once voting is open; only the end time can be extended'] as const };
      }
      if (newEnd <= new Date()) {
        return { error: [400, 'INVALID_SCHEDULE', 'New end time must be in the future while voting is open'] as const };
      }
    }
    const upd = await client.query(
      `UPDATE elections SET starts_at = $1, ends_at = $2, updated_at = now()
       WHERE id = $3 RETURNING id, title, starts_at, ends_at, status`,
      [input.startsAt, input.endsAt, electionId]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
       VALUES ($1, $2, 'ELECTION_SCHEDULE_UPDATED', $2, $3::jsonb)`,
      [
        actorId,
        electionId,
        JSON.stringify({
          previous: { startsAt: row.starts_at, endsAt: row.ends_at },
          next: { startsAt: input.startsAt, endsAt: input.endsAt },
          reason: input.reason,
        }),
      ]
    );
    return { data: upd.rows[0] };
  });
  if ('data' in outcome) await broadcastElectionUpdate(electionId, 'election.status_changed');
  return outcome;
}

/** BR-08: the backend closes OPEN elections once ends_at passes. */
export async function closeExpiredElections(): Promise<number> {
  const due = await pool.query(`SELECT id FROM elections WHERE status = 'OPEN' AND ends_at <= now()`);
  let closed = 0;
  for (const row of due.rows) {
    const res = await transitionElection(row.id, 'CLOSED', null, { auto: true, reason: 'Scheduled end time reached' });
    if ('data' in res) closed += 1;
  }
  return closed;
}

export function startScheduler(intervalMs = 15_000): NodeJS.Timeout {
  const timer = setInterval(() => {
    closeExpiredElections().catch((err) => console.error('scheduler error', err));
  }, intervalMs);
  timer.unref();
  return timer;
}
