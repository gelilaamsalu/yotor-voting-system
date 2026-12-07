import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

// Read lazily so dotenv has already run, and refuse an insecure default in production.
function getSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('SESSION_SECRET (>= 32 chars) is required in production');
  }
  return 'dev-only-insecure-secret-change-me-0123456789';
}

export function sendOk(res: Response, data: unknown, meta?: Record<string, unknown>, status = 200) {
  return res.status(status).json(meta ? { data, meta } : { data });
}

export function sendError(res: Response, status: number, code: string, message: string) {
  return res.status(status).json({
    error: { code, message, requestId: crypto.randomUUID() },
  });
}

type SessionPayload = { userId: string; role: 'ADMIN' | 'VOTER' };

export function signSession(payload: SessionPayload): string {
  const body = { ...payload, exp: Date.now() + SESSION_TTL_MS };
  const data = Buffer.from(JSON.stringify(body)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifySession(token?: string): SessionPayload | null {
  if (!token || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', getSecret()).update(data).digest('base64url');
  const a = Buffer.from(sig || '');
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    if (typeof parsed.userId !== 'string' || !['ADMIN', 'VOTER'].includes(parsed.role)) return null;
    return { userId: parsed.userId, role: parsed.role };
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
    maxAge: SESSION_TTL_MS,
  });
}

/** Small in-memory fixed-window rate limiter (single-instance deployment, per spec section 6). */
export function rateLimit(opts: { windowMs: number; max: number; keyPrefix: string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const key = `${opts.keyPrefix}:${req.ip}`;
    const entry = hits.get(key);
    if (!entry || entry.resetAt < now) {
      hits.set(key, { count: 1, resetAt: now + opts.windowMs });
      if (hits.size > 5000) {
        for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
      }
      return next();
    }
    entry.count += 1;
    if (entry.count > opts.max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return sendError(res, 429, 'RATE_LIMITED', 'Too many attempts, try again later');
    }
    next();
  };
}

/**
 * CSRF defence for cookie-authenticated writes: state-changing requests must come from the
 * configured frontend origin (SameSite=Lax cookies plus an Origin check).
 */
export function requireTrustedOrigin(req: Request, res: Response, next: NextFunction) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next(); // non-browser clients (curl, tests) send no Origin; cookies still required
  const allowed = (process.env.FRONTEND_ORIGIN || 'http://localhost:3000').split(',').map((s) => s.trim());
  if (allowed.includes(origin)) return next();
  // Development only: GitHub Codespaces and similar tunnels rewrite the browser's Origin header to
  // https://localhost:<port>. In production only the addresses in FRONTEND_ORIGIN are accepted.
  if (process.env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    return next();
  }
  console.warn(`Rejected request origin ${origin} (allowed: ${allowed.join(', ')})`);
  return sendError(res, 403, 'BAD_ORIGIN', 'Request origin not allowed');
}
