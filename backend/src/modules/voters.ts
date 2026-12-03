import { Router } from 'express';
import type { PoolClient } from 'pg';
import crypto from 'crypto';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool';
import { AuthRequest, requireRole } from '../middleware/auth';
import { sendError, sendOk } from '../utils/http';
import { appBaseUrl, mailEnabled, sendActivationEmail } from '../services/mailer';
import { broadcastElectionUpdate } from '../ws/broadcast';

export const votersRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

function generateActivationToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

const MAX_IMPORT_ROWS = 5000;

/** Issues a fresh single-use token and revokes any older unused ones for the same user. */
async function issueActivationToken(client: PoolClient, userId: string): Promise<string> {
  await client.query(
    `UPDATE account_tokens SET used_at = now()
     WHERE user_id = $1 AND purpose = 'ACTIVATE' AND used_at IS NULL`,
    [userId]
  );
  const token = generateActivationToken();
  await client.query(
    `INSERT INTO account_tokens (user_id, token_hash, purpose, expires_at)
     VALUES ($1, $2, 'ACTIVATE', now() + interval '72 hours')`,
    [userId, sha256Hex(token)]
  );
  return token;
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
    try {
      await workbook.xlsx.load(req.file.buffer as unknown as ArrayBuffer);
    } catch {
      return sendError(res, 400, 'INVALID_FILE', 'The uploaded file is not a valid .xlsx workbook');
    }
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

    if (sheet.actualRowCount > MAX_IMPORT_ROWS + 1) {
      return sendError(res, 400, 'TOO_MANY_ROWS', `A maximum of ${MAX_IMPORT_ROWS} voters can be imported at once`);
    }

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
          `SELECT id, full_name, email, status, role FROM users WHERE lower(email) = lower($1)`,
          [r.email]
        );

        let user = userRes.rows[0];
        if (user && user.role !== 'VOTER') {
          errors.push({ row: r.rowNumber, email: r.email, reason: 'Email belongs to a non-voter account' });
          continue;
        }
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
          activationToken = await issueActivationToken(client, user.id);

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

// Admin: (re)issue activation links for voters who have not activated yet.
// Emails them when SMTP_HOST is configured (see .env.example); otherwise the links are returned
// to the admin to distribute by hand.
votersRouter.post('/admin/elections/:id/invitations', requireRole('ADMIN'), async (req: AuthRequest, res) => {
  const electionId = req.params.id as string;
  const el = await pool.query(`SELECT status, title FROM elections WHERE id = $1`, [electionId]);
  if (el.rows.length === 0) return sendError(res, 404, 'NOT_FOUND', 'Election not found');
  if (['CLOSED', 'PUBLISHED'].includes(el.rows[0].status)) {
    return sendError(res, 409, 'INVALID_STATE', 'Invitations cannot be sent for a closed or published election');
  }

  const invitations = await withTransaction(async (client) => {
    const pending = await client.query(
      `SELECT u.id, u.full_name, u.email
       FROM voter_eligibility ve JOIN users u ON u.id = ve.user_id
       WHERE ve.election_id = $1 AND ve.eligible = true AND u.status = 'INVITED' AND u.role = 'VOTER'`,
      [electionId]
    );
    const out: Array<{ userId: string; fullName: string; email: string; activationToken: string }> = [];
    for (const u of pending.rows) {
      const activationToken = await issueActivationToken(client, u.id);
      out.push({ userId: u.id, fullName: u.full_name, email: u.email, activationToken });
    }
    await client.query(
      `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
       VALUES ($1, $2, 'INVITATIONS_ISSUED', $2, $3::jsonb)`,
      [req.user!.id, electionId, JSON.stringify({ count: out.length })]
    );
    return out;
  });

  // Deliver by email when SMTP is configured; otherwise (or if a send fails) hand the links to the admin.
  const failed: Array<{ email: string; reason: string }> = [];
  let emailed = 0;
  if (mailEnabled()) {
    const title = el.rows[0].title as string;
    for (let i = 0; i < invitations.length; i += 5) {
      const chunk = invitations.slice(i, i + 5);
      const results = await Promise.allSettled(
        chunk.map((v) =>
          sendActivationEmail({ to: v.email, fullName: v.fullName, electionTitle: title, token: v.activationToken })
        )
      );
      results.forEach((r, idx) => {
        if (r.status === 'fulfilled') emailed += 1;
        else failed.push({ email: chunk[idx].email, reason: 'Email could not be delivered' });
      });
    }
    await pool.query(
      `INSERT INTO audit_logs (actor_id, election_id, action, entity_id, detail)
       VALUES ($1, $2, 'INVITATIONS_EMAILED', $2, $3::jsonb)`,
      [req.user!.id, electionId, JSON.stringify({ emailed, failed: failed.length })]
    );
  }

  const failedEmails = new Set(failed.map((f) => f.email));
  const linksForAdmin = invitations
    .filter((v) => !mailEnabled() || failedEmails.has(v.email))
    .map((v) => ({
      userId: v.userId,
      fullName: v.fullName,
      email: v.email,
      activationToken: v.activationToken,
      activationLink: `${appBaseUrl()}/activate?token=${v.activationToken}`,
    }));

  return sendOk(res, {
    issuedCount: invitations.length,
    emailConfigured: mailEnabled(),
    emailed,
    failed,
    // Links are returned only when email is not configured, or for addresses that failed.
    voters: linksForAdmin,
  });
});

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

    // BR-01/BR-02: status OPEN is the gate. The admin may open early; the end time is still enforced
    // (the scheduler closes the election shortly after ends_at).
    if (new Date() > new Date(election.ends_at)) {
      return { error: [409, 'OUTSIDE_WINDOW', 'The scheduled voting period has ended'] as const };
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

  await broadcastElectionUpdate(electionId, 'election.counts_changed');

  return sendOk(res, {
    status: 'RECORDED',
    electionId,
    hasVoted: true,
    castAt: outcome.castAt,
  }, undefined, 201);
});