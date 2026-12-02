import { Router } from 'express';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool';
import { AuthRequest, requireRole } from '../middleware/auth';
import { sendError, sendOk } from '../utils/http';
import { broadcastElectionUpdate } from '../ws/broadcast';

export const manualVotesRouter = Router();

const MAX_TALLY = 2_000_000_000; // stay inside Postgres integer range (BR: reject total overflow)

type Failure = { error: readonly [number, string, string] };

interface EntryInput {
  electionId: string;
  actorId: string;
  candidateId: string;
  batchReference: string;
  entryType: 'BATCH' | 'CORRECTION';
  voteDelta: number;
  reason?: string | null;
  correctsBatchId?: string | null;
}

/**
 * Appends one ledger row (BR-03/04/12). Runs in a single transaction with the election row
 * locked, so concurrent writes serialise and the "never below zero" check cannot race.
 */
async function recordEntry(client: PoolClient, input: EntryInput): Promise<Failure | { data: Record<string, unknown> }> {
  const { electionId, actorId, entryType, voteDelta } = input;
  let candidateId = input.candidateId;

  const elRes = await client.query(`SELECT status FROM elections WHERE id = $1 FOR UPDATE`, [electionId]);
  if (elRes.rows.length === 0) return { error: [404, 'NOT_FOUND', 'Election not found'] as const };
  if (!['OPEN', 'CLOSED'].includes(elRes.rows[0].status)) {
    return { error: [409, 'INVALID_STATE', 'Manual votes can only be entered when election is OPEN or CLOSED'] as const };
  }

  if (entryType === 'CORRECTION' && input.correctsBatchId) {
    const orig = await client.query(
      `SELECT id, candidate_id, entry_type, vote_delta FROM manual_vote_batches WHERE id = $1 AND election_id = $2`,
      [input.correctsBatchId, electionId]
    );
    if (orig.rows.length === 0) return { error: [404, 'BATCH_NOT_FOUND', 'Original batch not found in this election'] as const };
    if (orig.rows[0].entry_type !== 'BATCH') {
      return { error: [400, 'INVALID_TARGET', 'Corrections must target an original batch, not another correction'] as const };
    }
    // The correction always applies to the original batch's candidate (same election/candidate rule).
    if (input.candidateId && input.candidateId !== orig.rows[0].candidate_id) {
      return { error: [400, 'CANDIDATE_MISMATCH', 'Correction candidate differs from the original batch'] as const };
    }
    candidateId = orig.rows[0].candidate_id;

    const net = await client.query(
      `SELECT COALESCE(SUM(vote_delta), 0)::int AS total FROM manual_vote_batches
       WHERE id = $1 OR corrects_batch_id = $1`,
      [input.correctsBatchId]
    );
    if (net.rows[0].total + voteDelta < 0) {
      return { error: [400, 'NEGATIVE_BATCH', 'Correction would make this batch negative'] as const };
    }
  }

  const candRes = await client.query(
    `SELECT id FROM candidates WHERE id = $1 AND election_id = $2 AND is_active = true`,
    [candidateId, electionId]
  );
  if (candRes.rows.length === 0) {
    return { error: [400, 'INVALID_CANDIDATE', 'Candidate does not belong to this election'] as const };
  }

  const sumRes = await client.query(
    `SELECT COALESCE(SUM(vote_delta), 0)::bigint AS current_total
     FROM manual_vote_batches WHERE election_id = $1 AND candidate_id = $2`,
    [electionId, candidateId]
  );
  const next = Number(sumRes.rows[0].current_total) + voteDelta;
  if (next < 0) {
    return { error: [400, 'NEGATIVE_TOTAL', 'Correction would reduce candidate on-site votes below zero'] as const };
  }
  if (next > MAX_TALLY) {
    return { error: [400, 'TOTAL_OVERFLOW', 'Resulting on-site total is too large'] as const };
  }

  try {
    const ins = await client.query(
      `INSERT INTO manual_vote_batches
         (election_id, candidate_id, batch_reference, entry_type, vote_delta, corrects_batch_id, reason, entered_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, election_id, candidate_id, batch_reference, entry_type, vote_delta,
                 corrects_batch_id, reason, entered_at`,
      [
        electionId,
        candidateId,
        input.batchReference.trim(),
        entryType,
        voteDelta,
        input.correctsBatchId ?? null,
        input.reason?.trim() || null,
        actorId,
      ]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        actorId,
        electionId,
        entryType === 'BATCH' ? 'MANUAL_BATCH_RECORDED' : 'MANUAL_VOTE_CORRECTED',
        ins.rows[0].id,
        JSON.stringify({
          candidateId,
          batchReference: input.batchReference.trim(),
          voteDelta,
          correctsBatchId: input.correctsBatchId ?? null,
          reason: input.reason ?? null,
        }),
      ]
    );
    return { data: ins.rows[0] };
  } catch (err: unknown) {
    if (typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505') {
      // UNIQUE (election_id, batch_reference): a repeated reference adds zero votes.
      return { error: [409, 'DUPLICATE_BATCH_REF', 'This batchReference has already been recorded for this election'] as const };
    }
    throw err;
  }
}

async function finish(res: Response, electionId: string, outcome: Failure | { data: Record<string, unknown> }, shape?: (row: Record<string, unknown>) => unknown) {
  if ('error' in outcome) return sendError(res, outcome.error[0], outcome.error[1], outcome.error[2]);
  await broadcastElectionUpdate(electionId, 'election.counts_changed');
  const row = outcome.data;
  return sendOk(res, shape ? shape(row) : row, undefined, 201);
}

const uuid = z.string().uuid();

// ---- Spec routes -------------------------------------------------------------------------

const batchSchema = z.object({
  candidateId: uuid,
  batchReference: z.string().trim().min(2).max(80),
  votes: z.number().int().positive().max(MAX_TALLY),
});

manualVotesRouter.post('/admin/elections/:id/batches', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const parsed = batchSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'Provide candidateId, batchReference and a positive integer "votes"');
  }
  const electionId = req.params.id as string;
  const outcome = await withTransaction((client) =>
    recordEntry(client, {
      electionId,
      actorId: req.user!.id,
      candidateId: parsed.data.candidateId,
      batchReference: parsed.data.batchReference,
      entryType: 'BATCH',
      voteDelta: parsed.data.votes,
    })
  );
  return finish(res, electionId, outcome, (r) => ({ status: 'RECORDED', votesAdded: r.vote_delta, id: r.id }));
});

const correctionSchema = z.object({
  voteDelta: z.number().int().refine((n) => n !== 0, 'voteDelta cannot be 0'),
  reason: z.string().trim().min(3).max(500),
  batchReference: z.string().trim().min(2).max(80),
});

manualVotesRouter.post(
  '/admin/elections/:id/batches/:batchId/corrections',
  requireRole('ADMIN'),
  async (req: AuthRequest, res) => {
    const parsed = correctionSchema.safeParse(req.body);
    if (!parsed.success || !uuid.safeParse(req.params.batchId).success) {
      return sendError(res, 400, 'INVALID_INPUT', 'Provide a non-zero integer voteDelta, a reason and a unique batchReference');
    }
    const electionId = req.params.id as string;
    const outcome = await withTransaction((client) =>
      recordEntry(client, {
        electionId,
        actorId: req.user!.id,
        candidateId: '',
        batchReference: parsed.data.batchReference,
        entryType: 'CORRECTION',
        voteDelta: parsed.data.voteDelta,
        reason: parsed.data.reason,
        correctsBatchId: req.params.batchId as string,
      })
    );
    return finish(res, electionId, outcome, (r) => ({ status: 'RECORDED', delta: r.vote_delta, id: r.id }));
  }
);

const historyQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

async function listEntries(req: AuthRequest, res: Response, paginate: boolean) {
  const electionId = req.params.id as string;
  const q = historyQuery.safeParse(req.query);
  if (!q.success) return sendError(res, 400, 'INVALID_INPUT', 'Invalid pagination parameters');
  const { page, pageSize } = q.data;
  const sql = `SELECT m.id, m.batch_reference, m.entry_type, m.vote_delta, m.reason, m.entered_at,
                      m.corrects_batch_id, c.id AS candidate_id, c.full_name AS candidate_name,
                      u.full_name AS entered_by_name
               FROM manual_vote_batches m
               JOIN candidates c ON c.id = m.candidate_id
               JOIN users u ON u.id = m.entered_by
               WHERE m.election_id = $1
               ORDER BY m.entered_at DESC, m.id`;
  if (!paginate) return sendOk(res, (await pool.query(sql, [electionId])).rows);
  const [rows, total] = await Promise.all([
    pool.query(`${sql} LIMIT $2 OFFSET $3`, [electionId, pageSize, (page - 1) * pageSize]),
    pool.query(`SELECT COUNT(*)::int AS n FROM manual_vote_batches WHERE election_id = $1`, [electionId]),
  ]);
  return sendOk(res, rows.rows, { page, pageSize, total: total.rows[0].n });
}

manualVotesRouter.get('/admin/elections/:id/batches', requireRole('ADMIN'), (req, res) =>
  listEntries(req as AuthRequest, res, true)
);

// Per-candidate online / on-site / combined totals (spec: GET /admin/elections/:id/counts)
manualVotesRouter.get('/admin/elections/:id/counts', requireRole('ADMIN'), async (req, res) => {
  const electionId = req.params.id as string;
  const result = await pool.query(
    `SELECT c.id AS "candidateId", c.full_name AS "fullName",
            COALESCE(ob.n, 0)::int AS "onlineVotes",
            COALESCE(mb.n, 0)::int AS "onsiteVotes",
            (COALESCE(ob.n, 0) + COALESCE(mb.n, 0))::int AS "combinedVotes"
     FROM candidates c
     LEFT JOIN (SELECT candidate_id, COUNT(*) AS n FROM online_ballots WHERE election_id = $1 GROUP BY candidate_id) ob
       ON ob.candidate_id = c.id
     LEFT JOIN (SELECT candidate_id, SUM(vote_delta) AS n FROM manual_vote_batches WHERE election_id = $1 GROUP BY candidate_id) mb
       ON mb.candidate_id = c.id
     WHERE c.election_id = $1 AND c.is_active = true
     ORDER BY c.display_order, c.full_name`,
    [electionId]
  );
  const rows = result.rows;
  const sum = (k: string) => rows.reduce((a, r) => a + r[k], 0);
  return sendOk(res, {
    candidates: rows,
    totals: { onlineVotes: sum('onlineVotes'), onsiteVotes: sum('onsiteVotes'), combinedVotes: sum('combinedVotes') },
  });
});

// ---- Routes the current admin UI uses (kept working) -------------------------------------

const legacySchema = z.object({
  candidateId: uuid,
  batchReference: z.string().trim().min(2).max(80),
  entryType: z.enum(['BATCH', 'CORRECTION']).default('BATCH'),
  voteDelta: z.number().int().refine((n) => n !== 0, 'voteDelta cannot be 0'),
  reason: z.string().max(500).optional(),
  correctsBatchId: uuid.optional(),
});

manualVotesRouter.get('/admin/elections/:id/manual-votes', requireRole('ADMIN'), (req, res) =>
  listEntries(req as AuthRequest, res, false)
);

manualVotesRouter.post('/admin/elections/:id/manual-votes', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const parsed = legacySchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'Provide candidateId, batchReference, entryType and a non-zero integer voteDelta');
  }
  const d = parsed.data;
  if (d.entryType === 'BATCH' && d.voteDelta <= 0) {
    return sendError(res, 400, 'INVALID_DELTA', 'BATCH entries must have a positive voteDelta');
  }
  if (d.entryType === 'CORRECTION') {
    if (!d.reason || d.reason.trim().length < 3) {
      return sendError(res, 400, 'REASON_REQUIRED', 'CORRECTION entries require a descriptive reason');
    }
    if (!d.correctsBatchId) {
      return sendError(res, 400, 'BATCH_REQUIRED', 'Choose the original batch this correction applies to');
    }
  }
  const electionId = req.params.id as string;
  const outcome = await withTransaction((client) =>
    recordEntry(client, {
      electionId,
      actorId: req.user!.id,
      candidateId: d.candidateId,
      batchReference: d.batchReference,
      entryType: d.entryType,
      voteDelta: d.voteDelta,
      reason: d.reason,
      correctsBatchId: d.correctsBatchId,
    })
  );
  return finish(res, electionId, outcome);
});
