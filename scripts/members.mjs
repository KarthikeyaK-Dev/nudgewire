#!/usr/bin/env node
/**
 * Manage who can use the cloud mailbox. Talks to the D1 database through
 * wrangler (your Cloudflare login), so the Worker needs no admin endpoint.
 *
 *   node scripts/members.mjs add <name>                  create a member, print its token once
 *   node scripts/members.mjs add <name> --github <login> create a member who signs in with GitHub
 *   node scripts/members.mjs github <name> <login>       let a member sign in with that GitHub account
 *   node scripts/members.mjs rotate <name>   new token; the old one, and command-line sign-ins, stop working
 *   node scripts/members.mjs revoke <name>   turn the member off: every token and sign-in (its mail is kept)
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
import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const positional = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.match(/^--(url|db|config|github)$/));
const [cmd, rawName, rawLogin] = positional;
const DB = opt("db") || "nudgewire";
const where = flag("local") ? "--local" : "--remote";
// A personal deploy config (gitignored) keeps your database id out of the repo.
const cfgFile = opt("config") || (existsSync(join(dirname(fileURLToPath(import.meta.url)), "..", "wrangler.deploy.toml")) ? "wrangler.deploy.toml" : null);
const cfg = cfgFile && !flag("local") ? ` -c "${cfgFile}"` : "";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function die(msg) { console.error(msg); process.exit(1); }

function sql(statement) {
  // --command, because with --file the remote database answers with a summary, not rows.
  // Every value in these statements is a validated name, a hex hash or a timestamp,
  // and none contains a double quote, so the shell line is safe.
  if (statement.includes('"')) die("internal error: unexpected quote in statement");
  try {
    const out = execSync(`npx wrangler d1 execute ${DB} ${where}${cfg} --json --command "${statement}"`, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return JSON.parse(out.slice(out.indexOf("[")))[0]?.results ?? [];
  } catch (e) {
    die(`wrangler failed: ${(e.stderr || e.message).toString().trim().split("\n").slice(-3).join("\n")}`);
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

/** GitHub usernames: letters, numbers and single dashes, up to 39 characters. */
function githubLogin(v) {
  const l = String(v ?? "").trim().replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/.test(l)) die("That isn't a valid GitHub username.");
  return l;
}

function printSignIn(n, login) {
  const base = opt("url")?.replace(/\/+$/, "") || "https://<your-worker>";
  console.log(`\n"${n}" signs in with the GitHub account "${login}". Send them:`);
  console.log(`  Claude Code (with doorbell): npx nudgewire setup --url ${base} --login`);
  console.log(`  claude.ai or Claude Code's /mcp menu: add ${base}/mcp and sign in with GitHub`);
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
    const login = opt("github") !== undefined ? githubLogin(opt("github")) : null;
    if (login && sql(`SELECT name FROM members WHERE github = '${login}'`).length) die(`GitHub account "${login}" already belongs to another member.`);
    const token = newToken();
    sql(`INSERT INTO members (name, token_hash, created_at, github) VALUES ('${n}', '${hash(token)}', '${now()}', ${login ? `'${login}'` : "NULL"})`);
    if (login) printSignIn(n, login); // the token is never shown: they sign in instead
    else printToken(n, token);
    break;
  }
  case "github": {
    const n = name();
    const login = githubLogin(rawLogin);
    if (!sql(`SELECT name FROM members WHERE name = '${n}'`).length) die(`No member "${n}".`);
    const other = sql(`SELECT name FROM members WHERE github = '${login}' AND name <> '${n}'`);
    if (other.length) die(`GitHub account "${login}" already belongs to "${other[0].name}".`);
    sql(`UPDATE members SET github = '${login}' WHERE name = '${n}'`);
    printSignIn(n, login);
    break;
  }
  case "rotate": {
    const n = name();
    if (!sql(`SELECT name FROM members WHERE name = '${n}'`).length) die(`No member "${n}".`);
    const token = newToken();
    sql(`UPDATE members SET token_hash = '${hash(token)}', rotated_at = '${now()}', revoked_at = NULL WHERE name = '${n}'`);
    sql(`DELETE FROM member_tokens WHERE name = '${n}'`);
    console.log(`The old token for "${n}", and any command-line sign-ins, no longer work.`);
    printToken(n, token);
    break;
  }
  case "revoke": {
    const n = name();
    if (!sql(`SELECT name FROM members WHERE name = '${n}' AND revoked_at IS NULL`).length) die(`No active member "${n}".`);
    sql(`UPDATE members SET revoked_at = '${now()}' WHERE name = '${n}'`);
    console.log(`"${n}" is revoked: its tokens and GitHub sign-ins stop working at once. Its mail is kept; rotate gives it a new token.`);
    break;
  }
  case "list": {
    const rows = sql("SELECT name, created_at, rotated_at, revoked_at, github FROM members ORDER BY name");
    if (!rows.length) { console.log("No members yet. Add one with: node scripts/members.mjs add <name>"); break; }
    for (const r of rows) {
      const state = r.revoked_at ? `revoked ${r.revoked_at.slice(0, 10)}` : "active";
      console.log(`${r.name.padEnd(30)} ${state.padEnd(20)} created ${r.created_at.slice(0, 10)}${r.rotated_at ? `, rotated ${r.rotated_at.slice(0, 10)}` : ""}${r.github ? `  github: ${r.github}` : ""}`);
    }
    break;
  }
  default:
    die("Usage: node scripts/members.mjs add|github|rotate|revoke|list [name] [--github <login>] [--local] [--url https://<worker>] [--db nudgewire]");
}
