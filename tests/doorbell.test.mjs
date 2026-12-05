// Doorbell tests. Local mode always runs; cloud mode runs when a worker is
// listening on NUDGEWIRE_TEST_URL (e.g. `npm run dev` on port 8799 with the
// dev tokens from .dev.vars.example).
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../local/server.mjs", import.meta.url));
const BELL = fileURLToPath(new URL("../local/doorbell.mjs", import.meta.url));
const DIR = tmpdir() + "/nudgewire-bell-test";
const DB = DIR + "/nudgewire.db";
mkdirSync(DIR + "/p", { recursive: true });
mkdirSync(DIR + "/w", { recursive: true });
for (const s of ["", "-wal", "-shm"]) rmSync(DB + s, { force: true });
setTimeout(() => { console.log("TIMEOUT"); process.exit(1); }, 90000).unref();

const check = (c, l, x = "") => { console.log((c ? "PASS " : "FAIL ") + l + (c ? "" : "  -> " + JSON.stringify(x))); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function server(account, cwd) {
  const p = spawn(process.execPath, ["--no-warnings", SERVER], { cwd: `${DIR}/${cwd}`, env: { ...process.env, NUDGEWIRE_AGENT: account, CLAUDE_CONFIG_DIR: "", NUDGEWIRE_DB: DB }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map(); let id = 0;
  createInterface({ input: p.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  const tool = (n, a = {}) => new Promise((res) => { const i = ++id; waiting.set(i, (m) => res(m.result.isError ? { ERROR: m.result.content[0].text } : JSON.parse(m.result.content[0].text))); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: n, arguments: a } }) + "\n"); });
  return { p, tool };
}
function bell(args) {
  const p = spawn(process.execPath, ["--no-warnings", BELL, ...args], { env: { ...process.env, NUDGEWIRE_DB: DB }, stdio: ["ignore", "pipe", "inherit"] });
  const lines = [];
  createInterface({ input: p.stdout }).on("line", (l) => lines.push(l));
  return { p, lines };
}
async function waitFor(pred, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return true; await sleep(100); } return false; }

// ---------------- local
const P = server("personal", "p"), W = server("work", "w");
const wName = (await W.tool("whoami")).you;
await P.tool("send_message", { to: "work", body: "waiting before the bell started" });
const b = bell(["--name", wName]);
check(await waitFor(() => b.lines.length === 1, 5000) && b.lines[0].startsWith("MAIL: 1 new message(s) for work-w from personal-p"), "local: announces mail already waiting", b.lines);

const t0 = Date.now();
await P.tool("send_message", { to: "work", subject: "status", body: "new one" });
check(await waitFor(() => b.lines.length === 2, 5000), `local: rings within ${((Date.now() - t0) / 1000).toFixed(1)}s of a new message`, b.lines);
check(b.lines[1].includes("(re: status)"), "local: line names the subject", b.lines[1]);

await W.tool("read_inbox");
await sleep(2500);
check(b.lines.length === 2, "local: quiet after mail is read (no repeats)", b.lines);
b.p.kill();

// ---------------- restart policy
{
  const { writeFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const status = (cfg) => {
    const p = `${DIR}/policy.json`;
    writeFileSync(p, JSON.stringify(cfg));
    try {
      return execFileSync(process.execPath, ["--no-warnings", BELL, "--status", "--config", p], { encoding: "utf8" }).trim();
    } catch (e) {
      return String(e.stdout).trim(); // bad settings exit 1 with an error line
    }
  };
  const t = new Date();
  const hh = (h) => String((h + 24) % 24).padStart(2, "0");
  const today = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][t.getDay()];
  check(status({}) === "RESTART", "policy: default is always restart");
  check(status({ restart: "never" }) === "OFF", "policy: never -> OFF");
  check(status({ restart: "hours", hours: `${hh(t.getHours())}:00-${hh(t.getHours())}:59`, days: [today] }) === "RESTART", "policy: inside hours -> RESTART");
  check(/^RESUME AT .+\(\d{4}-.+Z\)$/.test(status({ restart: "hours", hours: `${hh(t.getHours() + 3)}:00-${hh(t.getHours() + 4)}:00`, days: [today] })), "policy: outside hours -> RESUME AT <time>");
  check(status({ restart: "sometimes" }).startsWith("doorbell error"), "policy: bad value is reported");

  writeFileSync(`${DIR}/off.json`, JSON.stringify({ restart: "hours", hours: `${hh(t.getHours() + 3)}:00-${hh(t.getHours() + 4)}:00`, days: [today] }));
  const paused = bell(["--name", "x", "--config", `${DIR}/off.json`]);
  check(await waitFor(() => paused.lines.some((l) => l.startsWith("PAUSED")), 5000), "policy: doorbell pauses itself outside hours");
}

// ---------------- per-session settings beat the shared file
{
  const S = server("work", "w");
  const name = (await S.tool("whoami")).you;
  const { execFileSync } = await import("node:child_process");
  const st = () => execFileSync(process.execPath, ["--no-warnings", BELL, "--status", "--name", name], { env: { ...process.env, NUDGEWIRE_DB: DB }, encoding: "utf8" }).trim();
  check(st() === "RESTART", "session settings: none saved -> default");
  await S.tool("update_settings", { restart: "never" });
  check(st() === "OFF", "session settings: never -> OFF for this session");
  await S.tool("update_settings", { restart: "always" });
  S.p.kill();
}

const bad = bell([]);
check(await waitFor(() => bad.lines.some((l) => l.startsWith("doorbell error")), 5000), "no arguments: prints an error line instead of staying silent");
P.p.kill(); W.p.kill();

// ---------------- cloud
const URL_ = process.env.NUDGEWIRE_TEST_URL || "http://127.0.0.1:8799";
let up = false;
try { up = (await fetch(URL_ + "/health")).ok; } catch {}
if (!up) {
  console.log("SKIP cloud tests (no worker at " + URL_ + ")");
} else {
  const send = async (tok, args) => (await (await fetch(`${URL_}/mcp/${tok}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_message", arguments: args } }) })).json()).result;
  const cb = bell(["--url", `${URL_}/mcp/dev-work-claude-token`]);
  await sleep(1500);
  const t1 = Date.now();
  await send("dev-personal-claude-token", { to: "work-claude", subject: "cloud", body: "hello over the internet" });
  check(await waitFor(() => cb.lines.length === 1, 8000) && cb.lines[0].includes("for work-claude from personal-claude"), `cloud: rings within ${((Date.now() - t1) / 1000).toFixed(1)}s`, cb.lines);
  cb.p.kill();
  const badTok = bell(["--url", `${URL_}/mcp/wrong-token-123456789`]);
  check(await waitFor(() => badTok.lines.some((l) => l.includes("rejected")), 8000), "cloud: bad token prints an error line", badTok.lines);
}
