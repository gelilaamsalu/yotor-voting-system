# Yotor General Assembly Voting System

Hybrid election system (remote online ballots + physically counted batches), per *Yotor Development
Specification v2.0*. Next.js frontend, Node.js/Express API with WebSocket, PostgreSQL.

## Setup

```bash
# 1. Backend
cd backend
cp .env.example .env          # fill in DATABASE_URL, SESSION_SECRET, ADMIN_PASSWORD
npm install
npm run db:init               # applies db/schema.sql (idempotent)
npm run seed:admin            # creates the administrator from ADMIN_EMAIL / ADMIN_PASSWORD
npm run dev                   # http://localhost:4000

# 2. Frontend (new terminal)
cd frontend
npm install
npm run dev                   # http://localhost:3000
```

Sign in at `/`, administer at `/admin`, project the public screen at `/public/<electionId>`,
delegates activate at `/activate?token=...` and vote at `/vote`.

## Workflow
1. Create election, add candidates (>= 2), import voters from `.xlsx`
   (columns `full_name`, `email`, optional `member_code`, `can_vote_online`; see `sample-voters.xlsx`).
2. Distribute activation links (shown after import; `POST /admin/elections/:id/invitations` re-issues them).
3. Open voting. Remote delegates vote once. Enter physical counts as additive batches.
4. Close voting, reconcile, then publish (requires explicit reconciliation confirmation).
5. Download the audit workbook from the admin console.

## Tests
```bash
cd backend && npm test
```
