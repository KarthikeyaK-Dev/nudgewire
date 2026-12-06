#!/usr/bin/env node
/**
 * Doorbell: prints one line each time new mail arrives for a mailbox name,
 * and nothing otherwise. Run it under Claude Code's Monitor tool, so the
 * session wakes only when there is mail; waiting costs no Claude usage.
 *
 *   Local mailbox (same PC):   node doorbell.mjs --name <your mailbox name>
 *   Cloud, one session:        node doorbell.mjs --cloud --as <member>/<project>[/<session>]
 *   Cloud mailbox (Cloudflare): node doorbell.mjs --url https://<worker>/mcp/<your token>
 *
 * Mail that was already waiting when the doorbell starts is announced at once.
 * Problems are printed too (prefixed "doorbell error"), so a broken doorbell
 * is never silent.
 *
 * Restart policy: %USERPROFILE%\.nudgewire\doorbell.json (or --config):
 *   {"restart": "always"}                       restart after every 30-min stretch (default)
 *   {"restart": "never"}                        one stretch, then stay off
 *   {"restart": "hours", "hours": "09:00-19:00", "days": ["mon","tue","wed","thu","fri"]}
 * In "hours" mode the doorbell stops itself at the end of the hours and prints PAUSED.
 * `node doorbell.mjs --status` prints what the session should do when a stretch ends:
 *   RESTART | RESUME AT <local time> (<ISO time>) | OFF
 */
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { readFileSync } from "node:fs";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const say = (line) => process.stdout.write(line + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function announce(name, msgs) {
  const from = [...new Set(msgs.map((m) => m.from))].join(", ");
  const subj = msgs.find((m) => m.subject)?.subject;
  say(`MAIL: ${msgs.length} new message(s) for ${name} from ${from}${subj ? ` (re: ${subj})` : ""}. Call read_inbox and handle it.`);
}

// ---------------------------------------------------------------- restart policy
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const CONFIG_PATH = args.config || join(homedir(), ".nudgewire", "doorbell.json");
// Saved by `nudgewire setup --url`, one file per Claude Code account (config folder).
const CLOUD_PATH = process.env.NUDGEWIRE_CLOUD || join(homedir(), ".nudgewire", `cloud-${basename(process.env.CLAUDE_CONFIG_DIR || ".claude")}.json`);

const DB_PATH = process.env.NUDGEWIRE_DB || process.env.MAILBOX_DB || join(homedir(), ".nudgewire", "nudgewire.db");

/** The session's own settings, saved with the update_settings tool (null if none). */
async function sessionSettings(name) {
  if (!name || args.config) return null; // an explicit --config file wins
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(DB_PATH, { readOnly: true, timeout: 5000 });
    try {
      const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
      const row = has ? db.prepare("SELECT json FROM settings WHERE name = ?").get(name) : null;
      return row ? JSON.parse(row.json) : null;
    } finally { db.close(); }
  } catch { return null; } // no mailbox yet: fall back to the file
}

/** Policy order: the session's own settings, then doorbell.json, then "always". */
async function loadPolicy(name) {
  const own = await sessionSettings(name);
  if (own) return parsePolicy(own, "your mailbox settings");
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw new Error(`cannot read ${CONFIG_PATH}: ${e.message}`);
  }
  return parsePolicy(cfg, CONFIG_PATH);
}

function parsePolicy(cfg, source) {
  const restart = cfg.restart ?? "always";
  if (!["always", "never", "hours"].includes(restart)) throw new Error(`"restart" must be always, never or hours (in ${source})`);
  const hm = String(cfg.hours ?? "09:00-19:00").match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!hm) throw new Error(`"hours" must look like 09:00-19:00 (in ${source})`);
  const start = +hm[1] * 60 + +hm[2];
  const end = +hm[3] * 60 + +hm[4];
  const days = (cfg.days ?? ["mon", "tue", "wed", "thu", "fri"]).map((d) => DAYS.indexOf(String(d).slice(0, 3).toLowerCase()));
  if (days.some((d) => d < 0)) throw new Error(`"days" must be names like mon, tue (in ${source})`);
  return { restart, start, end, days };
}

/** Is `t` inside the working hours? (A range like 22:00-06:00 runs past midnight.) */
function inHours(p, t) {
  const min = t.getHours() * 60 + t.getMinutes();
  if (p.start <= p.end) return p.days.includes(t.getDay()) && min >= p.start && min < p.end;
  // Overnight: the late part belongs to today, the early part to yesterday's shift.
  if (min >= p.start) return p.days.includes(t.getDay());
  return min < p.end && p.days.includes((t.getDay() + 6) % 7);
}

/** Next time the working hours begin, after `t`. */
function nextStart(p, t) {
  for (let d = 0; d <= 7; d++) {
    const c = new Date(t);
    c.setDate(c.getDate() + d);
    c.setHours(Math.floor(p.start / 60), p.start % 60, 0, 0);
    if (c > t && p.days.includes(c.getDay())) return c;
  }
  return null;
}

/** What should happen when a 30-minute stretch ends. */
function decide(p, t = new Date()) {
  if (p.restart === "always") return "RESTART";
  if (p.restart === "never") return "OFF";
  if (inHours(p, t)) return "RESTART";
  const n = nextStart(p, t);
  if (!n) return "OFF";
  const local = n.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" });
  return `RESUME AT ${local} (${n.toISOString()})`;
}

/** In "hours" mode, stop the doorbell once the hours are over. */
function checkHours(p) {
  if (p.restart === "hours" && !inHours(p, new Date())) {
    say(`PAUSED: outside working hours. ${decide(p)}. Mail that arrives meanwhile waits and is announced when the doorbell starts again.`);
    process.exit(0);
  }
}

async function local(name) {
  const { DatabaseSync } = await import("node:sqlite");
  const path = DB_PATH;
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  } catch (e) {
    say(`doorbell error: cannot open mailbox at ${path}: ${e.message}`);
    process.exit(1);
  }
  // Mailboxes made by server v1.0 have no delivered_at column until a newer
  // server opens them, so build the query from the columns that exist.
  let q = null;
  const prepare = () => {
    const cols = db.prepare("PRAGMA table_info(messages)").all().map((c) => c.name);
    if (!cols.length) return null; // no mailbox table yet
    const notShown = cols.includes("delivered_at") ? "AND delivered_at IS NULL" : "";
    return db.prepare(
      `SELECT id, sender AS "from", subject FROM messages
        WHERE recipient = ? AND read_at IS NULL ${notShown} AND id > ? ORDER BY id`,
    );
  };
  let last = 0;
  let failures = 0;
  let tick = 0;
  for (;;) {
    // Pick up settings changed with update_settings, about once a minute.
    if (++tick % 60 === 0) { try { policy = await loadPolicy(name); } catch (e) { say(`doorbell error: ${e.message}`); } }
    checkHours(policy);
    try {
      q ??= prepare();
      if (!q) { await sleep(1000); continue; }
      const rows = q.all(name, last);
      if (rows.length) {
        last = rows[rows.length - 1].id;
        announce(name, rows);
      }
      failures = 0;
    } catch (e) {
      q = null; // the table may have been upgraded; rebuild the query
      if (++failures === 5) say(`doorbell error: mailbox unreadable: ${e.message}`);
    }
    await sleep(1000);
  }
}

/**
 * Server address and token: saved by `nudgewire setup --url` (--cloud), from an
 * environment variable (--token-env), or the older https://<worker>/mcp/<token> form.
 */
function cloudTarget(url) {
  if ("cloud" in args) {
    try {
      const c = JSON.parse(readFileSync(CLOUD_PATH, "utf8"));
      return { origin: c.url, token: c.token };
    } catch {
      say(`doorbell error: no cloud settings in ${CLOUD_PATH}; run: npx nudgewire setup --url <server> --token <token>`);
      process.exit(1);
    }
  }
  const origin = url?.match(/^(https?:\/\/[^/]+)/)?.[1];
  const inPath = url?.match(/^https?:\/\/[^/]+\/mcp\/([^/?#]+)/)?.[1];
  const token = args["token-env"] ? process.env[args["token-env"]] : inPath ? decodeURIComponent(inPath) : undefined;
  if (!origin || !token) {
    say("doorbell error: use --cloud (after setup --url), --url https://<worker> --token-env <VAR>, or --url https://<worker>/mcp/<token>");
    process.exit(1);
  }
  return { origin, token };
}

/** --as: watch one session's address (from set_name) instead of the whole member. */
const asParam = () => (args.as ? `&as=${encodeURIComponent(args.as)}` : "");

/** --status for a cloud mailbox: the member's own saved settings decide. */
async function cloudStatus(url) {
  const { origin, token } = cloudTarget(url);
  try {
    const res = await fetch(`${origin}/doorbell?peek=1${asParam()}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
    if (res.ok) {
      const d = await res.json();
      if (d.settings) policy = parsePolicy(d.settings, "your mailbox settings");
    }
  } catch {} // unreachable: fall back to the local policy file
  say(decide(policy)); // no process.exit here: exiting during a fetch can crash Node on Windows
}

async function cloud(url) {
  const { origin, token } = cloudTarget(url);
  const bell = `${origin}/doorbell`;
  const headers = { authorization: `Bearer ${token}` };
  let last = 0;
  let failures = 0;
  for (;;) {
    checkHours(policy);
    try {
      // The server holds this request open until mail arrives or ~25 s pass.
      const res = await fetch(`${bell}?after=${last}${asParam()}`, { headers, signal: AbortSignal.timeout(40_000) });
      if (res.status === 401) {
        say("doorbell error: the mailbox rejected this token (wrong, rotated or revoked)");
        process.exit(1);
      }
      if (res.status === 403) {
        say(`doorbell error: "${args.as}" isn't one of this member's addresses`);
        process.exit(1);
      }
      if (res.status === 429) {
        say("doorbell error: too many failed sign-ins from this address; the mailbox is refusing for a while");
        process.exit(1);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      // The member's own settings (saved with update_settings) decide when to listen.
      if (data.settings && !args.config) policy = parsePolicy(data.settings, "your mailbox settings");
      if (data.messages?.length) {
        last = Math.max(last, ...data.messages.map((x) => x.id));
        announce(data.you, data.messages);
      }
      failures = 0;
    } catch (e) {
      if (++failures === 5) say(`doorbell error: cannot reach the mailbox (${e.message}); still retrying`);
      await sleep(Math.min(5000 * failures, 60_000));
    }
  }
}

// Anything unexpected is printed to stdout too, so the Monitor shows it.
process.on("uncaughtException", (e) => { say(`doorbell error: ${e.message}`); process.exit(1); });
process.on("unhandledRejection", (e) => { say(`doorbell error: ${e?.message ?? e}`); process.exit(1); });

let policy;
try { policy = await loadPolicy(args.name); } catch (e) { say(`doorbell error: ${e.message}`); process.exit(1); }

if ("status" in args && (args.url || "cloud" in args)) await cloudStatus(args.url);
else if ("status" in args) { say(decide(policy)); process.exit(0); }
else if (args.url || "cloud" in args) await cloud(args.url);
else if (args.name) await local(args.name);
else {
  say("doorbell error: pass --name <mailbox name> or --url <cloud mailbox URL>");
  process.exit(1);
}
