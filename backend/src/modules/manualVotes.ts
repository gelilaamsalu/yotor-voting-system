import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool';
import { AuthRequest, requireRole } from '../middleware/auth';
import { sendError, sendOk } from '../utils/http';
import { broadcastElectionUpdate } from '../ws/broadcast';

export const manualVotesRouter = Router();

const manualVoteSchema = z.object({
  candidateId: z.string().uuid(),
  batchReference: z.string().min(2).max(80),
  entryType: z.enum(['BATCH', 'CORRECTION']).default('BATCH'),
  voteDelta: z.number().int().refine((n) => n !== 0, 'voteDelta cannot be 0'),
  reason: z.string().max(500).optional(),
});

// Admin: List all manual vote ledger entries for an election
manualVotesRouter.get('/admin/elections/:id/manual-votes', requireRole('ADMIN'), async (req, res) => {
  const electionId = req.params.id;
  const result = await pool.query(
    `SELECT m.id, m.batch_reference, m.entry_type, m.vote_delta, m.reason, m.entered_at,
            c.id AS candidate_id, c.full_name AS candidate_name,
            u.full_name AS entered_by_name
     FROM manual_vote_batches m
     JOIN candidates c ON c.id = m.candidate_id
     JOIN users u ON u.id = m.entered_by
     WHERE m.election_id = $1
     ORDER BY m.entered_at DESC`,
    [electionId]
  );
  return sendOk(res, result.rows);
});

// Admin: Record a physical ballot batch or signed correction
manualVotesRouter.post('/admin/elections/:id/manual-votes', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const parsed = manualVoteSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'Provide candidateId, batchReference, entryType, and non-zero integer voteDelta');
  }

  const { candidateId, batchReference, entryType, voteDelta, reason } = parsed.data;
  const electionId = req.params.id;

  if (entryType === 'BATCH' && voteDelta <= 0) {
    return sendError(res, 400, 'INVALID_DELTA', 'BATCH entries must have a positive voteDelta');
  }
  if (entryType === 'CORRECTION' && (!reason || reason.trim().length < 3)) {
    return sendError(res, 400, 'REASON_REQUIRED', 'CORRECTION entries require a descriptive reason');
  }

  const outcome = await withTransaction(async (client) => {
    const elRes = await client.query(`SELECT status FROM elections WHERE id = $1 FOR UPDATE`, [electionId]);
    if (elRes.rows.length === 0) return { error: [404, 'NOT_FOUND', 'Election not found'] as const };
    if (!['OPEN', 'CLOSED'].includes(elRes.rows[0].status)) {
      return { error: [409, 'INVALID_STATE', 'Manual votes can only be entered when election is OPEN or CLOSED'] as const };
    }

    const candRes = await client.query(
      `SELECT id FROM candidates WHERE id = $1 AND election_id = $2 AND is_active = true`,
      [candidateId, electionId]
    );
    if (candRes.rows.length === 0) {
      return { error: [400, 'INVALID_CANDIDATE', 'Candidate does not belong to this election'] as const };
    }

    // Ensure candidate's manual vote total never drops below zero
    const sumRes = await client.query(
      `SELECT COALESCE(SUM(vote_delta), 0)::int AS current_total
       FROM manual_vote_batches
       WHERE election_id = $1 AND candidate_id = $2`,
      [electionId, candidateId]
    );
    if (sumRes.rows[0].current_total + voteDelta < 0) {
      return { error: [400, 'NEGATIVE_TOTAL', 'Correction would reduce candidate on-site votes below zero'] as const };
    }

    try {
      const ins = await client.query(
        `INSERT INTO manual_vote_batches (election_id, candidate_id, batch_reference, entry_type, vote_delta, reason, entered_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, election_id, candidate_id, batch_reference, entry_type, vote_delta, reason, entered_at`,
        [electionId, candidateId, batchReference.trim(), entryType, voteDelta, reason?.trim() || null, req.user!.id]
      );

      await client.query(
        `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          req.user!.id,
          electionId,
          entryType === 'BATCH' ? 'MANUAL_BATCH_RECORDED' : 'MANUAL_VOTE_CORRECTED',
          ins.rows[0].id,
          JSON.stringify({ candidateId, batchReference, entryType, voteDelta, reason: reason || null }),
        ]
      );

      return { data: ins.rows[0] };
    } catch (err: unknown) {
      if (typeof err === 'object' && err !== null && 'code' in err && (err as { code: string }).code === '23505') {
        return { error: [409, 'DUPLICATE_BATCH_REF', 'This batchReference has already been recorded for this election'] as const };
      }
      throw err;
    }
  });

  if ('error' in outcome) {
    return sendError(res, outcome.error[0], outcome.error[1], outcome.error[2]);
  }

  await broadcastElectionUpdate(electionId, 'turnout.updated');
  return sendOk(res, outcome.data, undefined, 201);
});