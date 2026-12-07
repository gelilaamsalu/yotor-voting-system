import test from 'node:test';
import assert from 'node:assert/strict';
import { rateLimit, requireTrustedOrigin, signSession, verifySession } from '../src/utils/http';

test('session round-trips and carries role', () => {
  const token = signSession({ userId: 'u1', role: 'ADMIN' });
  assert.deepEqual(verifySession(token), { userId: 'u1', role: 'ADMIN' });
});

test('tampered session is rejected', () => {
  const token = signSession({ userId: 'u1', role: 'VOTER' });
  const [data, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ userId: 'u1', role: 'ADMIN', exp: Date.now() + 1e6 })).toString('base64url');
  assert.equal(verifySession(`${forged}.${sig}`), null);
  assert.equal(verifySession(`${data}.x${sig}`), null);
  assert.equal(verifySession('garbage'), null);
});

test('expired session is rejected', () => {
  const realNow = Date.now;
  const token = signSession({ userId: 'u1', role: 'VOTER' });
  Date.now = () => realNow() + 13 * 60 * 60 * 1000;
  try {
    assert.equal(verifySession(token), null);
  } finally {
    Date.now = realNow;
  }
});

test('rate limiter blocks after max attempts', () => {
  const limiter = rateLimit({ windowMs: 60_000, max: 2, keyPrefix: 't' });
  let status = 0;
  const res: any = { setHeader() {}, status(c: number) { status = c; return this; }, json() { return this; } };
  const req: any = { ip: '1.2.3.4' };
  let passed = 0;
  for (let i = 0; i < 4; i++) limiter(req, res, () => { passed++; });
  assert.equal(passed, 2);
  assert.equal(status, 429);
});

function runOriginCheck(origin: string | undefined, method = 'POST') {
  let status = 0;
  let passed = false;
  const res: any = { status(c: number) { status = c; return this; }, json() { return this; } };
  const req: any = { method, get: (h: string) => (h.toLowerCase() === 'origin' ? origin : undefined) };
  requireTrustedOrigin(req, res, () => { passed = true; });
  return { status, passed };
}

test('origin check: configured origin passes, unknown origin is blocked', () => {
  process.env.FRONTEND_ORIGIN = 'https://app.example.org';
  process.env.NODE_ENV = 'production';
  assert.equal(runOriginCheck('https://app.example.org').passed, true);
  const bad = runOriginCheck('https://evil.example.com');
  assert.equal(bad.passed, false);
  assert.equal(bad.status, 403);
});

test('origin check: localhost origins are accepted only outside production', () => {
  process.env.FRONTEND_ORIGIN = 'https://app.example.org';
  process.env.NODE_ENV = 'production';
  assert.equal(runOriginCheck('https://localhost:3000').passed, false);
  process.env.NODE_ENV = 'development';
  assert.equal(runOriginCheck('https://localhost:3000').passed, true);
  assert.equal(runOriginCheck('http://127.0.0.1:3000').passed, true);
  assert.equal(runOriginCheck('https://localhost.evil.com').passed, false);
});

test('origin check: GET and requests without Origin are not blocked', () => {
  process.env.NODE_ENV = 'production';
  assert.equal(runOriginCheck('https://evil.example.com', 'GET').passed, true);
  assert.equal(runOriginCheck(undefined).passed, true);
});
