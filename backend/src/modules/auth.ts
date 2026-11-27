import { Router } from 'express';
import argon2 from 'argon2';
import { z } from 'zod';
import { pool } from '../db/pool';
import { sendError, sendOk, setSessionCookie, signSession } from '../utils/http';

export const authRouter = Router();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

authRouter.post('/login', async (req, res) => {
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

authRouter.post('/logout', (_req, res) => {
  res.clearCookie('yotor_session', { path: '/' });
  return sendOk(res, { loggedOut: true });
});