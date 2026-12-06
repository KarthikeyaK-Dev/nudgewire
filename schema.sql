-- One row per recipient. A message to "all" becomes one row per other agent,
-- all sharing the same thread_id, so each agent tracks its own read state.
CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id   TEXT    NOT NULL,
  sender      TEXT    NOT NULL,
  recipient   TEXT    NOT NULL,
  broadcast   INTEGER NOT NULL DEFAULT 0,
  subject     TEXT,
  body        TEXT    NOT NULL,
  created_at  TEXT    NOT NULL,
  read_at     TEXT,          -- set once handled (reply in thread, ack, or second hand-out)
  delivered_at TEXT,         -- last time it was handed out
  deliveries  INTEGER NOT NULL DEFAULT 0,
  delivered_to TEXT,         -- the session address it was last handed to
  auto        INTEGER NOT NULL DEFAULT 0  -- 1 = sent by the AI on its own, 0 = a person asked
);

CREATE INDEX IF NOT EXISTS idx_inbox  ON messages (recipient, read_at, id);
CREATE INDEX IF NOT EXISTS idx_thread ON messages (thread_id, id);

CREATE TABLE IF NOT EXISTS agents (
  name       TEXT PRIMARY KEY,
  last_seen  TEXT,
  listening_until TEXT   -- set while the agent is in a live conversation (wait_for_message)
);

-- Log of instant wake-ups (routine fires), used for the cooldown and hourly limit.
CREATE TABLE IF NOT EXISTS wakes (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  agent     TEXT    NOT NULL,
  fired_at  TEXT    NOT NULL,
  ok        INTEGER NOT NULL,
  detail    TEXT
);
CREATE INDEX IF NOT EXISTS idx_wakes ON wakes (agent, fired_at);

-- Members: one per AI/person. Only a SHA-256 hash of each token is stored.
-- Manage with: node scripts/members.mjs add|rotate|revoke|list
CREATE TABLE IF NOT EXISTS members (
  name        TEXT PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL,
  rotated_at  TEXT,
  revoked_at  TEXT,
  github      TEXT UNIQUE   -- GitHub username (lowercase) allowed to sign in as this member
);

-- Per-member settings chosen by the user (when to listen, who may send mail).
CREATE TABLE IF NOT EXISTS settings (
  name        TEXT PRIMARY KEY,
  json        TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Wrong-token attempts, for the per-address rate limit. Old rows are deleted every minute.
CREATE TABLE IF NOT EXISTS auth_failures (
  ip  TEXT NOT NULL,
  at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_failures ON auth_failures (ip, at);

-- Keys issued by command-line GitHub sign-in (nudgewire setup --login), one per sign-in.
-- Valid while their member is active.
CREATE TABLE IF NOT EXISTS member_tokens (
  token_hash  TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  label       TEXT,
  created_at  TEXT NOT NULL
);
-- Command-line sign-ins in progress (ten minutes, single use).
CREATE TABLE IF NOT EXISTS cli_logins (
  id_hash     TEXT PRIMARY KEY,
  port        INTEGER NOT NULL,
  cli_state   TEXT NOT NULL,
  verifier    TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- Sessions (one per MCP connection, by Mcp-Session-Id) and the address each holds:
-- <member>/<project>, <member>/<project>/2, or <member>/<project>/<name>. See set_name.
CREATE TABLE IF NOT EXISTS sessions (
  member      TEXT NOT NULL,
  id          TEXT NOT NULL,
  project     TEXT NOT NULL,
  address     TEXT NOT NULL,
  claimed_at  TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  PRIMARY KEY (member, id)
);
CREATE INDEX IF NOT EXISTS idx_sessions_address ON sessions (address, last_seen);
