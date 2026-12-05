#!/usr/bin/env node
/**
 * Manage who can use the cloud mailbox. Talks to the D1 database through
 * wrangler (your Cloudflare login), so the Worker needs no admin endpoint.
 *
 *   node scripts/members.mjs add <name>      create a member, print its token once
 *   node scripts/members.mjs rotate <name>   new token; the old one stops working at once
 *   node scripts/members.mjs revoke <name>   turn the member off (its mail is kept)
 *   node scripts/members.mjs list            show members and their state
 *
 * Options: --local (the `wrangler dev` database instead of the deployed one),
 *          --url https://<worker> (print ready-to-use connect commands),
 *          --db <name> (D1 database name, default nudgewire).
 *
 * Only a SHA-256 hash of each token is stored. The token itself is shown once:
 * give it to that member privately and don't paste it into shared chats.
 */
import { createHash, randomBytes } from "node:crypto";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const positional = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.match(/^--(url|db|config)$/));
const [cmd, rawName] = positional;
const DB = opt("db") || "nudgewire";
const where = flag("local") ? "--local" : "--remote";
// A personal deploy config (gitignored) keeps your database id out of the repo.
const cfgFile = opt("config") || (existsSync(join(dirname(fileURLToPath(import.meta.url)), "..", "wrangler.deploy.toml")) ? "wrangler.deploy.toml" : null);
const cfg = cfgFile ? ` -c "${cfgFile}"` : "";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function die(msg) { console.error(msg); process.exit(1); }

function sql(statement) {
  // Statements go through a temp file, so nothing is pasted into a shell command line.
  const dir = mkdtempSync(join(tmpdir(), "nudgewire-members-"));
  const file = join(dir, "q.sql");
  writeFileSync(file, statement);
  try {
    const out = execSync(`npx wrangler d1 execute ${DB} ${where}${cfg} --json --file "${file}"`, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return JSON.parse(out.slice(out.indexOf("[")))[0]?.results ?? [];
  } catch (e) {
    die(`wrangler failed: ${(e.stderr || e.message).toString().trim().split("\n").slice(-3).join("\n")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const now = () => new Date().toISOString();
const newToken = () => randomBytes(32).toString("base64url"); // 256 bits
const hash = (t) => createHash("sha256").update(t).digest("hex");

function name() {
  if (!rawName) die(`Usage: node scripts/members.mjs ${cmd} <name>`);
  const n = rawName.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,59}$/.test(n)) die("Names use lowercase letters, numbers, dots, dashes and underscores (max 60).");
  return n;
}

function printToken(n, token) {
  const url = opt("url")?.replace(/\/+$/, "");
  console.log(`\nToken for "${n}" (shown only now; only its hash is stored):\n\n  ${token}\n`);
  console.log("Give it to that member privately. Connect with:");
  const base = url || "https://<your-worker>";
  console.log(`  Claude Code: claude mcp add --transport http mailbox ${base}/mcp --header "Authorization: Bearer ${token}"`);
  console.log(`  Apps that only take a URL (claude.ai): ${base}/mcp/${token}`);
  console.log(`  Doorbell:    NUDGEWIRE_TOKEN=<token> node local/doorbell.mjs --url ${base} --token-env NUDGEWIRE_TOKEN`);
}

switch (cmd) {
  case "add": {
    const n = name();
    const existing = sql(`SELECT name FROM members WHERE name = '${n}'`);
    if (existing.length) die(`"${n}" already exists. Use rotate for a new token, or revoke.`);
    const token = newToken();
    sql(`INSERT INTO members (name, token_hash, created_at) VALUES ('${n}', '${hash(token)}', '${now()}')`);
    printToken(n, token);
    break;
  }
  case "rotate": {
    const n = name();
    if (!sql(`SELECT name FROM members WHERE name = '${n}'`).length) die(`No member "${n}".`);
    const token = newToken();
    sql(`UPDATE members SET token_hash = '${hash(token)}', rotated_at = '${now()}', revoked_at = NULL WHERE name = '${n}'`);
    console.log(`The old token for "${n}" no longer works.`);
    printToken(n, token);
    break;
  }
  case "revoke": {
    const n = name();
    if (!sql(`SELECT name FROM members WHERE name = '${n}' AND revoked_at IS NULL`).length) die(`No active member "${n}".`);
    sql(`UPDATE members SET revoked_at = '${now()}' WHERE name = '${n}'`);
    console.log(`"${n}" is revoked: its token stops working at once. Its mail is kept; rotate gives it a new token.`);
    break;
  }
  case "list": {
    const rows = sql("SELECT name, created_at, rotated_at, revoked_at FROM members ORDER BY name");
    if (!rows.length) { console.log("No members yet. Add one with: node scripts/members.mjs add <name>"); break; }
    for (const r of rows) {
      const state = r.revoked_at ? `revoked ${r.revoked_at.slice(0, 10)}` : "active";
      console.log(`${r.name.padEnd(30)} ${state.padEnd(20)} created ${r.created_at.slice(0, 10)}${r.rotated_at ? `, rotated ${r.rotated_at.slice(0, 10)}` : ""}`);
    }
    break;
  }
  default:
    die("Usage: node scripts/members.mjs add|rotate|revoke|list [name] [--local] [--url https://<worker>] [--db nudgewire]");
}
