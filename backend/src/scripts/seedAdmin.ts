import argon2 from 'argon2';
import { pool } from '../db/pool';

// Creates (or resets the password of) the single administrator account.
// Credentials come from ADMIN_EMAIL / ADMIN_PASSWORD so no password lives in source control.
async function main() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  const name = process.env.ADMIN_NAME || 'Assembly Administrator';
  if (!email || password.length < 12) {
    throw new Error('Set ADMIN_EMAIL and an ADMIN_PASSWORD of at least 12 characters');
  }
  const hash = await argon2.hash(password, { type: argon2.argon2id });
  await pool.query(
    `INSERT INTO users (full_name, email, password_hash, role, status)
     VALUES ($1, $2, $3, 'ADMIN', 'ACTIVE')
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash, role = 'ADMIN', status = 'ACTIVE'`,
    [name, email, hash]
  );
  console.log(`Admin account ready: ${email}`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
