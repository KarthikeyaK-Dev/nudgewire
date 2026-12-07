// GitHub sign-in tests, against a local worker and a fake GitHub on 127.0.0.1:8798.
//   .dev.vars needs: GITHUB_CLIENT_ID=test-client GITHUB_CLIENT_SECRET=test-secret
//                    GITHUB_OAUTH_BASE=http://127.0.0.1:8798 GITHUB_API_BASE=http://127.0.0.1:8798
//   npm run db:init:local && npm run dev -- --port 8799, then: node --no-warnings tests/oauth.test.mjs
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = process.env.NUDGEWIRE_TEST_URL || "http://127.0.0.1:8799";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const check = (c, l, x = "") => { console.log((c ? "PASS " : "FAIL ") + l + (c ? "" : "  -> " + JSON.stringify(x).slice(0, 300))); if (!c) process.exitCode = 1; };
setTimeout(() => { console.log("TIMEOUT"); process.exit(1); }, 240000).unref();
// wrangler dev reloads for a moment when the admin script writes the local database:
// retry a connection reset instead of failing the test.
const realFetch = globalThis.fetch;
globalThis.fetch = async (...a) => {
  for (let i = 0; ; i++) {
    try { return await realFetch(...a); } catch (e) {
      if (i >= 5 || !["ECONNRESET", "ECONNREFUSED", "UND_ERR_SOCKET"].includes(e.cause?.code)) throw e;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
};

let health;
try { health = await (await fetch(BASE + "/health")).json(); } catch { console.log(`SKIP oauth tests (no worker at ${BASE})`); process.exit(0); }
if (!health.github_sign_in) { console.log("SKIP oauth tests (GitHub sign-in not configured in .dev.vars)"); process.exit(0); }

// ---- fake GitHub
const b64url = (b) => Buffer.from(b).toString("base64url");
const s256 = (v) => b64url(createHash("sha256").update(v).digest());
let nextLogin = "Alice-GH";
const codes = new Map(); // code -> { challenge, login, redirect }
const ghTokens = new Map(); // token -> login
const gh = createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1:8798");
  if (u.pathname === "/login/oauth/authorize") {
    if (u.searchParams.get("client_id") !== "test-client") return res.writeHead(400).end("bad client");
    // Like the real app registration: only the one callback URL is allowed.
    if (u.searchParams.get("redirect_uri") !== "http://127.0.0.1:8799/callback") return res.writeHead(400).end("The redirect_uri is not associated with this application.");
    const code = b64url(randomBytes(16));
    codes.set(code, { challenge: u.searchParams.get("code_challenge"), login: nextLogin, redirect: u.searchParams.get("redirect_uri") });
    const back = new URL(u.searchParams.get("redirect_uri"));
    back.searchParams.set("code", code);
    back.searchParams.set("state", u.searchParams.get("state"));
    return res.writeHead(302, { location: back.toString() }).end();
  }
  if (u.pathname === "/login/oauth/access_token" && req.method === "POST") {
    let body = ""; for await (const c of req) body += c;
    const p = JSON.parse(body);
    const c = codes.get(p.code); codes.delete(p.code);
    const ok = c && p.client_secret === "test-secret" && s256(p.code_verifier) === c.challenge && p.redirect_uri === c.redirect;
    res.writeHead(200, { "content-type": "application/json" });
    if (!ok) return res.end(JSON.stringify({ error: "bad_verification_code", error_description: "bad code" }));
    const t = b64url(randomBytes(16)); ghTokens.set(t, c.login);
    return res.end(JSON.stringify({ access_token: t, token_type: "bearer" }));
  }
  if (u.pathname === "/user") {
    const login = ghTokens.get((req.headers.authorization || "").replace(/^Bearer /, ""));
    res.writeHead(login ? 200 : 401, { "content-type": "application/json" });
    return res.end(JSON.stringify(login ? { login, id: 1 } : { message: "Bad credentials" }));
  }
  res.writeHead(404).end();
});
await new Promise((r) => gh.listen(8798, "127.0.0.1", r));

// ---- helpers
const suffix = Date.now().toString(36);
const members = (...a) => {
  try { return execFileSync(process.execPath, ["scripts/members.mjs", ...a, "--local"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) { return "ERR " + e.stderr; }
};
class Jar {
  c = new Map();
  take(res) { for (const s of res.headers.getSetCookie()) { const [kv] = s.split(";"); const i = kv.indexOf("="); this.c.set(kv.slice(0, i), kv.slice(i + 1)); } return res; }
  get header() { return [...this.c].filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join("; "); }
}
const go = (url, jar, init = {}) => fetch(url, { redirect: "manual", ...init, headers: { ...(init.headers || {}), cookie: jar.header } }).then((r) => jar.take(r));
const ip = `203.0.113.${Math.floor(Math.random() * 200) + 20}`;
async function mcp(token, name, args = {}) {
  const r = await fetch(BASE + "/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "cf-connecting-ip": ip },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  if (r.status !== 200) return { HTTP: r.status, www: r.headers.get("www-authenticate") };
  const b = await r.json();
  return b.result?.isError ? { ERROR: b.result.content[0].text } : b.result.structuredContent;
}

const A = `oa-alice-${suffix}`, B = `oa-bob-${suffix}`, C = `oa-carol-${suffix}`;
const aliceGh = `alice-gh-${suffix}`, carolGh = `carol-gh-${suffix}`;
check(members("add", A, "--github", aliceGh).includes("signs in with the GitHub account"), "members add --github: no token printed, sign-in instructions instead");
const tb = members("add", B).match(/only its hash is stored\):\s+(\S+)/)?.[1];
check(members("add", C, "--github", aliceGh).includes("already belongs"), "members: one GitHub account can't belong to two members");
members("add", C, "--github", carolGh);
check(members("list").includes(`github: ${aliceGh}`), "members list shows the GitHub account");

// ---- discovery
const noAuth = await fetch(BASE + "/mcp", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: "{}" });
check(noAuth.status === 401 && /resource_metadata=/.test(noAuth.headers.get("www-authenticate") || ""), "no token: 401 pointing at the sign-in metadata", noAuth.headers.get("www-authenticate"));
const prm = await (await fetch(BASE + "/.well-known/oauth-protected-resource/mcp")).json();
check(prm.resource === `${BASE}/mcp` && prm.authorization_servers?.[0] === BASE, "protected-resource metadata", prm);
const asm = await (await fetch(BASE + "/.well-known/oauth-authorization-server")).json();
check(asm.authorization_endpoint === `${BASE}/authorize` && asm.registration_endpoint && asm.code_challenge_methods_supported?.includes("S256"), "authorization-server metadata", asm);

// ---- MCP client sign-in (what Claude Code / claude.ai do)
const REDIRECT = "http://127.0.0.1:9911/cb";
const reg = await (await fetch(asm.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "Test <b>Client</b>", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) })).json();
check(!!reg.client_id, "dynamic client registration", reg);

async function signIn(login, decision = "approve") {
  nextLogin = login;
  const jar = new Jar();
  const verifier = b64url(randomBytes(32));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: s256(verifier), code_challenge_method: "S256", state: "st-123", scope: "mail", resource: `${BASE}/mcp` });
  const consent = await go(`${BASE}/authorize?${q}`, jar);
  const html = await consent.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  const out = { consentStatus: consent.status, html, verifier };
  if (!handle) return out;
  const post = await go(`${BASE}/authorize`, jar, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle, decision }) });
  out.afterConsent = post.headers.get("location");
  if (decision !== "approve") return out;
  const ghRes = await go(out.afterConsent, jar); // fake GitHub "signs in" and sends us back
  const cb = await go(ghRes.headers.get("location"), jar);
  out.callbackStatus = cb.status;
  out.callbackHtml = cb.status === 302 ? "" : await cb.text();
  out.final = cb.headers.get("location");
  return out;
}

const s1 = await signIn(aliceGh.toUpperCase()); // GitHub logins are case-insensitive
check(s1.consentStatus === 200 && s1.html.includes("Test &#60;b&#62;Client&#60;/b&#62;") && s1.html.includes("this computer"), "consent page: escaped client name, local-app warning");
check(s1.afterConsent?.startsWith("http://127.0.0.1:8798/login/oauth/authorize") && s1.afterConsent.includes("code_challenge"), "approve: off to GitHub with PKCE", s1.afterConsent);
const back = s1.final ? new URL(s1.final) : null;
check(back?.origin + back?.pathname === REDIRECT && back.searchParams.get("state") === "st-123" && back.searchParams.get("code"), "GitHub sign-in on the guest list: code sent back to the app", s1.final);
const tok = await (await fetch(asm.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: s1.verifier, resource: `${BASE}/mcp` }) })).json();
check(tok.access_token && tok.refresh_token && tok.expires_in <= 3600, "token exchange: access token (1 hour) and refresh token", { ...tok, access_token: !!tok.access_token, refresh_token: !!tok.refresh_token });
check((await mcp(tok.access_token, "whoami")).you === A, "signed-in client is the member linked to that GitHub account");
check((await mcp(tok.access_token, "send_message", { to: B, body: "hi from oauth", auto: false })).sent, "signed-in client can send mail");
const ref = await (await fetch(asm.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: reg.client_id }) })).json();
check(ref.access_token && (await mcp(ref.access_token, "whoami")).you === A, "refresh gives a new working access token");

const s2 = await signIn("mallory-gh");
check(s2.callbackStatus === 403 && s2.callbackHtml.includes("Not on the guest list") && s2.callbackHtml.includes("mallory-gh"), "GitHub account not on the guest list: refused", s2.callbackStatus);
const s3 = await signIn(aliceGh, "deny");
check(new URL(s3.afterConsent).searchParams.get("error") === "access_denied", "cancel on the consent page: access_denied to the app", s3.afterConsent);
const replay = await fetch(`${BASE}/authorize`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle: "forged", decision: "approve" }) });
check(replay.status === 400, "forged consent post (no cookie, bad handle): refused", replay.status);

// ---- existing member tokens still work on /mcp
check((await mcp(tb, "whoami")).you === B, "member token still works alongside sign-in");
check((await mcp("not-a-real-token-xxxxxxxxxxxxxxxx", "whoami")).HTTP === 401, "wrong token: 401");

// ---- command-line sign-in (npx nudgewire setup --url ... --login)
const cfgDir = join(tmpdir(), `nudgewire-oauth-cfg-${suffix}`);
mkdirSync(cfgDir, { recursive: true });
nextLogin = carolGh;
const cli = spawn(process.execPath, ["--no-warnings", join(ROOT, "bin/nudgewire.mjs"), "setup", "--url", BASE, "--login", "--config-dir", cfgDir], { env: { ...process.env, NUDGEWIRE_NO_BROWSER: "1" }, stdio: ["ignore", "pipe", "pipe"] });
let out = ""; cli.stdout.on("data", (d) => (out += d)); cli.stderr.on("data", (d) => (out += d));
for (let i = 0; i < 100 && !/cli\/login\?\S+/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
const loginUrl = out.match(/(http\S+\/cli\/login\?\S+)/)?.[1];
check(!!loginUrl, "setup --login prints the sign-in link", out);
const jar = new Jar();
const confirm = await go(loginUrl, jar);
check(confirm.status === 200 && (await confirm.text()).includes("setup --login"), "CLI sign-in asks for confirmation first");
const toGh = await go(loginUrl, jar, { method: "POST" });
const fromGh = await go(toGh.headers.get("location"), jar);
const stolen = await fetch(fromGh.headers.get("location"), { redirect: "manual" }); // same code, other browser (no cookie)
check(stolen.status === 400, "CLI callback in another browser (no cookie): refused", stolen.status);
const cliCb = await go(fromGh.headers.get("location"), jar);
check(cliCb.status === 302 && cliCb.headers.get("location").startsWith("http://127.0.0.1:"), "CLI callback hands the key to the local command", cliCb.status);
const done = await fetch(cliCb.headers.get("location"));
check(done.ok && (await done.text()).includes(`Signed in as ${C}`), "browser shows 'Signed in'");
await new Promise((r) => cli.on("exit", r));
check(out.includes(`as "${C}"`), "setup --login finished, connected as the linked member", out.slice(-300));
const cloudFile = join(homedir(), ".nudgewire", `cloud-${cfgDir.split(/[\\/]/).pop()}.json`);
const saved = JSON.parse(readFileSync(cloudFile, "utf8"));
const peek = await fetch(`${BASE}/doorbell?peek=1`, { headers: { authorization: `Bearer ${saved.token}` } });
check(peek.ok && (await peek.json()).you === C, "the CLI key works for the doorbell");
members("rotate", C);
check((await mcp(saved.token, "whoami")).HTTP === 401, "rotate cancels command-line sign-in keys");

// ---- revoke shuts out GitHub sign-ins at once
members("revoke", A);
check((await mcp(ref.access_token, "whoami")).HTTP === 401, "revoke: a signed-in client is shut out immediately");

execFileSync(process.execPath, [join(ROOT, "bin/nudgewire.mjs"), "remove", "--config-dir", cfgDir], { stdio: "ignore" });
rmSync(cfgDir, { recursive: true, force: true });
gh.close();
