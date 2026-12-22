#!/usr/bin/env node
// Checks a mattermost-message-gateway configuration without starting the
// gateway and without printing any secret. No dependencies; Node.js 20+.
//
//   node check-setup.mjs [--repo <gateway checkout>] [--env-file <path>] [--offline]
//
// 1. Validates the configuration with the gateway's own loadConfig(), so the
//    rules are exactly the ones the gateway applies at startup.
// 2. Prints a summary. Secrets are shown only as "set" / "not set";
//    WEBHOOK_URL only by origin.
// 3. Unless --offline: checks the Mattermost token (GET /users/me), that the
//    account is in at least one team, that ALLOWED_USERS exist, that the
//    webhook host answers, and whether a gateway is already serving /healthz.
//
// Configuration source: --env-file if given; otherwise <repo>/.env if it
// exists; otherwise the current environment. Exit code 1 when the
// configuration is invalid or the token is rejected.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import * as util from "node:util";

const { values } = parseArgs({
  options: {
    repo: { type: "string", default: "." },
    "env-file": { type: "string" },
    offline: { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log("Usage: node check-setup.mjs [--repo <gateway checkout>] [--env-file <path>] [--offline]");
  process.exit(0);
}

const results = { ok: 0, warn: 0, fail: 0 };
const line = (kind, text) => {
  results[kind]++;
  const mark = { ok: "OK  ", warn: "WARN", fail: "FAIL" }[kind];
  console.log(`${mark} ${text}`);
};
const info = (text) => console.log(`     ${text}`);

// Minimal .env parser for Node versions without util.parseEnv.
function parseEnvFallback(text) {
  const env = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    env[m[1]] = v;
  }
  return env;
}

const repo = resolve(values.repo);
const configModule = join(repo, "src", "config.js");
if (!existsSync(configModule)) {
  line("fail", `No gateway checkout at ${repo} (src/config.js not found). Pass --repo <path>.`);
  process.exit(1);
}

let env;
let source;
const envFile = values["env-file"] ? resolve(values["env-file"]) : join(repo, ".env");
if (existsSync(envFile)) {
  const text = readFileSync(envFile, "utf8");
  env = typeof util.parseEnv === "function" ? util.parseEnv(text) : parseEnvFallback(text);
  source = envFile;
} else if (values["env-file"]) {
  line("fail", `Env file not found: ${envFile}`);
  process.exit(1);
} else {
  env = { ...process.env };
  source = "current environment (no .env found)";
}
console.log(`Configuration from: ${source}\n`);

const { loadConfig } = await import(pathToFileURL(configModule).href);

let config;
try {
  config = loadConfig(env);
  line("ok", "Configuration is valid");
} catch (err) {
  line("fail", "Configuration is invalid:");
  for (const e of err.errors || [err.message]) info(`- ${e}`);
  process.exit(1);
}

const set = (v) => (v ? "set" : "not set");
console.log("\nSummary (secrets hidden)");
info(`MATTERMOST_URL      ${config.mattermostUrl}`);
info(`MATTERMOST_TOKEN    ${set(config.mattermostToken)}`);
info(`WEBHOOK_URL         ${new URL(config.webhookUrl).origin} (path hidden)`);
info(`WEBHOOK_SECRET      ${set(config.webhookSecret)}`);
info(`WEBHOOK_HEADERS     ${Object.keys(config.webhookHeaders).join(", ") || "none"} (values hidden)`);
info(`TRIGGER             ${config.trigger}; events=${config.forwardEvents.join(",")}; follow_threads=${config.followThreads}`);
info(`Replies             from_response=${config.replyFromResponse}; in_thread=${config.replyInThread}; typing=${config.typingIndicator}`);
info(`ACK_REACTION        ${config.ackReaction ? `${config.ackReaction} (mode ${config.ackMode})` : "off"}`);
info(`HTTP API            ${config.httpPort === null ? "off" : `${config.httpHost}:${config.httpPort}, API_TOKEN ${set(config.apiToken)}`}`);
if (config.allowedUsers.length || config.allowedUserIds.length) {
  info(`Allowed users       ${[...config.allowedUsers.map((u) => "@" + u), ...config.allowedUserIds].join(", ")}`);
}
console.log("");

// Advice that does not need the network.
if (!config.webhookSecret && !Object.keys(config.webhookHeaders).length) {
  line("warn", "Neither WEBHOOK_SECRET nor WEBHOOK_HEADERS is set: anyone who learns WEBHOOK_URL can send fake events to the receiver.");
}
const webhook = new URL(config.webhookUrl);
const localHosts = ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"];
if (webhook.protocol === "http:" && !localHosts.includes(webhook.hostname) && !/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(webhook.hostname)) {
  line("warn", "WEBHOOK_URL uses plain http to a non-private host; message contents travel unencrypted.");
}
if (config.httpPort !== null && config.httpHost === "0.0.0.0") {
  line("warn", "The HTTP API binds 0.0.0.0. Use HTTP_HOST=127.0.0.1 if the receiver runs on the same host, or keep the port on a private network.");
}
if (config.httpPort !== null && config.apiToken && config.apiToken.length < 32) {
  line("warn", "API_TOKEN is short. Generate one with: openssl rand -hex 32");
}
if (config.apiToken && config.webhookSecret && config.apiToken === config.webhookSecret) {
  line("warn", "API_TOKEN and WEBHOOK_SECRET have the same value; use different secrets.");
}
if (config.ackReaction && config.ackMode === "accepted" && config.replyFromResponse) {
  info("Note: ACK_REACTION with ACK_MODE=accepted only reacts when the receiver answers 202.");
}
if (!config.ignoreBots) line("warn", "IGNORE_BOTS=false: two bots can answer each other forever unless the receiver stops it.");
if (!config.replyFromResponse && config.httpPort === null) {
  line("warn", "REPLY_FROM_RESPONSE=false and the HTTP API is off: nothing can ever be posted back.");
}

if (values.offline) {
  console.log(`\n${results.ok} ok, ${results.warn} warning(s), ${results.fail} failure(s) (network checks skipped)`);
  process.exit(results.fail ? 1 : 0);
}

console.log("");
const timeout = () => AbortSignal.timeout(8000);
const why = (err) => err.cause?.code || err.cause?.message || err.message;

async function mattermost(path, init = {}) {
  const res = await fetch(`${config.mattermostUrl}/api/v4${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${config.mattermostToken}`, "Content-Type": "application/json", ...init.headers },
    signal: timeout(),
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

let me = null;
try {
  const { status, body } = await mattermost("/users/me");
  if (status === 200) {
    me = body;
    line("ok", `Token works: logged in as @${me.username}${me.is_bot ? " (bot account)" : " (regular user; a bot account is safer)"}`);
  } else if (status === 401) {
    line("fail", "Mattermost rejected the token (401): wrong, revoked, or the account is deactivated.");
  } else {
    line("fail", `GET /users/me -> ${status}${body?.message ? ` ${body.message}` : ""}`);
  }
} catch (err) {
  line("fail", `Cannot reach ${config.mattermostUrl}: ${why(err)} (address, DNS, firewall or proxy)`);
}

if (me) {
  try {
    const { status, body } = await mattermost("/users/me/teams");
    if (status === 200 && Array.isArray(body) && body.length) {
      line("ok", `Account is in ${body.length} team(s): ${body.map((t) => t.name).join(", ")}`);
    } else if (status === 200) {
      line("warn", "Account is in no team, so nobody can mention it in a channel. Add it to a team, then /invite it to channels.");
    } else {
      line("warn", `Could not list teams: GET /users/me/teams -> ${status}`);
    }
  } catch (err) {
    line("warn", `Could not list teams: ${why(err)}`);
  }

  if (config.allowedUsers.length) {
    try {
      const { status, body } = await mattermost("/users/usernames", {
        method: "POST",
        body: JSON.stringify(config.allowedUsers),
      });
      const found = new Set((Array.isArray(body) ? body : []).map((u) => u.username.toLowerCase()));
      const missing = config.allowedUsers.filter((u) => !found.has(u));
      if (status === 200 && !missing.length) line("ok", "Every ALLOWED_USERS username exists");
      else if (status === 200) line("fail", `ALLOWED_USERS not found (the gateway will refuse to start): ${missing.map((u) => "@" + u).join(", ")}`);
    } catch (err) {
      line("warn", `Could not check ALLOWED_USERS: ${why(err)}`);
    }
  }
}

// Only checks that something answers at the webhook's address. HEAD sends no
// event; any HTTP status (even 404 or 405) proves the host is reachable.
try {
  const res = await fetch(config.webhookUrl, { method: "HEAD", signal: timeout() });
  line("ok", `Webhook host answers (HEAD -> ${res.status}; the receiver only needs to accept POST)`);
} catch (err) {
  line("warn", `Webhook host not reachable from here: ${why(err)}. Start the receiver, or check the URL. ` +
    "If the gateway runs in Docker, localhost there means the container itself.");
}

if (config.httpPort !== null && config.httpPort !== 0) {
  const host = ["0.0.0.0", "::"].includes(config.httpHost) ? "127.0.0.1" : config.httpHost;
  try {
    const res = await fetch(`http://${host}:${config.httpPort}/healthz`, { signal: timeout() });
    const body = await res.json().catch(() => ({}));
    if (res.status === 200) line("ok", `A gateway is already running here and connected (healthz on port ${config.httpPort})`);
    else line("warn", `A gateway is running on port ${config.httpPort} but its WebSocket is disconnected (${body.status || res.status})`);
    info("Remember: run only one instance per token, or every message is answered twice.");
  } catch {
    info(`No gateway answering on ${host}:${config.httpPort} yet (expected if it is not started).`);
  }
}

console.log(`\n${results.ok} ok, ${results.warn} warning(s), ${results.fail} failure(s)`);
process.exit(results.fail ? 1 : 0);
