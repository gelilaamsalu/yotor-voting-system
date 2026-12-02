import { Router } from 'express';
import crypto from 'crypto';
import argon2 from 'argon2';
import { z } from 'zod';
import { pool, withTransaction } from '../db/pool';
import { rateLimit, sendError, sendOk, setSessionCookie, signSession } from '../utils/http';

export const authRouter = Router();

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, keyPrefix: 'login' });
const activateLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, keyPrefix: 'activate' });

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

authRouter.post('/login', loginLimiter, async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'Valid email and password are required');
  }

  const { email, password } = parsed.data;
  const result = await pool.query(
    `SELECT id, full_name, email, password_hash, role, status FROM users WHERE lower(email) = lower($1)`,
    [email]
  );

  const user = result.rows[0];
  if (!user || !user.password_hash || user.status !== 'ACTIVE') {
    return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const valid = await argon2.verify(user.password_hash, password);
  if (!valid) {
    return sendError(res, 401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const token = signSession({ userId: user.id, role: user.role });
  setSessionCookie(res, token);

  return sendOk(res, {
    id: user.id,
    fullName: user.full_name,
    email: user.email,
    role: user.role,
  });
});

// The frontend sends { token, password }; the spec names the field activationToken. Accept both.
const activateSchema = z
  .object({
    token: z.string().min(16).max(200).optional(),
    activationToken: z.string().min(16).max(200).optional(),
    password: z.string().min(8).max(200),
  })
  .refine((v) => v.token || v.activationToken, { message: 'token required' });

authRouter.post('/activate', activateLimiter, async (req, res) => {
  const parsed = activateSchema.safeParse(req.body);
  if (!parsed.success) {
    return sendError(res, 400, 'INVALID_INPUT', 'A valid token and a password of at least 8 characters are required');
  }

  const rawToken = (parsed.data.token || parsed.data.activationToken)!.trim();
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const passwordHash = await argon2.hash(parsed.data.password, { type: argon2.argon2id });

  const outcome = await withTransaction(async (client) => {
    // Lock the token row so two concurrent redemptions cannot both succeed (single use).
    const tok = await client.query(
      `SELECT id, user_id FROM account_tokens
       WHERE token_hash = $1 AND purpose = 'ACTIVATE' AND used_at IS NULL AND expires_at > now()
       FOR UPDATE`,
      [tokenHash]
    );
    if (tok.rows.length === 0) {
      return { error: [400, 'INVALID_TOKEN', 'Activation link is invalid, expired or already used'] as const };
    }

    const userRes = await client.query(
      `UPDATE users SET password_hash = $1, status = 'ACTIVE'
       WHERE id = $2 AND role = 'VOTER' AND status IN ('INVITED', 'ACTIVE')
       RETURNING id, full_name, email, role`,
      [passwordHash, tok.rows[0].user_id]
    );
    if (userRes.rows.length === 0) {
      return { error: [400, 'INVALID_TOKEN', 'Activation link is invalid, expired or already used'] as const };
    }

    // Burn this token and any other outstanding activation tokens for the same user.
    await client.query(
      `UPDATE account_tokens SET used_at = now()
       WHERE user_id = $1 AND purpose = 'ACTIVATE' AND used_at IS NULL`,
      [tok.rows[0].user_id]
    );
    await client.query(
      `INSERT INTO audit_logs (actor_id, action, entity_id, detail)
       VALUES ($1, 'VOTER_ACTIVATED', $1, '{}'::jsonb)`,
      [tok.rows[0].user_id]
    );
    return { user: userRes.rows[0] };
  });

  if ('error' in outcome) {
    return sendError(res, outcome.error[0], outcome.error[1], outcome.error[2]);
  }

  setSessionCookie(res, signSession({ userId: outcome.user.id, role: 'VOTER' }));
  return sendOk(res, {
    id: outcome.user.id,
    fullName: outcome.user.full_name,
    email: outcome.user.email,
    role: outcome.user.role,
  });
});

authRouter.post('/logout', (_req, res) => {
  res.clearCookie('yotor_session', { path: '/' });
  return sendOk(res, { loggedOut: true });
});
