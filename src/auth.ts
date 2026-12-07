/**
 * Sign-in with GitHub, for two kinds of clients:
 *
 * 1. MCP clients (Claude Code, claude.ai): standard MCP OAuth. The client registers itself,
 *    the user sees our consent page, signs in at GitHub, and we issue our own short-lived
 *    token for /mcp. Built on @cloudflare/workers-oauth-provider.
 * 2. The command line (`npx nudgewire setup --url ... --login`): the browser signs in at
 *    GitHub and the CLI receives a member token on 127.0.0.1, for Claude Code and the doorbell.
 *
 * Either way, only GitHub accounts on the guest list get in: a member row whose `github`
 * column holds the GitHub username (scripts/members.mjs add <name> --github <login>).
 * Revoking the member shuts out all of its sign-ins at once.
 */
import { AuthorizationError, OAuthProvider, type AuthRequest, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface AuthEnv {
  DB: D1Database;
  OAUTH_KV?: KVNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_OAUTH_BASE?: string; // tests only: a stand-in for https://github.com
  GITHUB_API_BASE?: string; // tests only: a stand-in for https://api.github.com
}

export type MemberProps = { member: string };

export const oauthConfigured = (env: AuthEnv) => !!(env.OAUTH_KV && env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const randomId = () => {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function pkceChallenge(verifier: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function page(title: string, body: string, status = 200, headers?: Headers): Response {
  const h = headers ?? new Headers();
  h.set("content-type", "text/html; charset=utf-8");
  h.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  h.set("x-frame-options", "DENY");
  h.set("cache-control", "no-store");
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 1.25rem;color:#1f2328}
h1{font-size:1.35rem}.box{border:1px solid #d0d7de;border-radius:10px;padding:1.25rem 1.5rem}
.warn{background:#fff8c5;border-radius:6px;padding:.6rem .8rem}button{font:inherit;padding:.5rem 1.1rem;border-radius:6px;border:1px solid #1f883d;background:#1f883d;color:#fff;cursor:pointer}
button.no{background:#fff;color:#1f2328;border-color:#d0d7de}small{color:#59636e}
ol.steps{list-style:none;padding:0;margin:0 0 1.2rem;display:flex;gap:.4rem;font-size:.85rem;color:#59636e}
ol.steps li{flex:1;border-top:3px solid #d0d7de;padding-top:.35rem}ol.steps li.on{border-color:#1f883d;color:#1f2328;font-weight:600}
details{margin-top:1rem;color:#59636e;font-size:.9rem}</style></head>
<body><div class="box">${body}</div></body></html>`,
    { status, headers: h },
  );
}

// ---------------------------------------------------------------- GitHub
function github(env: AuthEnv) {
  const oauth = (env.GITHUB_OAUTH_BASE || "https://github.com").replace(/\/+$/, "");
  const api = (env.GITHUB_API_BASE || "https://api.github.com").replace(/\/+$/, "");
  return {
    authorizeUrl(redirectUri: string, state: string, challenge: string) {
      const u = new URL(`${oauth}/login/oauth/authorize`);
      u.searchParams.set("client_id", env.GITHUB_CLIENT_ID!);
      u.searchParams.set("redirect_uri", redirectUri);
      u.searchParams.set("state", state);
      u.searchParams.set("scope", ""); // identity only: no access to repos or anything else
      u.searchParams.set("code_challenge", challenge);
      u.searchParams.set("code_challenge_method", "S256");
      u.searchParams.set("allow_signup", "false");
      return u.toString();
    },
    /** Trade the code for a GitHub token and return the account's username (lowercase). */
    async login(code: string, verifier: string, redirectUri: string): Promise<string> {
      const res = await fetch(`${oauth}/login/oauth/access_token`, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
        }),
      });
      const t = (await res.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
      if (!t.access_token) throw new Error(`GitHub sign-in failed: ${t.error_description ?? `HTTP ${res.status}`}`);
      const u = await fetch(`${api}/user`, {
        headers: { authorization: `Bearer ${t.access_token}`, accept: "application/vnd.github+json", "user-agent": "nudgewire" },
      });
      const user = (await u.json().catch(() => ({}))) as { login?: string };
      if (!user.login) throw new Error("GitHub did not say who you are");
      return user.login.toLowerCase();
    },
  };
}

/** The guest list: which active member, if any, this GitHub account is. */
async function memberForGithub(env: AuthEnv, login: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT name FROM members WHERE github = ? AND revoked_at IS NULL").bind(login).first<{ name: string }>();
  return r?.name ?? null;
}

const notInvited = (login: string) =>
  page(
    "Not on the guest list",
    `<h1>Not on the guest list</h1><p>GitHub confirmed you are <strong>${esc(login)}</strong>, but this mailbox doesn't
     have that account on its guest list, so nothing was connected.</p><p>Ask the mailbox owner to add you: <code>node scripts/members.mjs add &lt;name&gt; --github ${esc(login)}</code></p>`,
    403,
  );

// ---------------------------------------------------------------- MCP OAuth (/authorize, /callback)
/** Where the user is in the sign-in: 1 here, 2 at GitHub, 3 back in their app. */
const steps = (at: 1 | 2 | 3) =>
  `<ol class="steps">${["1. Allow the app", "2. Confirm on GitHub", "3. Back to your app"].map((t, i) => `<li${i + 1 === at ? ' class="on"' : ""}>${t}</li>`).join("")}</ol>`;

function consentPage(d: Awaited<ReturnType<OAuthHelpers["describeConsent"]>>, handle: string, headers: Headers) {
  return page(
    "Connect to Nudgewire",
    `${steps(1)}
<h1>Connect <strong>${esc(d.clientName)}</strong> to your Nudgewire mailbox?</h1>
<p>${d.redirectIsLoopback ? "A program on <strong>this computer</strong>" : `An app at <strong>${esc(d.redirectHost)}</strong>`} wants to read and send your
Nudgewire mail. Allow it only if <strong>you</strong> just started connecting it.</p>
<p>Next, GitHub asks you to confirm which account you are. Nudgewire learns only your GitHub username,
never your password, and checks it against the mailbox's guest list.</p>
<form method="post"><input type="hidden" name="handle" value="${esc(handle)}">
<p><button name="decision" value="approve">Allow, and continue to GitHub</button> <button class="no" name="decision" value="deny">Cancel</button></p></form>
<details><summary>Details</summary><p>${d.clientDomain ? `Published by <strong>${esc(d.clientDomain)}</strong>.` : "The app named itself when it connected, so the name above isn't verified: that's why you're asked to allow it."}
Access is sent to <strong>${esc(d.redirectHost)}</strong>${d.redirectIsLoopback ? " (your own computer)" : ""}.</p></details>`,
    200,
    headers,
  );
}

async function mcpAuthorize(req: Request, env: AuthEnv, origin: string): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER!;
  if (req.method === "GET") {
    const request = await oauth.parseAuthRequest(req);
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    return consentPage(details, consent.handle, consent.headers);
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const form = await req.formData();
  const handle = String(form.get("handle") ?? "");
  if (form.get("decision") !== "approve") {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await oauth.approveConsent(req, handle);
  const verifier = randomId() + randomId();
  const { state, headers } = await oauth.beginUpstream(approved.request, { data: { verifier }, headers: approved.headers });
  headers.set("location", github(env).authorizeUrl(`${origin}/callback`, state, await pkceChallenge(verifier)));
  return new Response(null, { status: 302, headers });
}

async function mcpCallback(req: Request, env: AuthEnv, origin: string): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER!;
  const { request: original, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
  const params = new URL(req.url).searchParams;
  if (params.get("error") || !params.get("code")) {
    const { authorizationErrorRedirect } = await import("@cloudflare/workers-oauth-provider");
    headers.set("location", authorizationErrorRedirect(original, "access_denied"));
    return new Response(null, { status: 302, headers });
  }
  const login = await github(env).login(params.get("code")!, data.verifier, `${origin}/callback`);
  const member = await memberForGithub(env, login);
  if (!member) return notInvited(login);
  const { redirectTo } = await oauth.completeAuthorization({
    request: original as AuthRequest,
    userId: member,
    metadata: { github: login },
    scope: original.scope,
    props: { member } satisfies MemberProps,
  });
  headers.set("location", redirectTo);
  return new Response(null, { status: 302, headers });
}

// ---------------------------------------------------------------- command-line sign-in (/cli/login, /callback/cli)
const CLI_COOKIE = "__Host-nudgewire-cli";
const CLI_TTL_MS = 10 * 60_000;

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

async function cliLogin(req: Request, env: AuthEnv, origin: string): Promise<Response> {
  const url = new URL(req.url);
  const port = Number(url.searchParams.get("port"));
  const cliState = url.searchParams.get("state") ?? "";
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[A-Za-z0-9_-]{16,128}$/.test(cliState)) {
    return page("Bad sign-in link", "<h1>Bad sign-in link</h1><p>Start again from the command line.</p>", 400);
  }
  if (req.method === "GET") {
    // A confirmation step, so a link alone can't start a sign-in.
    return page(
      "Sign in to Nudgewire",
      `${steps(1)}
<h1>Connect this computer to your Nudgewire mailbox?</h1>
<p>Allow this only if <strong>you</strong> just ran <code>nudgewire setup --login</code> here. The command will get a key
that lets Claude Code on this computer read and send your mail.</p>
<p>Next, GitHub asks you to confirm which account you are. Nudgewire learns only your GitHub username.</p>
<form method="post"><p><button>Allow, and continue to GitHub</button></p></form>`,
    );
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const id = randomId();
  const verifier = randomId() + randomId();
  await env.DB.prepare("DELETE FROM cli_logins WHERE created_at < ?").bind(new Date(Date.now() - CLI_TTL_MS).toISOString()).run();
  await env.DB.prepare("INSERT INTO cli_logins (id_hash, port, cli_state, verifier, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(id), port, cliState, verifier, new Date().toISOString())
    .run();
  const headers = new Headers({
    // Same callback URL as MCP sign-in (the one registered on the GitHub app); the cli. prefix routes it.
    location: github(env).authorizeUrl(`${origin}/callback`, `${CLI_PREFIX}${id}`, await pkceChallenge(verifier)),
    // Binds the GitHub round trip to this browser: a code replayed elsewhere has no cookie.
    "set-cookie": `${CLI_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600`,
    "cache-control": "no-store",
  });
  return new Response(null, { status: 302, headers });
}

/** Command-line sign-ins come back to /callback with state "cli.<id>" (older ones: /callback/cli). */
const CLI_PREFIX = "cli.";

async function cliCallback(req: Request, env: AuthEnv, redirectUri: string): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const state = params.get("state") ?? "";
  const id = state.startsWith(CLI_PREFIX) ? state.slice(CLI_PREFIX.length) : state;
  const clear = new Headers({ "set-cookie": `${CLI_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0` });
  if (!id || cookie(req, CLI_COOKIE) !== id) {
    return page("Sign-in expired", "<h1>This sign-in can't be finished here</h1><p>It expired or was opened in another browser. Start again from the command line.</p>", 400, clear);
  }
  const idHash = await sha256Hex(id);
  const row = await env.DB.prepare("SELECT port, cli_state, verifier, created_at FROM cli_logins WHERE id_hash = ?")
    .bind(idHash)
    .first<{ port: number; cli_state: string; verifier: string; created_at: string }>();
  await env.DB.prepare("DELETE FROM cli_logins WHERE id_hash = ?").bind(idHash).run(); // single use
  if (!row || Date.now() - Date.parse(row.created_at) > CLI_TTL_MS) {
    return page("Sign-in expired", "<h1>This sign-in expired</h1><p>Start again from the command line.</p>", 400, clear);
  }
  if (params.get("error") || !params.get("code")) {
    return page("Sign-in cancelled", "<h1>Sign-in cancelled</h1><p>Nothing was changed. You can close this tab.</p>", 400, clear);
  }
  const login = await github(env).login(params.get("code")!, row.verifier, redirectUri);
  const member = await memberForGithub(env, login);
  if (!member) return notInvited(login);

  // A key of its own for this sign-in; the member's other keys keep working.
  const token = randomId();
  await env.DB.prepare("INSERT INTO member_tokens (token_hash, name, label, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), member, `github:${login}`, new Date().toISOString())
    .run();
  const back = new URL(`http://127.0.0.1:${row.port}/done`);
  back.searchParams.set("state", row.cli_state);
  back.searchParams.set("member", member);
  back.searchParams.set("token", token);
  clear.set("location", back.toString());
  clear.set("cache-control", "no-store");
  return new Response(null, { status: 302, headers: clear });
}

// ---------------------------------------------------------------- the provider
export type Gate = (req: Request, env: AuthEnv, token: string) => Promise<string | null>;
export type McpHandler = (req: Request, env: AuthEnv, ctx: ExecutionContext, member: string) => Promise<Response>;

const providers = new Map<string, OAuthProvider<AuthEnv>>();

/**
 * One provider per public origin (the resource URL must be exact). /mcp accepts our own
 * OAuth tokens and, through resolveExternalToken, member tokens from scripts/members.mjs
 * and CLI sign-ins.
 */
export function provider(origin: string, mcp: McpHandler, memberToken: Gate): OAuthProvider<AuthEnv> {
  let p = providers.get(origin);
  if (p) return p;
  const resource = `${origin}/mcp`;
  p = new OAuthProvider<AuthEnv>({
    apiRoute: "/mcp",
    apiHandler: {
      fetch: (req: Request, env: AuthEnv, ctx: ExecutionContext & { props?: MemberProps }) => mcp(req, env, ctx, ctx.props!.member),
    } as ConstructorParameters<typeof OAuthProvider<AuthEnv>>[0]["apiHandler"],
    defaultHandler: {
      async fetch(req: Request, env: AuthEnv) {
        const path = new URL(req.url).pathname;
        try {
          if (path === "/authorize") return await mcpAuthorize(req, env, origin);
          if (path === "/callback" && new URL(req.url).searchParams.get("state")?.startsWith(CLI_PREFIX)) return await cliCallback(req, env, `${origin}/callback`);
          if (path === "/callback") return await mcpCallback(req, env, origin);
          if (path === "/cli/login") return await cliLogin(req, env, origin);
          if (path === "/callback/cli") return await cliCallback(req, env, `${origin}/callback/cli`);
        } catch (e) {
          if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
          if (e instanceof AuthorizationError) return page("Sign-in problem", `<h1>Sign-in problem</h1><p>${esc(e.description ?? "Please start again.")}</p>`, 400);
          if (e instanceof Error && e.message.startsWith("GitHub")) return page("Sign-in problem", `<h1>Sign-in problem</h1><p>${esc(e.message)}</p>`, 502);
          throw e;
        }
        return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "content-type": "application/json" } });
      },
    } as ExportedHandler<AuthEnv>,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: ["mail"],
    resourceMetadata: { resource, authorization_servers: [origin], resource_name: "Nudgewire mailbox" },
    accessTokenTTL: 3600, // key cards expire hourly and renew while signed in
    refreshTokenTTL: 30 * 86400,
    refreshTokenIdleTTL: 14 * 86400, // two weeks unused: sign in again
    resolveExternalToken: async ({ token, request, env }) => {
      const member = await memberToken(request, env, token);
      return member ? { props: { member } satisfies MemberProps, audience: resource } : null;
    },
  });
  providers.set(origin, p);
  return p;
}
