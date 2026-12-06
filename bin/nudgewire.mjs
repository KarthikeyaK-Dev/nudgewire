#!/usr/bin/env node
/**
 * Nudgewire command line.
 *
 *   npx nudgewire setup                      add Nudgewire to Claude Code (user scope)
 *   npx nudgewire setup --agent work         ...naming this account's sessions work-<folder>
 *   npx nudgewire setup --config-dir ~/.claude-work   ...for a second Claude Code account
 *   npx nudgewire setup --url https://<server> --token <token>   join a cloud mailbox instead
 *   npx nudgewire setup --url https://<server> --login           ...signing in with GitHub instead of a token
 *   npx nudgewire remove [--config-dir ...]  take it out of Claude Code again
 *   npx nudgewire status                     mailbox file, sessions, unhandled mail
 *   npx nudgewire doorbell --name <name>     the doorbell (see README)
 *   npx nudgewire server                     the MCP server itself (Claude Code runs this)
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// node:sqlite prints an "experimental" warning on some Node versions; it is only noise here.
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...more) => {
  const type = typeof more[0] === "string" ? more[0] : more[0]?.type ?? w?.name;
  if (type === "ExperimentalWarning") return;
  return emitWarning.call(process, w, ...more);
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = join(ROOT, "local", "server.mjs");
const DOORBELL = join(ROOT, "local", "doorbell.mjs");
const WIN = process.platform === "win32";
const [cmd, ...rest] = process.argv.slice(2);
const opt = (n) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
const die = (m) => { console.error(m); process.exit(1); };
const home = (p) => (p?.startsWith("~") ? join(homedir(), p.slice(1)) : p);
const fwd = (p) => p.replaceAll("\\", "/");

function checkNode() {
  const [maj, min] = process.versions.node.split(".").map(Number);
  if (maj < 22 || (maj === 22 && min < 13)) die(`Nudgewire needs Node.js 22.13 or newer (you have ${process.versions.node}).`);
}

/** Started from a temporary npx download? Then Claude Code must start it through npx too. */
const viaNpx = /[\\/]_npx[\\/]/.test(ROOT);

/** Run the Claude Code CLI (claude.exe on Windows; an npm-installed claude.cmd as a fallback). */
function claude(args, configDir) {
  const env = { ...process.env };
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  let r = spawnSync("claude", args, { env, encoding: "utf8" });
  if (r.error?.code === "ENOENT" && WIN) {
    // A .cmd file needs cmd.exe. Arguments here are fixed or validated; quote paths with spaces.
    const line = ["claude", ...args.map((a) => (/[\s&|<>^()]/.test(a) ? `"${a.replaceAll('"', "")}"` : a))].join(" ");
    r = spawnSync(line, { env, encoding: "utf8", shell: true });
    if (r.status === 1 && /not recognized/.test(r.stderr)) r.error = { code: "ENOENT" };
  }
  if (r.error?.code === "ENOENT") {
    die("Claude Code's `claude` command was not found. Install Claude Code first: https://claude.com/claude-code");
  }
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

/** Where setup --url keeps a cloud server's address and token for the doorbell (one file per account). */
const cloudFile = (configDir) => join(homedir(), ".nudgewire", `cloud-${basename(configDir || ".claude")}.json`);

/** Open a URL in the default browser, without a shell (the URL has & in it). */
function openBrowser(url) {
  const [cmd, args] = WIN ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  if (process.env.NUDGEWIRE_NO_BROWSER) return; // tests
  try { spawn(cmd, args, { stdio: "ignore", detached: true }).unref(); } catch {}
}

/**
 * Sign in with GitHub in the browser; the server hands this command a key of its own
 * on 127.0.0.1 (like `gh auth login`). Nobody has to pass a token around.
 */
async function browserLogin(url) {
  const state = randomBytes(24).toString("base64url");
  return new Promise((resolveToken, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (u.pathname !== "/done") { res.writeHead(404).end(); return; }
      const ok = u.searchParams.get("state") === state && u.searchParams.get("token");
      res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(ok
        ? `<!doctype html><meta charset="utf-8"><title>Signed in</title><body style="font:16px system-ui;max-width:32rem;margin:15vh auto">
           <h1>Signed in as ${String(u.searchParams.get("member")).replace(/[<>&"]/g, "")}</h1><p>You can close this tab and go back to the terminal.</p>`
        : "<!doctype html><p>This sign-in didn't match. Run the command again.</p>");
      if (!ok) return;
      clearTimeout(timer);
      server.close();
      resolveToken(u.searchParams.get("token"));
    });
    const timer = setTimeout(() => { server.close(); reject(new Error("Sign-in timed out after 5 minutes.")); }, 5 * 60_000);
    server.listen(0, "127.0.0.1", () => {
      const login = `${url}/cli/login?port=${server.address().port}&state=${state}`;
      console.log(`Opening your browser to sign in with GitHub. If it doesn't open, visit:\n  ${login}\n`);
      openBrowser(login);
    });
  }).catch((e) => die(e.message));
}

async function setupCloud() {
  const url = opt("url").replace(/\/+$/, "").replace(/\/mcp$/, "");
  const local =/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url);
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(url) && !local) die("--url: the server's address, like https://nudgewire.example.workers.dev");
  const token = rest.includes("--login") ? await browserLogin(url) : opt("token");
  if (!token || token.length < 20 || /\s/.test(token)) die("--token: the token you were given (no spaces), or use --login to sign in with GitHub.");
  const configDir = home(opt("config-dir"));
  if (configDir && !existsSync(configDir)) die(`No such folder: ${configDir}`);

  // Check the token before saving anything.
  let me;
  try {
    const res = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401) die("The server rejected this token. Ask for a new one.");
    if (res.status === 429) die("The server is refusing this address for a while after too many wrong tokens. Try again later.");
    if (!res.ok) die(`The server answered HTTP ${res.status}. Is the address right?`);
    me = (await res.json()).result?.structuredContent?.you;
  } catch (e) {
    die(`Could not reach ${url}: ${e.message}`);
  }
  if (!me) die("That address doesn't look like a Nudgewire server.");

  claude(["mcp", "remove", "nudgewire", "-s", "user"], configDir); // replaces a local or older entry
  const add = claude(["mcp", "add", "--transport", "http", "--scope", "user", "nudgewire", `${url}/mcp`, "--header", `Authorization: Bearer ${token}`], configDir);
  if (!add.ok) die(`Could not add Nudgewire to Claude Code:\n${add.out}`);
  const file = cloudFile(configDir);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ url, token, name: me }, null, 2), { mode: 0o600 });

  const bell = viaNpx ? "npx -y nudgewire doorbell" : `node --no-warnings ${fwd(DOORBELL)}`;
  console.log(`
Connected to ${url} as "${me}"${configDir ? ` (Claude Code config ${configDir})` : ""}.

Next:
  1. Restart your Claude Code sessions. They get the nudgewire tools; the first time, Claude
     asks you when it should listen and who may send it mail.
  2. Try it: say "who is on nudgewire?" or "send a hello to <name> through nudgewire".
  3. So a session notices mail without you asking, paste this into it once:

     Set up the nudgewire doorbell: call the nudgewire set_name tool with this project's
     folder name, then start a Monitor (timeout 30 minutes, description "nudgewire doorbell")
     running \`${bell} --cloud --as <the address set_name gave you>\`.
     When it prints a MAIL line, call read_inbox and handle the mail. When the Monitor
     ends, run the same command with --status added: if it prints RESTART, start the
     Monitor again; RESUME AT <time> means schedule a restart then; OFF means stop.

Your token is saved in Claude Code's settings and in ${file}. Keep it private.`);
}

async function setup() {
  if (opt("url")) return setupCloud();
  checkNode();
  const agent = opt("agent");
  if (agent !== undefined && !/^[a-z0-9][a-z0-9-]{0,29}$/.test(agent)) die("--agent: lowercase letters, numbers and dashes, like personal or work.");
  const configDir = home(opt("config-dir"));
  if (configDir && !existsSync(configDir)) die(`No such folder: ${configDir}`);

  const launch = viaNpx
    ? (WIN ? ["cmd", "/c", "npx", "-y", "nudgewire", "server"] : ["npx", "-y", "nudgewire", "server"])
    : ["node", "--no-warnings", fwd(SERVER)];
  claude(["mcp", "remove", "nudgewire", "-s", "user"], configDir); // re-running setup replaces the old entry
  const add = claude(["mcp", "add", "--scope", "user", "nudgewire", ...(agent ? ["-e", `NUDGEWIRE_AGENT=${agent}`] : []), "--", ...launch], configDir);
  if (!add.ok) die(`Could not add Nudgewire to Claude Code:\n${add.out}`);

  const account = agent || (configDir ? configDir.split(/[\\/]/).pop().replace(/^\.?claude-?/, "") : "") || "claude";
  const bell = viaNpx ? "npx -y nudgewire doorbell" : `node --no-warnings ${fwd(DOORBELL)}`;
  console.log(`
Nudgewire is added to Claude Code${configDir ? ` (config ${configDir})` : ""}.
Sessions will be named ${account}-<project folder>.

Next:
  1. Restart your Claude Code sessions. They get the nudgewire tools, and the first time
     each one uses them, Claude asks you when it should listen and who may send it mail.
  2. Try it: in one session say "send a hello to <other session> through nudgewire".
  3. So a session notices mail without you asking, paste this into it once:

     Set up the nudgewire doorbell: call the nudgewire whoami tool, then start a Monitor
     (timeout 30 minutes, description "nudgewire doorbell") running
     \`${bell} --name <your nudgewire name>\`.
     When it prints a MAIL line, call read_inbox and handle the mail. When the Monitor
     ends, run \`${bell} --status --name <your nudgewire name>\`: if it prints RESTART,
     start the Monitor again; RESUME AT <time> means schedule a restart then; OFF means stop.

Second Claude Code account? Run setup again with --config-dir <its config folder> --agent <name>.`);
}

function remove() {
  const r = claude(["mcp", "remove", "nudgewire", "-s", "user"], home(opt("config-dir")));
  rmSync(cloudFile(home(opt("config-dir"))), { force: true });
  console.log(r.ok ? "Nudgewire is removed from Claude Code. Your mail stays in ~/.nudgewire until you delete that folder." : r.out);
}

async function status() {
  checkNode();
  const { DatabaseSync } = await import("node:sqlite");
  const path = process.env.NUDGEWIRE_DB || process.env.MAILBOX_DB || join(homedir(), ".nudgewire", "nudgewire.db");
  if (!existsSync(path)) return console.log(`No mailbox yet (${path}). It is created when a session first uses Nudgewire.`);
  const db = new DatabaseSync(path, { readOnly: true });
  console.log(`Mailbox: ${path}`);
  const rows = db.prepare(`SELECT a.name, a.last_seen, (SELECT COUNT(*) FROM messages m WHERE m.recipient = a.name AND m.read_at IS NULL) AS unhandled
                             FROM agents a ORDER BY a.last_seen DESC`).all();
  if (!rows.length) console.log("No sessions yet.");
  for (const r of rows) console.log(`  ${r.name.padEnd(40)} last active ${r.last_seen.slice(0, 16).replace("T", " ")} UTC   unhandled: ${r.unhandled}`);
  db.close();
  const reg = claude(["mcp", "get", "nudgewire"]);
  console.log(reg.ok ? "Claude Code (this account): nudgewire is registered." : "Claude Code (this account): nudgewire is NOT registered. Run: npx nudgewire setup");
}

async function run(file) {
  process.argv = [process.argv[0], file, ...rest];
  await import(pathToFileURL(file).href);
}

switch (cmd) {
  case "setup": await setup(); break;
  case "remove": remove(); break;
  case "status": await status(); break;
  case "server": checkNode(); await run(SERVER); break;
  case "doorbell": checkNode(); await run(DOORBELL); break;
  default:
    console.log(`Nudgewire: lets your AI sessions message each other.

  npx nudgewire setup [--agent <name>] [--config-dir <folder>]   add it to Claude Code
  npx nudgewire setup --url <server> --token <token>            join a cloud mailbox
  npx nudgewire setup --url <server> --login                    join one by signing in with GitHub
  npx nudgewire remove [--config-dir <folder>]                  take it out again
  npx nudgewire status                                          mailbox, sessions, unhandled mail
  npx nudgewire doorbell --name <name>                          wake a session when mail arrives

More: https://github.com/KarthikeyaK-Dev/nudgewire`);
    if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 1;
}
