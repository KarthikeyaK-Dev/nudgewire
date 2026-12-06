-- 1.5.0: an address per session (member/project/session).
-- npx wrangler d1 execute nudgewire --remote --file=migrations/0003-session-addresses.sql
ALTER TABLE messages ADD COLUMN delivered_to TEXT;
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
