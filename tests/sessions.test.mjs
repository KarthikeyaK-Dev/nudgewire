// Session addresses (member/project/session) on the cloud server. Needs a local worker:
//   npm run db:init:local && npm run dev -- --port 8799
// then: node --no-warnings tests/sessions.test.mjs
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const URL_ = process.env.NUDGEWIRE_TEST_URL || "http://127.0.0.1:8799";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BELL = fileURLToPath(new URL("../local/doorbell.mjs", import.meta.url));
const check = (c, l, x = "") => { console.log((c ? "PASS " : "FAIL ") + l + (c ? "" : "  -> " + JSON.stringify(x))); if (!c) process.exitCode = 1; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
setTimeout(() => { console.log("TIMEOUT"); process.exit(1); }, 180000).unref();

try { if (!(await fetch(URL_ + "/health")).ok) throw 0; } catch { console.log(`SKIP session tests (no worker at ${URL_})`); process.exit(0); }

const suffix = Date.now().toString(36);
const members = (...a) => execFileSync(process.execPath, ["scripts/members.mjs", ...a, "--local"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const tokenOf = (out) => out.match(/only its hash is stored\):\s+(\S+)/)?.[1];
const ip = `198.51.100.${Math.floor(Math.random() * 200) + 20}`;

/** One MCP connection: initialize, keep the session id the server hands out, call tools. */
async function connect(token, { keepSession = true } = {}) {
  let sid = null;
  const post = async (body) => {
    const headers = { "content-type": "application/json", "cf-connecting-ip": ip, authorization: `Bearer ${token}` };
    if (sid) headers["mcp-session-id"] = sid;
    const r = await fetch(`${URL_}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
    if (keepSession && !sid) sid = r.headers.get("mcp-session-id");
    return r.json();
  };
  await post({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  const tool = async (name, args = {}) => {
    const r = (await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result;
    return r.isError ? { ERROR: r.content[0].text } : r.structuredContent;
  };
  const close = () => fetch(`${URL_}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${token}`, "mcp-session-id": sid, "cf-connecting-ip": ip } });
  return { tool, close, get sid() { return sid; } };
}

const M = `kp-${suffix}`, O = `other-${suffix}`;
const tm = tokenOf(members("add", M)), to = tokenOf(members("add", O));

const s1 = await connect(tm), s2 = await connect(tm), s3 = await connect(tm), b = await connect(to);
check(s1.sid && s2.sid && s1.sid !== s2.sid, "each connection gets its own session id");
const w0 = await s1.tool("whoami");
check(w0.you === M && w0.hint?.includes("set_name"), "unnamed session is the member, with a hint to set_name", w0);

const n1 = await s1.tool("set_name", { project: "My Project!" });
check(n1.you === `${M}/my-project`, "first session in a project: member/project", n1);
check((await s2.tool("set_name", { project: "my-project" })).you === `${M}/my-project/2`, "second session in the same project: /2");
check((await s1.tool("set_name", { project: "my-project" })).you === `${M}/my-project`, "set_name again keeps the same address");
check((await s3.tool("set_name", { project: "my-project", session: "Reviewer" })).you === `${M}/my-project/reviewer`, "named session: member/project/reviewer");
const s4 = await connect(tm);
check((await s4.tool("set_name", { project: "my-project", session: "reviewer" })).ERROR?.includes("held by another"), "a held session name can't be taken");
check((await s4.tool("set_name", { project: "my-project", session: "7" })).ERROR?.includes("number"), "a session name can't be just a number");
check((await s1.tool("whoami")).you === `${M}/my-project`, "whoami shows the session address");

// exact delivery
const m1 = await b.tool("send_message", { to: `${M}/my-project/2`, body: "for session 2 only", auto: false });
check(m1.sent && !m1.note, "send to a held session address", m1);
check((await s1.tool("read_inbox")).count === 0, "session 1 doesn't get session 2's mail");
check((await s3.tool("read_inbox")).count === 0, "the reviewer doesn't get it either");
const r2 = await s2.tool("read_inbox");
check(r2.count === 1 && r2.messages[0].to === `${M}/my-project/2`, "session 2 gets its own mail", r2);

// member-level mail: whichever session reads first
await b.tool("send_message", { to: M, body: "anyone of you", auto: false });
check((await s3.tool("read_inbox")).count === 1, "mail to the bare member reaches a session");
check((await s1.tool("read_inbox")).count === 0, "...and only one of them");

// session to session, same member
const ss = await s1.tool("send_message", { to: `${M}/my-project/reviewer`, body: "please review", auto: false });
check(ss.sent, "a session can message another session of the same member", ss);
const rv = await s3.tool("read_inbox");
check(rv.count === 1 && rv.messages[0].from === `${M}/my-project`, "the reviewer sees who sent it", rv);
check((await s3.tool("send_message", { to: `${M}/my-project`, body: "looks good", thread_id: ss.thread_id })).sent, "reply in the thread to the sending session");
const back = await s1.tool("read_inbox");
check(back.count === 1 && back.messages[0].body === "looks good", "the reply reaches session 1 only", back);
check((await s2.tool("read_thread", { thread_id: ss.thread_id })).messages?.length === 2, "another session of the member can read the thread");
check((await b.tool("read_thread", { thread_id: ss.thread_id })).ERROR, "another member can't");
check((await s1.tool("send_message", { to: `${M}/my-project`, body: "me" })).ERROR?.includes("yourself"), "a session can't message itself");

// replies between members keep the session address
const q = await s2.tool("send_message", { to: O, body: "question from session 2", auto: false });
const bq = await b.tool("read_inbox");
check(bq.messages?.[0]?.from === `${M}/my-project/2`, "the other member sees the session address", bq);
check((await b.tool("send_message", { to: `${M}/my-project/2`, body: "answer", thread_id: q.thread_id })).sent, "the other member replies to that session");
check((await s2.tool("read_inbox")).messages?.[0]?.body === "answer", "the answer reaches session 2");

// addresses
check((await b.tool("send_message", { to: `nobody-${suffix}/x`, body: "x" })).ERROR?.includes("Unknown"), "unknown member refused");
check((await b.tool("send_message", { to: `${M}/a/b/c`, body: "x" })).ERROR?.includes("Unknown"), "too many address parts refused");
const wait = await s1.tool("send_message", { to: `${M}/closed-project`, body: "later" });
check(wait.sent && wait.note?.includes("waits"), "mail to your own address no one holds waits, with a note", wait);
const guess = await b.tool("send_message", { to: `${M}/closed-project`, body: "guess" });
const guess2 = await b.tool("send_message", { to: `${M}/my-project/2`, body: "guess" });
check(guess.sent && guess2.sent && !guess.note && !guess2.note, "another member can't tell which of your addresses are in use", [guess, guess2]);
const la = await s1.tool("list_agents");
const me1 = la.agents.find((a) => a.name === M);
check(me1?.sessions?.includes(`${M}/my-project/2`) && me1.sessions.includes(`${M}/my-project/reviewer`), "list_agents shows your own open sessions", me1);
const lb = JSON.stringify(await b.tool("list_agents")) + JSON.stringify(await b.tool("whoami")) + JSON.stringify(await b.tool("send_message", { to: "nobody-x", body: "x" }));
check(lb.includes(M) && !lb.includes("my-project"), "other members see your name but none of your session addresses or folder names", lb);
check((await s2.tool("whoami")).your_other_sessions?.includes(`${M}/my-project`), "whoami lists your other sessions");

// doorbell for one session
const peek = async (as, t = tm) => fetch(`${URL_}/doorbell?peek=1&as=${encodeURIComponent(as)}`, { headers: { authorization: `Bearer ${t}`, "cf-connecting-ip": ip } });
check((await peek(`${O}/x`)).status === 403, "doorbell: can't watch another member's address");
const bell = spawn(process.execPath, ["--no-warnings", BELL, "--url", URL_, "--token-env", "TEST_TOKEN", "--as", `${M}/my-project/reviewer`], { env: { ...process.env, TEST_TOKEN: tm }, stdio: ["ignore", "pipe", "inherit"] });
const lines = []; createInterface({ input: bell.stdout }).on("line", (l) => lines.push(l));
await sleep(1500);
await b.tool("send_message", { to: `${M}/my-project/2`, body: "not for the reviewer" });
await b.tool("send_message", { to: `${M}/my-project/reviewer`, body: "for the reviewer", subject: "review" });
for (let i = 0; i < 40 && !lines.some((l) => l.includes("MAIL")); i++) await sleep(500);
bell.kill();
check(lines.filter((l) => l.includes("MAIL")).length === 1 && lines.find((l) => l.includes("MAIL"))?.includes("reviewer"), "doorbell --as rings only for that session's mail", lines);

// closing a session frees its address
await s1.close();
const s5 = await connect(tm);
check((await s5.tool("set_name", { project: "my-project" })).you === `${M}/my-project`, "after a session closes, a new one gets its address");

// a client without a session id stays at the member level
const plain = await connect(tm, { keepSession: false });
check((await plain.tool("set_name", { project: "x" })).ERROR?.includes("can't take"), "a client without a session can't take an address");
check((await plain.tool("whoami")).you === M, "...and works as the member, as before");
