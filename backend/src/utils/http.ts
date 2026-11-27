import crypto from 'crypto';
import { Response } from 'express';

const SECRET = process.env.SESSION_SECRET || 'fallback-dev-secret-change-me';

export function sendOk(res: Response, data: unknown, meta?: Record<string, unknown>, status = 200) {
  return res.status(status).json(meta ? { data, meta } : { data });
}

export function sendError(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({
    error: { code, message, requestId: crypto.randomUUID() },
  });
}

export function signSession(payload: { userId: string; role: 'ADMIN' | 'VOTER' }): string {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifySession(token?: string): { userId: string; role: 'ADMIN' | 'VOTER' } | null {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
  if (sig !== expected) return null;
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function setSessionCookie(res: Response, token: string) {
  res.cookie('yotor_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 12 * 60 * 60 * 1000,
  });
}