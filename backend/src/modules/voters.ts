import { Router } from 'express';
import crypto from 'crypto';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool';
import { AuthRequest, requireRole } from '../middleware/auth';
import { sendError, sendOk } from '../utils/http';
import { broadcastElectionUpdate } from '../ws/broadcast';

export const votersRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

function generateActivationToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

interface ParsedVoterRow {
  rowNumber: number;
  memberCode: string | null;
  fullName: string;
  email: string;
  canVoteOnline: boolean;
}

// Admin: Import eligible voters from .xlsx spreadsheet
votersRouter.post(
  '/admin/elections/:id/voters/import',
  requireRole('ADMIN'),
  upload.single('file'),
  async (req: AuthRequest, res) => {
    const electionId = req.params.id;
    if (!req.file) {
      return sendError(res, 400, 'FILE_REQUIRED', 'Upload an .xlsx file in the "file" field');
    }

    const elRes = await pool.query(`SELECT id, status FROM elections WHERE id = $1`, [electionId]);
    if (elRes.rows.length === 0) return sendError(res, 404, 'NOT_FOUND', 'Election not found');
    if (['CLOSED', 'PUBLISHED'].includes(elRes.rows[0].status)) {
      return sendError(res, 409, 'INVALID_STATE', 'Cannot import voters into a closed or published election');
    }

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(req.file.buffer as unknown as ArrayBuffer);
    const sheet = workbook.worksheets[0];
    if (!sheet) {
      return sendError(res, 400, 'EMPTY_WORKBOOK', 'Uploaded Excel file has no worksheets');
    }

    const headerRow = sheet.getRow(1);
    const colMap: Record<string, number> = {};
    headerRow.eachCell((cell, colNumber) => {
      const key = String(cell.value || '').trim().toLowerCase();
      if (key) colMap[key] = colNumber;
    });

    if (!colMap['full_name'] || !colMap['email']) {
      return sendError(res, 400, 'MISSING_COLUMNS', 'Spreadsheet must include "full_name" and "email" columns');
    }

    const validRows: ParsedVoterRow[] = [];
    const errors: Array<{ row: number; email?: string; reason: string }> = [];
    const seenEmails = new Set<string>();

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const rawName = String(row.getCell(colMap['full_name']).text || '').trim();
      const rawEmail = String(row.getCell(colMap['email']).text || '').trim().toLowerCase();
      const rawCode = colMap['member_code'] ? String(row.getCell(colMap['member_code']).text || '').trim() : '';
      const rawOnline = colMap['can_vote_online']
        ? String(row.getCell(colMap['can_vote_online']).text || '').trim().toLowerCase()
        : 'true';

      if (!rawName && !rawEmail) return;

      if (rawName.length < 2) {
        errors.push({ row: rowNumber, email: rawEmail, reason: 'full_name must be at least 2 characters' });
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        errors.push({ row: rowNumber, email: rawEmail, reason: 'Invalid email format' });
        return;
      }
      if (seenEmails.has(rawEmail)) {
        errors.push({ row: rowNumber, email: rawEmail, reason: 'Duplicate email in spreadsheet' });
        return;
      }
      seenEmails.add(rawEmail);

      const canVoteOnline = !['false', '0', 'no', 'n'].includes(rawOnline);
      validRows.push({
        rowNumber,
        memberCode: rawCode || null,
        fullName: rawName,
        email: rawEmail,
        canVoteOnline,
      });
    });

    const importedVoters: Array<{
      userId: string;
      fullName: string;
      email: string;
      memberCode: string | null;
      canVoteOnline: boolean;
      activationToken?: string;
    }> = [];

    await withTransaction(async (client) => {
      for (const r of validRows) {
        const userRes = await client.query(
          `SELECT id, full_name, email, status FROM users WHERE email = $1`,
          [r.email]
        );

        let user = userRes.rows[0];
        if (!user) {
          const ins = await client.query(
            `INSERT INTO users (full_name, email, role, status)
             VALUES ($1, $2, 'VOTER', 'INVITED')
             RETURNING id, full_name, email, status`,
            [r.fullName, r.email]
          );
          user = ins.rows[0];
        }

        await client.query(
          `INSERT INTO voter_eligibility (election_id, user_id, eligible)
           VALUES ($1, $2, $3)
           ON CONFLICT (election_id, user_id) DO UPDATE
             SET eligible = EXCLUDED.eligible`,
          [electionId, user.id, r.canVoteOnline]
        );

        let activationToken: string | undefined;
        if (user.status === 'INVITED') {
          activationToken = generateActivationToken();
          const tokenHash = sha256Hex(activationToken);
          await client.query(
            `INSERT INTO account_tokens (user_id, token_hash, purpose, expires_at)
             VALUES ($1, $2, 'ACTIVATE', now() + interval '72 hours')`,
            [user.id, tokenHash]
          );
        }

        importedVoters.push({
          userId: user.id,
          fullName: user.full_name,
          email: user.email,
          memberCode: r.memberCode,
          canVoteOnline: r.canVoteOnline,
          activationToken,
        });
      }

      await client.query(
        `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
         VALUES ($1, $2, 'VOTERS_IMPORTED', $2, $3::jsonb)`,
        [
          req.user!.id,
          electionId,
          JSON.stringify({ importedCount: importedVoters.length, errorCount: errors.length }),
        ]
      );
    });

    return sendOk(res, {
      importedCount: importedVoters.length,
      errorCount: errors.length,
      voters: importedVoters,
      errors,
    });
  }
);

// Voter: List assigned elections
votersRouter.get('/voter/elections', requireRole('VOTER'), async (req: AuthRequest, res) => {
  const result = await pool.query(
    `SELECT e.id, e.title, e.starts_at, e.ends_at, e.status,
            ve.eligible AS can_vote_online,
            (vp.user_id IS NOT NULL) AS has_voted,
            vp.cast_at
     FROM voter_eligibility ve
     JOIN elections e ON e.id = ve.election_id
     LEFT JOIN voter_participation vp ON vp.election_id = e.id AND vp.user_id = ve.user_id
     WHERE ve.user_id = $1 AND e.status <> 'DRAFT'
     ORDER BY e.starts_at DESC`,
    [req.user!.id]
  );

  return sendOk(res, {
    serverTime: new Date().toISOString(),
    elections: result.rows,
  });
});

// Voter: Get ballot & participation status for an election
votersRouter.get('/voter/elections/:id/ballot', requireRole('VOTER'), async (req: AuthRequest, res) => {
  const electionId = req.params.id;
  const userId = req.user!.id;

  const eligRes = await pool.query(
    `SELECT e.id, e.title, e.starts_at, e.ends_at, e.status,
            ve.eligible,
            vp.cast_at
     FROM voter_eligibility ve
     JOIN elections e ON e.id = ve.election_id
     LEFT JOIN voter_participation vp ON vp.election_id = e.id AND vp.user_id = ve.user_id
     WHERE ve.election_id = $1 AND ve.user_id = $2`,
    [electionId, userId]
  );

  if (eligRes.rows.length === 0) {
    return sendError(res, 403, 'NOT_ELIGIBLE', 'You are not registered for this election');
  }

  const row = eligRes.rows[0];
  if (!row.eligible) {
    return sendError(res, 403, 'NOT_ELIGIBLE', 'Your account is not enabled for remote online voting');
  }

  const candRes = await pool.query(
    `SELECT id, full_name, display_order
     FROM candidates
     WHERE election_id = $1 AND is_active = true
     ORDER BY display_order ASC, full_name ASC`,
    [electionId]
  );

  return sendOk(res, {
    serverTime: new Date().toISOString(),
    election: {
      id: row.id,
      title: row.title,
      startsAt: row.starts_at,
      endsAt: row.ends_at,
      status: row.status,
    },
    hasVoted: Boolean(row.cast_at),
    castAt: row.cast_at || null,
    candidates: candRes.rows,
  });
});

const castBallotSchema = z.object({
  candidateId: z.string().uuid(),
});

// Voter: Submit secret ballot (atomic, anonymous, one-vote-per-voter)
votersRouter.post('/voter/elections/:id/ballot', requireRole('VOTER'), async (req: AuthRequest, res) => {
  const parsed = castBallotSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'A valid candidateId is required');
  }

  const electionId = req.params.id;
  const userId = req.user!.id;
  const { candidateId } = parsed.data;

  const outcome = await withTransaction(async (client) => {
    const elRes = await client.query(
      `SELECT id, status, starts_at, ends_at FROM elections WHERE id = $1 FOR SHARE`,
      [electionId]
    );
    if (elRes.rows.length === 0) return { error: [404, 'NOT_FOUND', 'Election not found'] as const };

    const election = elRes.rows[0];
    if (election.status !== 'OPEN') {
      return { error: [409, 'ELECTION_NOT_OPEN', 'Voting is not currently open'] as const };
    }

    const now = new Date();
    if (now < new Date(election.starts_at) || now > new Date(election.ends_at)) {
      return { error: [409, 'OUTSIDE_WINDOW', 'Current server time is outside the scheduled voting window'] as const };
    }

    const eligRes = await client.query(
      `SELECT eligible FROM voter_eligibility WHERE election_id = $1 AND user_id = $2`,
      [electionId, userId]
    );
    if (eligRes.rows.length === 0 || !eligRes.rows[0].eligible) {
      return { error: [403, 'NOT_ELIGIBLE', 'You are not eligible to vote online in this election'] as const };
    }

    const candRes = await client.query(
      `SELECT id FROM candidates WHERE id = $1 AND election_id = $2 AND is_active = true`,
      [candidateId, electionId]
    );
    if (candRes.rows.length === 0) {
      return { error: [400, 'INVALID_CANDIDATE', 'Selected candidate is invalid for this election'] as const };
    }

    let castAt: string;
    try {
      const partRes = await client.query(
        `INSERT INTO voter_participation (election_id, user_id)
         VALUES ($1, $2)
         RETURNING cast_at`,
        [electionId, userId]
      );
      castAt = partRes.rows[0].cast_at;
    } catch (err: unknown) {
      if (typeof err === 'object' && err !== null && 'code' in err && (err as { code: string }).code === '23505') {
        return { error: [409, 'ALREADY_VOTED', 'You have already cast your ballot for this election'] as const };
      }
      throw err;
    }

    await client.query(
      `INSERT INTO online_ballots (election_id, candidate_id)
       VALUES ($1, $2)`,
      [electionId, candidateId]
    );

    return { castAt };
  });

  if ('error' in outcome) {
    return sendError(res, outcome.error[0], outcome.error[1], outcome.error[2]);
  }

  await broadcastElectionUpdate(electionId, 'turnout.updated');

  return sendOk(res, {
    electionId,
    hasVoted: true,
    castAt: outcome.castAt,
  }, undefined, 201);
});