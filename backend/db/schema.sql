-- Yotor General Assembly voting system: PostgreSQL schema (spec v2.0, section 7)
-- Idempotent: safe to run more than once.  Usage: npm run db:init

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name     varchar(160) NOT NULL,
  email         varchar(254) NOT NULL,
  password_hash text,
  role          varchar(12) NOT NULL CHECK (role IN ('ADMIN','VOTER')),
  status        varchar(12) NOT NULL DEFAULT 'INVITED'
                CHECK (status IN ('INVITED','ACTIVE','DISABLED')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (email)
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_ci_uq ON users(lower(email));

CREATE TABLE IF NOT EXISTS elections (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title        varchar(200) NOT NULL,
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  status       varchar(12) NOT NULL DEFAULT 'DRAFT'
               CHECK (status IN ('DRAFT','SCHEDULED','OPEN','CLOSED','PUBLISHED')),
  published_at timestamptz,
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),   -- used by the API; not in the spec DDL
  CHECK (ends_at > starts_at)
);
-- For databases created before updated_at existed
ALTER TABLE elections ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS candidates (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id   uuid NOT NULL REFERENCES elections(id),
  full_name     varchar(160) NOT NULL,
  display_order integer NOT NULL DEFAULT 0,
  is_active     boolean NOT NULL DEFAULT true,
  UNIQUE (id, election_id)
);

CREATE TABLE IF NOT EXISTS voter_eligibility (
  election_id uuid NOT NULL REFERENCES elections(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  eligible    boolean NOT NULL DEFAULT true,
  PRIMARY KEY (election_id, user_id)
);

-- Participation is identified, but the confidential candidate selection is not.
CREATE TABLE IF NOT EXISTS voter_participation (
  election_id uuid NOT NULL REFERENCES elections(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  cast_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (election_id, user_id)
);

-- Deliberately NO user_id and NO timestamp: nothing here can be joined back to a voter
-- (a cast_at here + cast_at in voter_participation would let timing re-identify a vote).
CREATE TABLE IF NOT EXISTS online_ballots (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id  uuid NOT NULL REFERENCES elections(id),
  candidate_id uuid NOT NULL,
  cast_at      timestamptz,
  FOREIGN KEY (candidate_id, election_id) REFERENCES candidates(id, election_id)
);
-- For databases created from the spec DDL (cast_at NOT NULL DEFAULT now())
ALTER TABLE online_ballots ALTER COLUMN cast_at DROP NOT NULL;
ALTER TABLE online_ballots ALTER COLUMN cast_at DROP DEFAULT;
CREATE INDEX IF NOT EXISTS online_ballots_election_candidate_idx
  ON online_ballots(election_id, candidate_id);

CREATE TABLE IF NOT EXISTS manual_vote_batches (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id       uuid NOT NULL REFERENCES elections(id),
  candidate_id      uuid NOT NULL,
  batch_reference   varchar(80) NOT NULL,
  vote_delta        integer NOT NULL CHECK (vote_delta <> 0),
  entry_type        varchar(12) NOT NULL CHECK (entry_type IN ('BATCH','CORRECTION')),
  corrects_batch_id uuid REFERENCES manual_vote_batches(id),
  reason            text,
  entered_by        uuid NOT NULL REFERENCES users(id),
  entered_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (candidate_id, election_id) REFERENCES candidates(id, election_id),
  UNIQUE (election_id, batch_reference),
  CHECK ((entry_type = 'BATCH' AND vote_delta > 0 AND corrects_batch_id IS NULL)
      OR (entry_type = 'CORRECTION' AND reason IS NOT NULL AND length(trim(reason)) > 0))
);
CREATE INDEX IF NOT EXISTS manual_batches_election_candidate_idx
  ON manual_vote_batches(election_id, candidate_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id          bigserial PRIMARY KEY,
  actor_id    uuid REFERENCES users(id),
  election_id uuid REFERENCES elections(id),
  action      varchar(80) NOT NULL,
  entity_id   uuid,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_election_time_idx
  ON audit_logs(election_id, created_at);

-- Append-only audit log (spec section 13, "Logging")
CREATE OR REPLACE FUNCTION audit_logs_block_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_logs_no_update ON audit_logs;
CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_block_mutation();

CREATE TABLE IF NOT EXISTS account_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  purpose    varchar(16) NOT NULL CHECK (purpose IN ('ACTIVATE','RESET')),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

-- ---------------------------------------------------------------------------------------------
-- Supabase hardening. Supabase publishes the `public` schema through its Data API (anon key), so
-- without Row Level Security anyone holding the public anon key could read users, password hashes
-- and ballots. The API server connects with a privileged role that bypasses RLS, so enabling RLS
-- with NO policies blocks the Data API while leaving this application unaffected. Harmless on a
-- plain PostgreSQL server.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE users                ENABLE ROW LEVEL SECURITY;
ALTER TABLE elections            ENABLE ROW LEVEL SECURITY;
ALTER TABLE candidates           ENABLE ROW LEVEL SECURITY;
ALTER TABLE voter_eligibility    ENABLE ROW LEVEL SECURITY;
ALTER TABLE voter_participation  ENABLE ROW LEVEL SECURITY;
ALTER TABLE online_ballots       ENABLE ROW LEVEL SECURITY;
ALTER TABLE manual_vote_batches  ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs           ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_tokens       ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);
    END IF;
  END LOOP;
END $$;
