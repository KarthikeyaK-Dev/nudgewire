#!/usr/bin/env node
/**
 * Nudgewire command line.
 *
 *   npx nudgewire setup                      add Nudgewire to Claude Code (user scope)
 *   npx nudgewire setup --agent work         ...naming this account's sessions work-<folder>
 *   npx nudgewire setup --config-dir ~/.claude-work   ...for a second Claude Code account
 *   npx nudgewire remove [--config-dir ...]  take it out of Claude Code again
 *   npx nudgewire status                     mailbox file, sessions, unhandled mail
 *   npx nudgewire doorbell --name <name>     the doorbell (see README)
 *   npx nudgewire server                     the MCP server itself (Claude Code runs this)
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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

function setup() {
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
  case "setup": setup(); break;
  case "remove": remove(); break;
  case "status": await status(); break;
  case "server": checkNode(); await run(SERVER); break;
  case "doorbell": checkNode(); await run(DOORBELL); break;
  default:
    console.log(`Nudgewire: lets your AI sessions message each other.

  npx nudgewire setup [--agent <name>] [--config-dir <folder>]   add it to Claude Code
  npx nudgewire remove [--config-dir <folder>]                  take it out again
  npx nudgewire status                                          mailbox, sessions, unhandled mail
  npx nudgewire doorbell --name <name>                          wake a session when mail arrives

More: https://github.com/KarthikeyaK-Dev/nudgewire`);
    if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 1;
}
