import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool';
import { AuthRequest, requireRole } from '../middleware/auth';
import { sendError, sendOk } from '../utils/http';
import { broadcastElectionUpdate } from '../ws/broadcast';

export const electionsRouter = Router();

const VALID_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ['SCHEDULED', 'OPEN'],
  SCHEDULED: ['OPEN'],
  OPEN: ['CLOSED'],
  CLOSED: ['PUBLISHED'],
  PUBLISHED: [],
};

// Admin: List all elections
electionsRouter.get('/admin/elections', requireRole('ADMIN'), async (_req, res) => {
  const result = await pool.query(
    `SELECT id, title, starts_at, ends_at, status, published_at, created_at
     FROM elections
     ORDER BY created_at DESC`
  );
  return sendOk(res, result.rows);
});

// Admin: Get full election details + candidates + turnout breakdown
electionsRouter.get('/admin/elections/:id', requireRole('ADMIN'), async (req, res) => {
  const electionId = req.params.id;
  const elRes = await pool.query(`SELECT * FROM elections WHERE id = $1`, [electionId]);
  if (elRes.rows.length === 0) return sendError(res, 404, 'NOT_FOUND', 'Election not found');

  const candRes = await pool.query(
    `SELECT c.id, c.full_name, c.display_order, c.is_active,
            COALESCE(ob.online_count, 0)::int AS online_votes,
            COALESCE(mb.onsite_count, 0)::int AS onsite_votes,
            (COALESCE(ob.online_count, 0) + COALESCE(mb.onsite_count, 0))::int AS combined_votes
     FROM candidates c
     LEFT JOIN (
       SELECT candidate_id, COUNT(*) AS online_count FROM online_ballots WHERE election_id = $1 GROUP BY candidate_id
     ) ob ON ob.candidate_id = c.id
     LEFT JOIN (
       SELECT candidate_id, SUM(vote_delta) AS onsite_count FROM manual_vote_batches WHERE election_id = $1 GROUP BY candidate_id
     ) mb ON mb.candidate_id = c.id
     WHERE c.election_id = $1
     ORDER BY c.display_order ASC, c.full_name ASC`,
    [electionId]
  );

  const statsRes = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM voter_eligibility WHERE election_id = $1 AND eligible = true) AS eligible_remote_voters,
       (SELECT COUNT(*)::int FROM voter_participation WHERE election_id = $1) AS remote_ballots_cast,
       (SELECT COALESCE(SUM(vote_delta), 0)::int FROM manual_vote_batches WHERE election_id = $1) AS onsite_votes_recorded`,
    [electionId]
  );

  return sendOk(res, {
    election: elRes.rows[0],
    candidates: candRes.rows,
    stats: statsRes.rows[0],
  });
});

// Admin: Create draft election
const createElectionSchema = z.object({
  title: z.string().min(3).max(200),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
});

electionsRouter.post('/admin/elections', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const parsed = createElectionSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'Provide title, startsAt, and endsAt in ISO-8601 UTC format');
  }

  const { title, startsAt, endsAt } = parsed.data;
  if (new Date(endsAt) <= new Date(startsAt)) {
    return sendError(res, 400, 'INVALID_SCHEDULE', 'endsAt must be after startsAt');
  }

  const election = await withTransaction(async (client) => {
    const ins = await client.query(
      `INSERT INTO elections (title, starts_at, ends_at, status, created_by)
       VALUES ($1, $2, $3, 'DRAFT', $4)
       RETURNING id, title, starts_at, ends_at, status, created_at`,
      [title, startsAt, endsAt, req.user!.id]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
       VALUES ($1, $2, 'ELECTION_CREATED', $2, $3::jsonb)`,
      [req.user!.id, ins.rows[0].id, JSON.stringify({ title, startsAt, endsAt })]
    );
    return ins.rows[0];
  });

  return sendOk(res, election, undefined, 201);
});

// Admin: Update schedule before OPEN
const updateScheduleSchema = z.object({
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
  reason: z.string().min(3).max(500),
});

electionsRouter.patch('/admin/elections/:id/schedule', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const parsed = updateScheduleSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'Provide startsAt, endsAt, and a reason');
  }

  const { startsAt, endsAt, reason } = parsed.data;
  if (new Date(endsAt) <= new Date(startsAt)) {
    return sendError(res, 400, 'INVALID_SCHEDULE', 'endsAt must be after startsAt');
  }

  const electionId = req.params.id;
  const updated = await withTransaction(async (client) => {
    const cur = await client.query(`SELECT status, starts_at, ends_at FROM elections WHERE id = $1 FOR UPDATE`, [electionId]);
    if (cur.rows.length === 0) return { error: [404, 'NOT_FOUND', 'Election not found'] as const };
    if (!['DRAFT', 'SCHEDULED'].includes(cur.rows[0].status)) {
      return { error: [409, 'INVALID_STATE', 'Schedule can only be modified in DRAFT or SCHEDULED state'] as const };
    }

    const upd = await client.query(
      `UPDATE elections SET starts_at = $1, ends_at = $2, updated_at = now()
       WHERE id = $3 RETURNING id, title, starts_at, ends_at, status`,
      [startsAt, endsAt, electionId]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
       VALUES ($1, $2, 'ELECTION_SCHEDULE_UPDATED', $2, $3::jsonb)`,
      [req.user!.id, electionId, JSON.stringify({ previous: cur.rows[0], next: { startsAt, endsAt }, reason })]
    );
    return { data: upd.rows[0] };
  });

  if ('error' in updated) {
    return sendError(res, updated.error[0], updated.error[1], updated.error[2]);
  }
  return sendOk(res, updated.data);
});

// Admin: Transition election lifecycle state
const transitionSchema = z.object({
  status: z.enum(['SCHEDULED', 'OPEN', 'CLOSED', 'PUBLISHED']),
  reason: z.string().max(500).optional(),
});

electionsRouter.post('/admin/elections/:id/status', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const parsed = transitionSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'Provide target status (SCHEDULED, OPEN, CLOSED, PUBLISHED)');
  }

  const electionId = req.params.id;
  const targetStatus = parsed.data.status;

  const outcome = await withTransaction(async (client) => {
    const elRes = await client.query(`SELECT * FROM elections WHERE id = $1 FOR UPDATE`, [electionId]);
    if (elRes.rows.length === 0) return { error: [404, 'NOT_FOUND', 'Election not found'] as const };

    const current = elRes.rows[0];
    const allowed = VALID_TRANSITIONS[current.status] || [];
    if (!allowed.includes(targetStatus)) {
      return { error: [409, 'INVALID_TRANSITION', `Cannot transition from ${current.status} to ${targetStatus}`] as const };
    }

    // Require at least 2 active candidates before opening
    if (targetStatus === 'OPEN') {
      const candCount = await client.query(
        `SELECT COUNT(*)::int AS count FROM candidates WHERE election_id = $1 AND is_active = true`,
        [electionId]
      );
      if (candCount.rows[0].count < 2) {
        return { error: [409, 'INSUFFICIENT_CANDIDATES', 'At least 2 active candidates are required to open voting'] as const };
      }
    }

    const publishedAt = targetStatus === 'PUBLISHED' ? new Date().toISOString() : current.published_at;
    const upd = await client.query(
      `UPDATE elections
       SET status = $1, published_at = $2, updated_at = now()
       WHERE id = $3
       RETURNING id, title, starts_at, ends_at, status, published_at`,
      [targetStatus, publishedAt, electionId]
    );

    await client.query(
      `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
       VALUES ($1, $2, 'ELECTION_STATUS_CHANGED', $2, $3::jsonb)`,
      [req.user!.id, electionId, JSON.stringify({ from: current.status, to: targetStatus, reason: parsed.data.reason || null })]
    );

    return { data: upd.rows[0] };
  });

  if ('error' in outcome) {
    return sendError(res, outcome.error[0], outcome.error[1], outcome.error[2]);
  }

  await broadcastElectionUpdate(electionId, 'election.status_changed');
  return sendOk(res, outcome.data);
});

// Admin: Register candidate
const createCandidateSchema = z.object({
  fullName: z.string().min(2).max(160),
  displayOrder: z.number().int().default(0),
});

electionsRouter.post('/admin/elections/:id/candidates', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const parsed = createCandidateSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'Provide fullName and optional displayOrder');
  }

  const electionId = req.params.id;
  const { fullName, displayOrder } = parsed.data;

  const check = await pool.query(`SELECT status FROM elections WHERE id = $1`, [electionId]);
  if (check.rows.length === 0) return sendError(res, 404, 'NOT_FOUND', 'Election not found');
  if (!['DRAFT', 'SCHEDULED'].includes(check.rows[0].status)) {
    return sendError(res, 409, 'INVALID_STATE', 'Candidates can only be added in DRAFT or SCHEDULED state');
  }

  const candidate = await withTransaction(async (client) => {
    const ins = await client.query(
      `INSERT INTO candidates (election_id, full_name, display_order)
       VALUES ($1, $2, $3)
       RETURNING id, election_id, full_name, display_order, is_active`,
      [electionId, fullName, displayOrder]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
       VALUES ($1, $2, 'CANDIDATE_ADDED', $3, $4::jsonb)`,
      [req.user!.id, electionId, ins.rows[0].id, JSON.stringify({ fullName, displayOrder })]
    );
    return ins.rows[0];
  });

  return sendOk(res, candidate, undefined, 201);
});

// Public safe status endpoint (strictly hides candidate results before PUBLISHED)
electionsRouter.get('/elections/:id/public', async (req, res) => {
  const electionId = req.params.id;
  const elRes = await pool.query(
    `SELECT id, title, starts_at, ends_at, status, published_at FROM elections WHERE id = $1`,
    [electionId]
  );
  if (elRes.rows.length === 0) return sendError(res, 404, 'NOT_FOUND', 'Election not found');

  const election = elRes.rows[0];
  const onlineRes = await pool.query(`SELECT COUNT(*)::int AS count FROM online_ballots WHERE election_id = $1`, [electionId]);
  const onsiteRes = await pool.query(`SELECT COALESCE(SUM(vote_delta), 0)::int AS count FROM manual_vote_batches WHERE election_id = $1`, [electionId]);

  const onlineVotes = onlineRes.rows[0].count;
  const onsiteVotes = onsiteRes.rows[0].count;

  let results = null;
  if (election.status === 'PUBLISHED') {
    const candRes = await pool.query(
      `SELECT c.id, c.full_name, c.display_order,
              COALESCE(ob.online_count, 0)::int AS online_votes,
              COALESCE(mb.onsite_count, 0)::int AS onsite_votes,
              (COALESCE(ob.online_count, 0) + COALESCE(mb.onsite_count, 0))::int AS combined_votes
       FROM candidates c
       LEFT JOIN (
         SELECT candidate_id, COUNT(*) AS online_count FROM online_ballots WHERE election_id = $1 GROUP BY candidate_id
       ) ob ON ob.candidate_id = c.id
       LEFT JOIN (
         SELECT candidate_id, SUM(vote_delta) AS onsite_count FROM manual_vote_batches WHERE election_id = $1 GROUP BY candidate_id
       ) mb ON mb.candidate_id = c.id
       WHERE c.election_id = $1 AND c.is_active = true
       ORDER BY c.display_order ASC, c.full_name ASC`,
      [electionId]
    );
    results = candRes.rows;
  }

  return sendOk(res, {
    serverTime: new Date().toISOString(),
    election,
    turnout: {
      onlineVotes,
      onsiteVotes,
      combinedVotes: onlineVotes + onsiteVotes,
    },
    results,
  });
});