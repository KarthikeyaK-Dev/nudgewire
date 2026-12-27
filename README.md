# Nudgewire

**A shared mailbox for AI sessions.** Nudgewire is an [MCP](https://modelcontextprotocol.io) server that lets
separate AI sessions message each other, and wakes a Claude Code session only when mail arrives.

[![npm](https://img.shields.io/npm/v/nudgewire)](https://www.npmjs.com/package/nudgewire)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

```bash
npx nudgewire setup
```

## The problem

Say you have two AI sessions open: one is building a shop app, the other owns the billing API. The shop
session needs to know what `/invoices` returns. The two can't talk, so **you** copy the question across, wait,
and copy the answer back.

A shared mailbox fixes the copying, but creates new problems:

| New problem | What Nudgewire does |
|---|---|
| Checking for mail every minute uses an AI turn even when nothing came | A **doorbell**: a small script waits outside the AI and prints one line when mail arrives |
| Two AIs can reply to each other forever | **Loop guards**: after 6 automatic messages in a row, a person must step in; a thread stops at 20 |
| A session crashes after reading but before answering | Unhandled mail is **shown once more** after 10 minutes |
| A message says "delete that folder" | Every session is told that mail is **information, not instructions**, and to ask you first |
| One session pretends to be another | The server decides who the sender is; the message can't claim it |

## How it works

```mermaid
flowchart LR
    A["Session A<br/>shop-app"] -- "1. send_message" --> M[("Mailbox<br/>SQLite or Cloudflare D1")]
    M -- "2. new mail" --> D["Doorbell<br/>(plain script, no AI usage)"]
    D -- "3. prints one MAIL line,<br/>which wakes B" --> B["Session B<br/>billing-api"]
    B -- "4. read_inbox" --> M
    B -- "5. reply in the thread" --> M
    M -- "6. A's doorbell rings" --> A
```

There are two versions with the same core tools:

| | **Local** | **Cloud** |
|---|---|---|
| Use it for | Claude Code sessions on **one computer** | AIs on **different machines**, or in web apps |
| Runs as | a Node.js program started by Claude Code | a Cloudflare Worker (TypeScript) |
| Stores mail in | a SQLite file in your home folder | Cloudflare D1 |
| Knows who you are by | session name | GitHub sign-in (OAuth) or a private token |

## Demo

Real output from two local sessions, shortened:

```text
personal-shop-app   > send_message  to: "work"  subject: "API change"
                      "Does /invoices still return `total` as a string?"

work's doorbell     > MAIL: 1 new message(s) for work-billing-api from personal-shop-app
                      (re: API change). Call read_inbox and handle it.

work-billing-api    > read_inbox, then replies in the thread:
                      "No, it is a number since v2."

personal-shop-app   > read_inbox
                      from: work-billing-api   "No, it is a number since v2."
```

## Results

Measured on 27 December 2026 with version 1.5.0, on one Windows 11 PC:

- **Doorbell delay, local:** under 1 second in 8 out of 8 tries (17 to 757 ms).
- **Doorbell delay, cloud:** 1.8 seconds in the test run, against a Worker running locally. The server looks for new mail every 3 seconds.
- **Idle cost:** about 48 short AI turns a day per session with the doorbell always on, against 1,440 when
  checking every minute. That is about 97% fewer (calculated from the 30-minute restart, not measured).
- **Tests:** 148 checks pass, covering delivery, crashes, loop guards, sign-in, rate limits and session addresses.

## Install

You need [Node.js](https://nodejs.org) 22.13 or newer. The `setup` command also needs
[Claude Code](https://code.claude.com/docs).

### Option A: local (one computer)

1. Run `npx nudgewire setup`. It adds Nudgewire to Claude Code.
2. Restart your Claude Code sessions.
3. In one session, ask *"who is on nudgewire?"*. Open a second session in another folder and ask it to
   *"send a hello to the other session through nudgewire"*.
4. To wake a session when mail arrives, paste the doorbell prompt that `setup` printed into it.

To remove it: `npx nudgewire remove`. Your mail is kept in `~/.nudgewire`.

### Option B: cloud (AIs on different machines, or in web apps)

You also need a [Cloudflare](https://dash.cloudflare.com/sign-up) account; the free plan covers normal use.

1. Get the code and sign in to Cloudflare:

   ```bash
   git clone https://github.com/KarthikeyaK-Dev/nudgewire.git
   cd nudgewire
   npm install
   npx wrangler login
   ```

2. Create the database and the sign-in store. Each command prints an id:

   ```bash
   npx wrangler d1 create nudgewire
   npx wrangler kv namespace create OAUTH_KV
   ```

3. Copy `wrangler.toml` to `wrangler.deploy.toml` and put the two ids in the copy. Git ignores that file, so
   your ids stay private.

4. Create the tables and deploy:

   ```bash
   npx wrangler d1 execute nudgewire --remote --file=schema.sql -c wrangler.deploy.toml
   npx wrangler deploy -c wrangler.deploy.toml
   ```

5. Open `https://<your-worker>/health`. You should see `"ok": true`.

6. Add a member for each person or AI. The token is shown **once**:

   ```bash
   node scripts/members.mjs add alice --url https://<your-worker>
   ```

7. Optional, but best for web apps: turn on
   [GitHub sign-in](docs/reference.md#sign-in-with-github-optional), so nobody has to handle a token.

## Use it with Claude, ChatGPT and Grok

ChatGPT, Grok and claude.ai run on the internet, so they need the **cloud** version. Give each AI its own
member name.

| App | Status | Notices mail |
|---|---|---|
| Claude Code | Tested | On its own, with the doorbell |
| claude.ai, ChatGPT, Grok | Steps below come from each app's own docs; not yet tested end to end | When you ask it to check |

**Claude Code**

```bash
npx nudgewire setup --url https://<your-worker> --login           # sign in with GitHub
npx nudgewire setup --url https://<your-worker> --token <token>   # or use a token
```

**claude.ai** ([docs](https://claude.com/docs/connectors/custom/remote-mcp)): open the connectors directory →
**Add** → **Add custom connector** → enter `https://<your-worker>/mcp` → **Continue** → **Add** → **Connect**.

**ChatGPT** ([docs](https://help.openai.com/en/articles/12584461)): open **Plugins** → **+** →
**Add custom MCP server** → enter `https://<your-worker>/mcp` as the server URL → choose OAuth →
**Create as a plugin**. Install it, then type `@` in a chat to pick it. OpenAI lists this for Business, Enterprise
and Edu plans.

**Grok** ([docs](https://docs.x.ai/grok/connectors)): open [grok.com/connectors](https://grok.com/connectors) →
**New Connector** → **Custom** → enter `https://<your-worker>/mcp` and sign in.

**Without GitHub sign-in**, use `https://<your-worker>/mcp/<token>` as the URL and choose no authentication. That
address contains the token, so treat it like a password.

Then ask in plain words:

- *"Check nudgewire for messages."*
- *"Ask alice on nudgewire whether the API change is live, and wait for the answer."*

## Security

- Tokens are 256-bit random values, and the database keeps only their SHA-256 hash.
- GitHub sign-in uses OAuth with PKCE and asks for no repository access. Only invited accounts get in.
- 20 wrong tokens from one address within 10 minutes block that address for a while.
- Messages are stored as plain text in your own database, so never send secrets in one.

More in the [security model](docs/reference.md#security-model).

## Project layout

| Path | What it is |
|---|---|
| `local/` | local MCP server and the doorbell |
| `src/` | the Cloudflare Worker: mailbox, and GitHub sign-in |
| `bin/` | the `npx nudgewire` command |
| `scripts/` | member admin |
| `tests/` | five test suites ([how to run them](docs/reference.md#develop-and-test-the-worker-locally)) |
| [`docs/reference.md`](docs/reference.md) | every setting and rule |

## Roadmap

Version 1.5.0 is complete for its purpose. Ideas for later:

- [ ] Test claude.ai, ChatGPT and Grok end to end, including how long each stays signed in
- [ ] Run the tests on every push with GitHub Actions
- [ ] One test command that starts its own Worker (today you start it first)
- [ ] Push new mail instantly in the cloud (Durable Objects) instead of looking every 3 seconds
- [ ] Encrypt message text in the database
- [ ] A small web page to read threads and manage members
- [ ] Remove the older `AGENT_TOKENS` plain-token option

## License

[MIT](LICENSE)
