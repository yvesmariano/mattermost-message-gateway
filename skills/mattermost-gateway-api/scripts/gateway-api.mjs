#!/usr/bin/env node
// Command-line client for the HTTP API of mattermost-message-gateway.
// No dependencies; Node.js 20+.
//
//   GATEWAY_URL=http://localhost:8080 API_TOKEN=... node gateway-api.mjs <command> [options]
//
// Commands:
//   health                                         WebSocket status (no token needed)
//   post --channel <id> [--root <id>] --message <text|->  [--props <json>] [--file-ids <a,b>]
//   edit <post_id> [--message <text|->] [--props <json>]
//   delete <post_id>
//   ephemeral --channel <id> --user <user_id> [--root <id>] --message <text|->
//   thread <post_id> [--text]                      JSON by default; --text prints "username: message" lines
//   download <file_id> [--out <path>] [--force]    Saves an attachment; never overwrites without --force
//   upload <path> --channel <id> [--name <filename>]   Returns the file id to pass to post --file-ids
//   react <post_id> <emoji>
//   unreact <post_id> <emoji>
//   typing --channel <id> [--parent <root_id>]
//   dm <user_id|@username>                         Opens (or gets) the direct channel with a user
//   user <user_id|@username>
//
// "--message -" reads the text from stdin, which avoids shell quoting for
// multi-line Markdown. Results go to stdout as JSON; errors go to stderr and
// the exit code is 1. The token is never printed.
import { parseArgs } from "node:util";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const USAGE = `Usage: node gateway-api.mjs <command> [options]

  health
  post --channel <id> [--root <id>] --message <text|-> [--props <json>] [--file-ids <a,b>]
  edit <post_id> [--message <text|->] [--props <json>]
  delete <post_id>
  ephemeral --channel <id> --user <user_id> [--root <id>] --message <text|->
  thread <post_id> [--text]
  download <file_id> [--out <path>] [--force]
  upload <path> --channel <id> [--name <filename>]
  react <post_id> <emoji>
  unreact <post_id> <emoji>
  typing --channel <id> [--parent <root_id>]
  dm <user_id|@username>
  user <user_id|@username>

Environment: GATEWAY_URL (default http://localhost:8080), API_TOKEN (required except for health)`;

const GATEWAY_URL = (process.env.GATEWAY_URL || "http://localhost:8080").trim().replace(/\/+$/, "");
const API_TOKEN = (process.env.API_TOKEN || "").trim();

class CliError extends Error {}

function fail(message) {
  throw new CliError(message);
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function messageArg(values) {
  if (values.message === undefined) return undefined;
  return values.message === "-" ? (await readStdin()).replace(/\n$/, "") : values.message;
}

function jsonArg(name, value) {
  if (value === undefined) return undefined;
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    fail(`--${name} must be a JSON object`);
  }
}

const emoji = (name) => name.trim().replace(/^:(.*):$/, "$1");

// body is sent as JSON; upload sends a file stream with its length instead.
async function call(method, path, { body, upload, auth = true, raw = false } = {}) {
  if (auth && !API_TOKEN) fail("API_TOKEN is not set");
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${API_TOKEN}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (upload) {
    headers["Content-Type"] = "application/octet-stream";
    headers["Content-Length"] = String(upload.size);
  }

  let res;
  try {
    res = await fetch(GATEWAY_URL + path, {
      method,
      headers,
      body: upload ? upload.stream : body === undefined ? undefined : JSON.stringify(body),
      duplex: upload ? "half" : undefined,
      // Large uploads can take a while; everything else should be quick.
      signal: upload ? undefined : AbortSignal.timeout(60_000),
    });
  } catch (err) {
    fail(`Cannot reach the gateway at ${GATEWAY_URL}: ${err.cause?.code || err.message}. ` +
      "Is it running with HTTP_PORT set, and is GATEWAY_URL right?");
  }
  if (raw && res.ok) return res;

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok && !(path === "/healthz" && res.status === 503)) {
    const detail = data && typeof data === "object" && data.error ? data.error : text || res.statusText;
    fail(`${method} ${path} -> ${res.status} ${detail}`);
  }
  return { status: res.status, data };
}

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

// Content-Disposition: attachment; filename="a.png"; filename*=UTF-8''a.png
function fileNameFrom(disposition) {
  if (!disposition) return null;
  const star = disposition.match(/filename\*=(?:UTF-8'')?([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {
      // fall through to the plain form
    }
  }
  const plain = disposition.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1].trim() : null;
}

// "@maria" is a username; anything else is a user id.
async function userIdOf(target) {
  if (!target.startsWith("@")) return target;
  const { data } = await call("GET", `/v1/users/username/${encodeURIComponent(target.slice(1))}`);
  return data.id;
}

const commands = {
  async health() {
    const { status, data } = await call("GET", "/healthz", { auth: false });
    print({ http_status: status, ...data });
    if (status !== 200) process.exitCode = 1;
  },

  async post(_args, values) {
    if (!values.channel) fail("post needs --channel <channel_id>");
    const message = await messageArg(values);
    if (message === undefined || message.trim() === "") fail("post needs a non-empty --message (or --message - for stdin)");
    const body = { channel_id: values.channel, message };
    if (values.root !== undefined) body.root_id = values.root;
    const props = jsonArg("props", values.props);
    if (props) body.props = props;
    if (values["file-ids"]) body.file_ids = values["file-ids"].split(",").map((s) => s.trim()).filter(Boolean);
    const { data } = await call("POST", "/v1/posts", { body });
    print(data);
  },

  async edit([postId], values) {
    if (!postId) fail("edit needs a post id");
    const body = {};
    const message = await messageArg(values);
    if (message !== undefined) body.message = message;
    const props = jsonArg("props", values.props);
    if (props) body.props = props;
    if (!Object.keys(body).length) fail("edit needs --message and/or --props");
    const { data } = await call("PATCH", `/v1/posts/${encodeURIComponent(postId)}`, { body });
    print(data);
  },

  async delete([postId]) {
    if (!postId) fail("delete needs a post id");
    await call("DELETE", `/v1/posts/${encodeURIComponent(postId)}`);
    print({ deleted: postId });
  },

  async ephemeral(_args, values) {
    if (!values.channel) fail("ephemeral needs --channel <channel_id>");
    if (!values.user) fail("ephemeral needs --user <user_id> (the only person who will see it)");
    const message = await messageArg(values);
    if (message === undefined || message.trim() === "") fail("ephemeral needs a non-empty --message (or --message - for stdin)");
    const body = { user_id: values.user, channel_id: values.channel, message };
    if (values.root !== undefined) body.root_id = values.root;
    const { data } = await call("POST", "/v1/posts/ephemeral", { body });
    print(data);
  },

  async thread([postId], values) {
    if (!postId) fail("thread needs a post id");
    const { data } = await call("GET", `/v1/posts/${encodeURIComponent(postId)}/thread`);
    if (!values.text) return print(data);
    for (const p of data.thread) {
      const who = p.is_self ? `${p.username} (self)` : p.username;
      const files = p.files?.length ? ` [files: ${p.files.map((f) => `${f.name} (${f.id}, ${f.size} B)`).join(", ")}]` : "";
      const type = p.type ? ` [${p.type}]` : "";
      process.stdout.write(`${new Date(p.create_at).toISOString()} ${who}${type}: ${p.message}${files}\n`);
    }
  },

  async download([fileId], values) {
    if (!fileId) fail("download needs a file id");
    const res = await call("GET", `/v1/files/${encodeURIComponent(fileId)}`, { raw: true });
    // basename() keeps a hostile file name from writing outside the target directory.
    const name = basename(fileNameFrom(res.headers.get("content-disposition")) || fileId);
    const out = resolve(values.out || name);
    if (existsSync(out) && !values.force) {
      await res.body?.cancel();
      fail(`${out} already exists; pass --force to overwrite or --out to choose another path`);
    }
    await pipeline(Readable.fromWeb(res.body), createWriteStream(out));
    const expected = Number(res.headers.get("content-length"));
    const { size } = await stat(out);
    print({
      path: out,
      bytes: size,
      content_type: res.headers.get("content-type"),
      complete: Number.isFinite(expected) && expected > 0 ? size === expected : null,
    });
  },

  async upload([path], values) {
    if (!path) fail("upload needs a file path");
    if (!values.channel) fail("upload needs --channel <channel_id> (the channel the file will be posted in)");
    let info;
    try {
      info = await stat(path);
    } catch {
      fail(`Cannot read ${path}`);
    }
    if (!info.isFile()) fail(`${path} is not a file`);
    const query = new URLSearchParams({ channel_id: values.channel, filename: values.name || basename(path) });
    const { data } = await call("POST", `/v1/files?${query}`, {
      upload: { stream: createReadStream(path), size: info.size },
    });
    print(data);
  },

  async react([postId, name]) {
    if (!postId || !name) fail("react needs <post_id> <emoji>");
    const { data } = await call("POST", `/v1/posts/${encodeURIComponent(postId)}/reactions`, {
      body: { emoji_name: emoji(name) },
    });
    print(data);
  },

  async unreact([postId, name]) {
    if (!postId || !name) fail("unreact needs <post_id> <emoji>");
    await call("DELETE", `/v1/posts/${encodeURIComponent(postId)}/reactions/${encodeURIComponent(emoji(name))}`);
    print({ removed: emoji(name), post_id: postId });
  },

  async typing(_args, values) {
    if (!values.channel) fail("typing needs --channel <channel_id>");
    const body = { channel_id: values.channel };
    if (values.parent) body.parent_id = values.parent;
    await call("POST", "/v1/typing", { body });
    print({ typing: true, ...body });
  },

  async dm([target]) {
    if (!target) fail("dm needs a user id or @username");
    const { data } = await call("POST", "/v1/channels/direct", { body: { user_id: await userIdOf(target) } });
    print(data);
  },

  async user([target]) {
    if (!target) fail("user needs a user id or @username");
    const path = target.startsWith("@")
      ? `/v1/users/username/${encodeURIComponent(target.slice(1))}`
      : `/v1/users/${encodeURIComponent(target)}`;
    const { data } = await call("GET", path);
    print(data);
  },
};

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        channel: { type: "string" },
        root: { type: "string" },
        parent: { type: "string" },
        user: { type: "string" },
        name: { type: "string" },
        message: { type: "string" },
        props: { type: "string" },
        "file-ids": { type: "string" },
        out: { type: "string" },
        force: { type: "boolean" },
        text: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    fail(`${err.message}\n\n${USAGE}`);
  }
  const [command, ...args] = parsed.positionals;
  if (parsed.values.help || !command) {
    process.stdout.write(USAGE + "\n");
    return;
  }
  const run = commands[command];
  if (!run) fail(`Unknown command: ${command}\n\n${USAGE}`);
  await run(args, parsed.values);
}

main().catch((err) => {
  process.stderr.write((err instanceof CliError ? err.message : err.stack || String(err)) + "\n");
  process.exit(1);
});
