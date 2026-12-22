// End-to-end helpers: a fake Mattermost server (REST + WebSocket) and
// utilities to run the real gateway and example receivers as processes.
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "e2e-mattermost-token";

export const USERS = {
  // Like the real API, the user object carries more than the gateway passes on.
  maria: { id: "mariaid000000000000000000a", username: "maria", first_name: "Maria", email: "maria@example.com" },
  joao: { id: "joaoid0000000000000000000b", username: "joao" },
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Polls until fn() returns something truthy, then returns it.
export async function waitFor(fn, { timeout = 5000, interval = 25, message = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeout} ms waiting for ${message}`);
    await sleep(interval);
  }
}

export async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

// Runs a Node script from the repository with only the given environment
// (plus PATH), so nothing leaks in from the developer's shell or .env.
export function startProcess(script, env, readyLine) {
  const child = spawn(process.execPath, [script], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));

  return {
    get output() {
      return output;
    },
    exited,
    ready: () =>
      waitFor(() => output.includes(readyLine), {
        message: `${script} to print "${readyLine}"\n--- output ---\n${output}`,
      }),
    stop() {
      if (child.exitCode === null) child.kill();
      return exited;
    },
  };
}

export async function startGateway(mm, env) {
  const gw = startProcess("src/index.js", {
    MATTERMOST_URL: mm.url,
    MATTERMOST_TOKEN: mm.token,
    LOG_LEVEL: "debug",
    ...env,
  }, "WebSocket connected");
  await gw.ready();
  return gw;
}

// A small Mattermost look-alike. It records what the gateway does and lets a
// test push WebSocket events as if users were writing messages.
export async function startFakeMattermost({ users = Object.values(USERS) } = {}) {
  const me = { id: "botid00000000000000000000c", username: "assistant" };
  const state = {
    posts: [],
    patches: [],
    deleted: [],
    ephemeral: [],
    reactionsAdded: [],
    reactionsRemoved: [],
    typing: [],
    files: new Map(),
    uploads: [],
  };
  const threads = new Map(); // root id -> posts
  const sockets = new Set();
  let nextId = 1;

  function addToThread(post) {
    const root = post.root_id || post.id;
    if (!threads.has(root)) threads.set(root, []);
    threads.get(root).push(post);
  }

  function broadcast(post, { channelType = "O", senderName }) {
    const data = {
      post: JSON.stringify(post),
      channel_type: channelType,
      channel_name: channelType === "D" ? `${me.id}__${post.user_id}` : "town-square",
      channel_display_name: channelType === "D" ? "" : "Town Square",
      team_id: channelType === "D" ? "" : "team00000000000000000000001",
      sender_name: senderName,
    };
    const mentioned = (post.message || "").includes(`@${me.username}`);
    if (mentioned) data.mentions = JSON.stringify([me.id]);
    const event = JSON.stringify({ event: "posted", data, broadcast: { channel_id: post.channel_id }, seq: 0 });
    for (const ws of sockets) ws.send(event);
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try {
      for await (const c of req) chunks.push(c);
    } catch {
      return; // the gateway aborted the request (e.g. an upload over its limit)
    }
    const raw = Buffer.concat(chunks);
    // File uploads carry raw bytes; everything else is JSON.
    const isJson = (req.headers["content-type"] || "").startsWith("application/json");
    const body = isJson && raw.length ? JSON.parse(raw) : null;
    const send = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data ?? {}));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { message: "Invalid token" });

    const { method } = req;
    const [url, query = ""] = req.url.split("?");
    let m;
    if (method === "GET" && url === "/api/v4/users/me") return send(200, me);
    if (method === "GET" && url === "/api/v4/users/me/teams") {
      return send(200, [{ id: "team00000000000000000000001", name: "engineering" }]);
    }
    if (method === "POST" && url === "/api/v4/users/usernames") {
      return send(200, users.filter((u) => body.includes(u.username)));
    }
    if (method === "GET" && (m = url.match(/^\/api\/v4\/users\/username\/([^/]+)$/))) {
      const user = [me, ...users].find((u) => u.username === decodeURIComponent(m[1]));
      return user ? send(200, user) : send(404, { message: "not found" });
    }
    if (method === "GET" && (m = url.match(/^\/api\/v4\/users\/([^/]+)$/))) {
      const user = [me, ...users].find((u) => u.id === m[1]);
      return user ? send(200, user) : send(404, { message: "not found" });
    }
    if (method === "POST" && url === "/api/v4/posts") {
      const post = { id: `botpost${nextId++}`, user_id: me.id, type: "", props: {}, create_at: Date.now(), ...body };
      state.posts.push({ ...post, at: Date.now() });
      addToThread(post);
      // Like the real server, the account's own post comes back on the WebSocket.
      broadcast({ ...post, props: { ...post.props, from_bot: "true" } }, { senderName: `@${me.username}` });
      return send(201, post);
    }
    if (method === "POST" && url === "/api/v4/posts/ephemeral") {
      const post = { id: `ephemeral${nextId++}`, user_id: me.id, type: "", create_at: Date.now(), ...body.post };
      state.ephemeral.push({ user_id: body.user_id, post, at: Date.now() });
      return send(201, post);
    }
    if (method === "DELETE" && (m = url.match(/^\/api\/v4\/posts\/([^/]+)$/))) {
      const post = state.posts.find((p) => p.id === m[1]);
      if (!post) return send(404, { message: "not found" });
      state.deleted.push({ id: m[1], at: Date.now() });
      return send(200, { status: "OK" });
    }
    if (method === "POST" && url === "/api/v4/files") {
      const params = new URLSearchParams(query);
      const name = params.get("filename");
      const file = {
        id: `upload${String(nextId++).padStart(20, "0")}`,
        user_id: me.id,
        post_id: "",
        name,
        extension: name.split(".").pop(),
        mime_type: "application/octet-stream",
        size: raw.length,
      };
      state.uploads.push({
        ...file,
        channel_id: params.get("channel_id"),
        content_type: req.headers["content-type"],
        content_length: req.headers["content-length"],
        data: raw,
      });
      state.files.set(file.id, { name, mimeType: file.mime_type, data: raw });
      return send(201, { file_infos: [file], client_ids: [] });
    }
    if (method === "POST" && url === "/api/v4/channels/direct") {
      const ids = [...body].sort();
      return send(201, { id: `dm${ids.join("").slice(0, 24)}`, type: "D", name: ids.join("__"), team_id: "" });
    }
    if (method === "PUT" && (m = url.match(/^\/api\/v4\/posts\/([^/]+)\/patch$/))) {
      state.patches.push({ id: m[1], ...body, at: Date.now() });
      return send(200, { id: m[1], ...body });
    }
    if (method === "GET" && (m = url.match(/^\/api\/v4\/posts\/([^/]+)\/thread$/))) {
      const posts = [...threads.values()].find((list) => list.some((p) => p.id === m[1]));
      if (!posts) return send(404, { message: "not found" });
      return send(200, { order: posts.map((p) => p.id), posts: Object.fromEntries(posts.map((p) => [p.id, p])) });
    }
    if (method === "GET" && (m = url.match(/^\/api\/v4\/files\/([^/]+)$/))) {
      const file = state.files.get(m[1]);
      if (!file) return send(404, { message: "not found" });
      res.writeHead(200, {
        "Content-Type": file.mimeType,
        "Content-Length": file.data.length,
        "Content-Disposition": `attachment;filename="${file.name}"`,
      });
      return res.end(file.data);
    }
    if (method === "POST" && url === "/api/v4/reactions") {
      state.reactionsAdded.push({ ...body, at: Date.now() });
      return send(200, body);
    }
    if (method === "DELETE" && (m = url.match(/^\/api\/v4\/users\/([^/]+)\/posts\/([^/]+)\/reactions\/([^/]+)$/))) {
      state.reactionsRemoved.push({ user_id: m[1], post_id: m[2], emoji_name: decodeURIComponent(m[3]), at: Date.now() });
      return send(200, { status: "OK" });
    }
    send(404, { message: `No route for ${method} ${url}` });
  });

  const wss = new WebSocketServer({ server, path: "/api/v4/websocket" });
  wss.on("connection", (ws) => {
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw);
      if (msg.action === "user_typing") state.typing.push({ ...msg.data, at: Date.now() });
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    token: TOKEN,
    me,
    state,
    // A user writes a message. Returns the post (with its id and send time).
    userPost({ message, user = USERS.maria, rootId = "", channelType = "O", id } = {}) {
      const post = {
        id: id || `userpost${nextId++}`,
        root_id: rootId,
        channel_id: channelType === "D" ? "dmchannel000000000000000001" : "townsquare0000000000000001",
        user_id: user.id,
        message,
        type: "",
        props: {},
        create_at: Date.now(),
      };
      addToThread(post);
      broadcast(post, { channelType, senderName: `@${user.username}` });
      return { ...post, at: Date.now() };
    },
    // Puts posts in a thread without sending events (history from before startup).
    seedThread(rootId, posts) {
      threads.set(rootId, posts);
    },
    postsIn(rootId) {
      return state.posts.filter((p) => p.root_id === rootId);
    },
    async close() {
      for (const ws of sockets) ws.terminate();
      wss.close();
      await new Promise((r) => server.close(r));
    },
  };
}
