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
  deliveries  INTEGER NOT NULL DEFAULT 0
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
