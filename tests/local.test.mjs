import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { rmSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
const SERVER = fileURLToPath(new URL("../local/server.mjs", import.meta.url));
const DIR = tmpdir() + "/nudgewire-test";
const DB = DIR + "/test2-mailbox.db";
for (const s of ["", "-wal", "-shm"]) rmSync(DB + s, { force: true });
for (const d of ["ledger", "proj-w", "other"]) mkdirSync(`${DIR}/${d}`, { recursive: true });
setTimeout(() => { console.log("TIMEOUT"); process.exit(1); }, 60000).unref();

function start(env, cwd) {
  const p = spawn(process.execPath, ["--no-warnings", SERVER], { cwd: `${DIR}/${cwd}`, env: { ...process.env, MAILBOX_AGENT: "", MAILBOX_NAME: "", MAILBOX_DB: "", NUDGEWIRE_NAME: "", NUDGEWIRE_AGENT: "", CLAUDE_CONFIG_DIR: "", NUDGEWIRE_DB: DB, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map(); let id = 0;
  createInterface({ input: p.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  const rpc = (method, params) => new Promise((res) => { const i = ++id; waiting.set(i, res); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); });
  const tool = async (n, a = {}) => { const r = await rpc("tools/call", { name: n, arguments: a }); return r.result.isError ? { ERROR: r.result.content[0].text } : JSON.parse(r.result.content[0].text); };
  return { p, rpc, tool, close: () => new Promise((r) => { p.on("exit", r); p.stdin.end(); }) };
}
const check = (c, l, extra = "") => { console.log((c ? "PASS " : "FAIL ") + l + (c ? "" : "  -> " + JSON.stringify(extra))); if (!c) process.exitCode = 1; };

// --- old-schema DB (v0) gets migrated
{ const d = new DatabaseSync(DB); d.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, broadcast INTEGER NOT NULL DEFAULT 0, subject TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT); CREATE TABLE agents (name TEXT PRIMARY KEY, last_seen TEXT NOT NULL); INSERT INTO messages (thread_id,sender,recipient,body,created_at) VALUES ('old','x','y','old mail','2026-01-01');`); d.close(); }

const P = start({ NUDGEWIRE_AGENT: "personal" }, "ledger");
const W = start({ CLAUDE_CONFIG_DIR: "/x/.claude-work" }, "proj-w");
const pw = await P.tool("whoami"), ww = await W.tool("whoami");
check(pw.you === "personal-ledger", "name = account-folder (env)", pw);
check(ww.you === "work-proj-w", "account taken from CLAUDE_CONFIG_DIR", ww);
{ const d = new DatabaseSync(DB); check(d.prepare("PRAGMA user_version").get().user_version === 3 && d.prepare("SELECT body FROM messages").get().body === "old mail", "old DB migrated, old mail kept"); d.close(); }

// S1: identity
const P2 = start({ NUDGEWIRE_AGENT: "personal" }, "ledger");
check((await P2.tool("whoami")).you === "personal-ledger-2", "2nd session same project gets -2");
check((await P2.tool("set_name", { name: "work-proj-w" })).ERROR, "can't take a live session's name");
check((await P2.tool("set_name", { name: "helper" })).you === "helper", "can take a free name");
check((await P2.tool("set_name", { name: "personal-ledger-2" })).you === "personal-ledger-2", "old name was released");

// #3 typos + prefix addressing
check((await P.tool("send_message", { to: "wrok", body: "x" })).ERROR?.includes("No session"), "unknown name rejected");
check((await P.tool("send_message", { to: "nobody", body: "x", force: true })).sent, "force queues it");
check((await W.tool("send_message", { to: "personal", body: "x" })).ERROR?.includes("several"), "ambiguous prefix rejected");
const s = await P.tool("send_message", { to: "work", subject: "hi", body: "Q1" });
check(s.sent && s.to[0] === "work-proj-w", "prefix 'work' resolves to the one work session", s);

// S3
check((await P.tool("send_message", { to: "work", subject: "x".repeat(201), body: "x" })).ERROR?.includes("subject"), "subject capped at 200");

// S2: thread outsiders
check((await P2.tool("send_message", { to: "work", body: "x", thread_id: s.thread_id })).ERROR, "non-participant can't post in thread");
check((await P.tool("send_message", { to: "personal-ledger-2", body: "x", thread_id: s.thread_id })).ERROR?.includes("not part"), "can't add an outsider to a thread");

// R1: delivery + ack
const r1 = await W.tool("read_inbox");
check(r1.count === 1 && r1.messages[0].body === "Q1", "work gets Q1");
check((await W.tool("read_inbox")).count === 0, "not handed out twice right away");
check((await W.tool("whoami")).unhandled === 1, "still unhandled until reply/ack");
await W.tool("send_message", { to: "personal-ledger", body: "A1", thread_id: s.thread_id });
check((await W.tool("whoami")).unhandled === 0, "reply in thread marks it handled");
const a1 = await P.tool("read_inbox");
await P.tool("ack", { ids: [a1.messages[0].id] });
check((await P.tool("whoami")).unhandled === 0, "ack marks handled");

// redelivery after 10 min (simulated), then final
const s2 = await P.tool("send_message", { to: "work", body: "Q2" });
await W.tool("read_inbox");
{ const d = new DatabaseSync(DB); d.prepare("UPDATE messages SET delivered_at='2000-01-01' WHERE body='Q2'").run(); d.close(); }
const again = await W.tool("read_inbox");
check(again.count === 1 && again.messages[0].shown_before === true, "unhandled mail comes back once, flagged");
{ const d = new DatabaseSync(DB); d.prepare("UPDATE messages SET delivered_at='2000-01-01' WHERE body='Q2'").run(); d.close(); }
check((await W.tool("read_inbox")).count === 0 && (await W.tool("whoami")).unhandled === 0, "...and then not again");

// live wait still works
const t0 = Date.now();
const wt = W.tool("wait_for_message", { timeout_seconds: 10 });
setTimeout(() => P.tool("send_message", { to: "work", body: "live" }), 1000);
const got = await wt;
check(got.count === 1 && Date.now() - t0 < 4000, "wait_for_message live");

// restart: name comes back
await P.close();
const P3 = start({ NUDGEWIRE_AGENT: "personal" }, "ledger");
check((await P3.tool("whoami")).you === "personal-ledger", "restarted session gets its name back");


// ---- review fixes
// legacy one-word names: "work" row from v1.0 with unread mail, no session behind it
{ const d = new DatabaseSync(DB); d.exec("INSERT OR REPLACE INTO agents (name,last_seen) VALUES ('legacyacct','2026-12-05T00:00:00Z'); INSERT INTO messages (thread_id,sender,recipient,body,created_at) VALUES ('lt','personal-ledger','legacyacct','stranded','2026-12-05');"); d.close(); }
const L = start({ NUDGEWIRE_AGENT: "legacyacct" }, "other");
const lw = await L.tool("whoami");
check(lw.you === "legacyacct-other" && lw.unhandled === 1, "new session adopts mail left for its old one-word name", lw);
check(!(await P3.tool("list_agents")).agents.some((a) => a.name === "legacyacct"), "old one-word name removed");
const rp = await L.tool("read_inbox");
check((await L.tool("send_message", { to: "personal-ledger", body: "reply", thread_id: "lt" })).sent, "can reply in a thread that used the old name");

// stale exact name gives way to live prefix session
{ const d = new DatabaseSync(DB); d.exec("INSERT OR REPLACE INTO agents (name,last_seen) VALUES ('work','2026-12-05T00:00:00Z')"); d.close(); }
const sw = await P3.tool("send_message", { to: "work", body: "to live work" });
check(sw.to?.[0] === "work-proj-w", "dead exact 'work' loses to live work-proj-w", sw);

// dead prefix sessions don't make it ambiguous
{ const d = new DatabaseSync(DB); d.exec("INSERT OR REPLACE INTO agents (name,last_seen,claim_token,pid) VALUES ('work-old','2026-01-01T00:00:00Z','x',999999)"); d.close(); }
check((await P3.tool("send_message", { to: "work", body: "x" })).to?.[0] === "work-proj-w", "closed work-old ignored when a live work-* exists");

// race: 4 sessions start at once in the same folder -> 4 different names
const many = [1, 2, 3, 4].map(() => start({ NUDGEWIRE_AGENT: "race" }, "other"));
const names = await Promise.all(many.map((m) => m.tool("whoami").then((w) => w.you)));
check(new Set(names).size === 4, "simultaneous starts get distinct names", names);
for (const m of many) m.p.kill();
for (const x of [L]) x.p.kill();
// ---- per-session settings
const s0 = await W.tool("whoami");
check(s0.settings_configured === false, "settings: unconfigured at first");
check((await W.tool("get_settings")).restart === "always", "settings: defaults are always / anyone");
check((await W.tool("update_settings", { restart: "sometimes" })).ERROR, "settings: bad restart rejected");
check((await W.tool("update_settings", { hours: "9-5" })).ERROR, "settings: bad hours rejected");
check((await W.tool("update_settings", { days: ["funday"] })).ERROR, "settings: bad day rejected");
const saved = await W.tool("update_settings", { restart: "hours", hours: "9:00-18:30", days: ["Mon", "tue"], accept_from: ["personal-ledger"] });
check(saved.saved && saved.hours === "09:00-18:30" && saved.days.join() === "mon,tue", "settings: saved and normalized", saved);
check((await W.tool("whoami")).settings_configured === true, "settings: now configured");

// accept_from: personal-ledger allowed, personal-ledger-2 not
check((await P3.tool("send_message", { to: "work-proj-w", body: "allowed" })).sent, "accept_from: listed sender gets through");
check((await P2.tool("send_message", { to: "work-proj-w", body: "sibling" })).sent, "accept_from: a listed name also covers its -2 sibling (same account and folder)");
const X = start({ NUDGEWIRE_AGENT: "stranger" }, "other");
await X.tool("whoami");
check((await X.tool("send_message", { to: "work-proj-w", body: "blocked" })).ERROR?.includes("only accepts mail from"), "accept_from: others are refused");
// but if work starts a thread with the stranger, the stranger may reply
const wt2 = await W.tool("send_message", { to: "stranger-other", body: "question for you" });
check((await X.tool("send_message", { to: "work-proj-w", body: "my answer", thread_id: wt2.thread_id })).sent, "accept_from: a reply to someone who wrote to you is allowed");
X.p.kill();
check((await W.tool("update_settings", { accept_from: "anyone" })).accept_from === "anyone", "accept_from: back to anyone");

for (const x of [W, P2, P3]) x.p.kill();

// ---- rename: mail in the old ~/.claude-mailbox is copied to ~/.nudgewire on first start
{
  const { existsSync } = await import("node:fs");
  const home = `${DIR}/home-${Date.now()}`;
  mkdirSync(`${home}/.claude-mailbox`, { recursive: true });
  const old = new DatabaseSync(`${home}/.claude-mailbox/mailbox.db`);
  old.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL, broadcast INTEGER NOT NULL DEFAULT 0, subject TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT);
            CREATE TABLE agents (name TEXT PRIMARY KEY, last_seen TEXT NOT NULL);
            INSERT INTO messages (thread_id,sender,recipient,body,created_at) VALUES ('t','someone','renamed-other','kept across the rename','2026-12-05');`);
  old.close();
  const R = start({ NUDGEWIRE_DB: "", USERPROFILE: home, HOME: home, NUDGEWIRE_AGENT: "renamed" }, "other");
  const w = await R.tool("whoami");
  check(existsSync(`${home}/.nudgewire/nudgewire.db`), "rename: new mailbox file created in ~/.nudgewire");
  check(w.unhandled === 1 && (await R.tool("read_inbox")).messages?.[0]?.body === "kept across the rename", "rename: old mail copied over", w);
  R.p.kill();
}

// ---- Phase 3: loop guard, thread cap, retention
{
  const DB3 = `${DIR}/loop-${Date.now()}.db`;
  const X = start({ NUDGEWIRE_DB: DB3, NUDGEWIRE_NAME: "loop-x" }, "other");
  const Y = start({ NUDGEWIRE_DB: DB3, NUDGEWIRE_NAME: "loop-y" }, "other");
  await X.tool("whoami"); await Y.tool("whoami");
  const t = (await X.tool("send_message", { to: "loop-y", body: "user asked: hi", auto: false })).thread_id;
  let blocked = null, sent = 1;
  for (let i = 0; i < 10 && !blocked; i++) {
    const r = await (i % 2 ? X : Y).tool("send_message", { to: i % 2 ? "loop-y" : "loop-x", body: `auto ${i}`, thread_id: t });
    if (r.ERROR) blocked = r.ERROR; else sent++;
  }
  check(sent === 7 && blocked?.includes("automatically"), "loop guard: 6 automatic replies in a row, then refused", { sent, blocked });
  check((await X.tool("read_thread", { thread_id: t })).messages.at(-1).automatic === true, "messages show automatic: true");
  check((await Y.tool("send_message", { to: "loop-x", body: "user said go on", thread_id: t, auto: false })).sent, "loop guard: a person-requested message is allowed");
  check((await X.tool("send_message", { to: "loop-y", body: "auto again", thread_id: t })).sent, "loop guard: automatic replies resume after a person steps in");
  // thread cap of 20 (9 so far)
  let capped = null;
  for (let i = 0; i < 15 && !capped; i++) {
    const r = await (i % 2 ? X : Y).tool("send_message", { to: i % 2 ? "loop-y" : "loop-x", body: `manual ${i}`, thread_id: t, auto: false });
    if (r.ERROR) capped = { i, e: r.ERROR };
  }
  check(capped?.i === 11 && capped.e.includes("20 messages"), "thread stops at 20 messages", capped);
  // retention: handled mail older than 30 days is deleted on start; unhandled is kept
  X.p.kill(); Y.p.kill();
  await new Promise((r) => setTimeout(r, 300));
  const d = new DatabaseSync(DB3);
  d.exec(`INSERT INTO messages (thread_id,sender,recipient,body,created_at,read_at) VALUES ('old','a','loop-x','old handled','2026-01-01','2026-01-02');
          INSERT INTO messages (thread_id,sender,recipient,body,created_at) VALUES ('old2','a','loop-x','old unhandled','2026-01-01');`);
  d.close();
  const Z = start({ NUDGEWIRE_DB: DB3, NUDGEWIRE_NAME: "loop-z" }, "other");
  await Z.tool("whoami");
  const d2 = new DatabaseSync(DB3);
  const left = d2.prepare("SELECT body FROM messages WHERE thread_id IN ('old','old2')").all().map((r) => r.body);
  d2.close();
  check(left.length === 1 && left[0] === "old unhandled", "retention: old handled mail deleted, unhandled kept", left);
  Z.p.kill();
}
