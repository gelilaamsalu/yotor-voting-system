import test from 'node:test';
import assert from 'node:assert/strict';
import { rateLimit, signSession, verifySession } from '../src/utils/http';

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
