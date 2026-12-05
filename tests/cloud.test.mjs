// Cloud (Worker) auth and settings tests. Needs a local worker:
//   cp .dev.vars.example .dev.vars && npm run db:init:local && npm run dev -- --port 8799
// then: node --no-warnings tests/cloud.test.mjs
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const URL_ = process.env.NUDGEWIRE_TEST_URL || "http://127.0.0.1:8799";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BELL = fileURLToPath(new URL("../local/doorbell.mjs", import.meta.url));
const check = (c, l, x = "") => { console.log((c ? "PASS " : "FAIL ") + l + (c ? "" : "  -> " + JSON.stringify(x))); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("TIMEOUT"); process.exit(1); }, 180000).unref();

try { if (!(await fetch(URL_ + "/health")).ok) throw 0; } catch { console.log(`SKIP cloud tests (no worker at ${URL_})`); process.exit(0); }

const suffix = Date.now().toString(36);
const members = (...a) => {
  try { return execFileSync(process.execPath, ["scripts/members.mjs", ...a, "--local"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: false }); }
  catch (e) { return "ERR " + e.stderr; }
};
const tokenOf = (out) => out.match(/only its hash is stored\):\s+(\S+)/)?.[1];

// Each test run uses its own client address, so the rate limit doesn't leak between runs.
const ip = `198.51.100.${Math.floor(Math.random() * 200) + 20}`;
async function rpc(method, params, { token, inPath } = {}) {
  const headers = { "content-type": "application/json", "cf-connecting-ip": ip };
  if (token && !inPath) headers.authorization = `Bearer ${token}`;
  const r = await fetch(`${URL_}/mcp${inPath ? "/" + token : ""}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return { status: r.status, body: r.status === 200 ? await r.json() : null };
}
const tool = async (token, name, args = {}, o = {}) => {
  const r = await rpc("tools/call", { name, arguments: args }, { token, ...o });
  if (r.status !== 200) return { HTTP: r.status };
  return r.body.result.isError ? { ERROR: r.body.result.content[0].text } : r.body.result.structuredContent;
};

const A = `alice-${suffix}`, B = `bob-${suffix}`, C = `carol-${suffix}`;
const ta = tokenOf(members("add", A)), tb = tokenOf(members("add", B)), tc = tokenOf(members("add", C));
check(ta && tb && tc && ta.length >= 43, "members add: 256-bit tokens issued");

check((await tool(ta, "whoami")).you === A, "auth: Bearer header works");
check((await tool(ta, "whoami", {}, { inPath: true })).you === A, "auth: token in URL path still works");
check((await tool("dev-personal-claude-token", "whoami")).you === "personal-claude", "auth: legacy AGENT_TOKENS still accepted");
check((await tool("not-a-real-token-123456", "whoami")).HTTP === 401, "auth: wrong token -> 401");

// settings + accept_from
check((await tool(tb, "whoami")).settings_configured === false, "settings: unconfigured at first");
const sv = await tool(tb, "update_settings", { restart: "hours", hours: "8:00-17:00", days: ["mon"], accept_from: [A] });
check(sv.saved && sv.hours === "08:00-17:00", "settings: saved", sv);
check((await tool(tb, "update_settings", { restart: "nope" })).ERROR, "settings: bad value rejected");
check((await tool(ta, "send_message", { to: B, body: "hi bob" })).sent, "accept_from: listed member gets through");
check((await tool(tc, "send_message", { to: B, body: "hi bob" })).ERROR?.includes("only accepts"), "accept_from: others refused");
const t1 = await tool(tb, "send_message", { to: C, body: "question for carol" });
check((await tool(tc, "send_message", { to: B, body: "answer", thread_id: t1.thread_id })).sent, "accept_from: reply to someone who wrote to you allowed");

// doorbell with the token in an env var (not in the URL)
const bell = spawn(process.execPath, ["--no-warnings", BELL, "--url", URL_, "--token-env", "TEST_NUDGEWIRE_TOKEN"], { env: { ...process.env, TEST_NUDGEWIRE_TOKEN: ta }, stdio: ["ignore", "pipe", "inherit"] });
const lines = []; createInterface({ input: bell.stdout }).on("line", (l) => lines.push(l));
await sleep(1500);
await tool(tc, "send_message", { to: A, subject: "ring", body: "doorbell test" });
for (let i = 0; i < 80 && !lines.length; i++) await sleep(100);
check(lines[0]?.startsWith(`MAIL: 1 new message(s) for ${A} from ${C}`), "doorbell: token from env var, header auth", lines);
bell.kill();

// rotate and revoke
const ta2 = tokenOf(members("rotate", A));
check((await tool(ta, "whoami")).HTTP === 401 && (await tool(ta2, "whoami")).you === A, "rotate: old token dead, new one works");
members("revoke", C);
check((await tool(tc, "whoami")).HTTP === 401, "revoke: token stops working at once");
check(!(await tool(ta2, "whoami")).other_agents.includes(C), "revoke: no longer listed");
check(members("list").includes(`${C}`) && members("list").match(new RegExp(`${C}\\s+revoked`)), "list: shows revoked state");

// loop guard: 6 automatic messages in a row, then a person must step in
{
  const t = (await tool(ta2, "send_message", { to: B, body: "user asked", auto: false })).thread_id;
  let sent = 1, err = null;
  for (let i = 0; i < 8 && !err; i++) {
    const r = await tool(i % 2 ? ta2 : tb, "send_message", { to: i % 2 ? B : A, body: "auto " + i, thread_id: t });
    if (r.ERROR) err = r.ERROR; else sent++;
  }
  check(sent === 7 && err?.includes("automatically"), "cloud loop guard: refused after 6 automatic", { sent, err });
  check((await tool(tb, "send_message", { to: A, body: "user ok", thread_id: t, auto: false })).sent, "cloud loop guard: person-requested allowed");
}

// rate limit: 20 wrong tokens from one address, then even a good token is refused for a while
for (let i = 0; i < 20; i++) await tool("wrong-token-xxxxxxxxxx-" + i, "whoami");
check((await tool(ta2, "whoami")).HTTP === 429, "rate limit: address blocked after 20 wrong tokens");
