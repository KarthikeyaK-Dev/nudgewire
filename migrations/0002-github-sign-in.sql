-- For a database created before GitHub sign-in (Nudgewire 1.4 and older):
--   npx wrangler d1 execute nudgewire --remote --file=migrations/0002-github-sign-in.sql
ALTER TABLE members ADD COLUMN github TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_members_github ON members (github);
CREATE TABLE IF NOT EXISTS member_tokens (
  token_hash  TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  label       TEXT,
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cli_logins (
  id_hash     TEXT PRIMARY KEY,
  port        INTEGER NOT NULL,
  cli_state   TEXT NOT NULL,
  verifier    TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
