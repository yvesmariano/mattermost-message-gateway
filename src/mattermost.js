// Minimal Mattermost client: REST (API v4) + event WebSocket.
// Works with a bot account token or a user's personal access token.
import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { MattermostError } from "./errors.js";

export class MattermostClient extends EventEmitter {
  constructor({ url, token, log }) {
    super();
    this.url = url;
    this.token = token;
    this.log = log;
    this.seq = 1;
    this.ws = null;
    this.stopped = false;
    this.retryMs = 1000;
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  // ---------- REST ----------

  async api(method, path, body) {
    const res = await fetch(`${this.url}/api/v4${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    await ensureOk(res, method, path);
    return res.status === 204 ? null : res.json();
  }

  // Also remembers the account id, which the reaction and direct channel
  // endpoints need.
  async getMe() {
    const me = await this.api("GET", "/users/me");
    this.userId = me.id;
    return me;
  }

  getUser(userId) {
    return this.api("GET", `/users/${userId}`);
  }

  getUserByUsername(username) {
    return this.api("GET", `/users/username/${encodeURIComponent(username)}`);
  }

  // Users that exist among the given usernames (unknown ones are left out).
  getUsersByUsernames(usernames) {
    return this.api("POST", "/users/usernames", usernames);
  }

  // Posts of the thread that postId (root or reply) belongs to, in
  // chronological order.
  async getThread(postId) {
    const data = await this.api("GET", `/posts/${postId}/thread`);
    return data.order
      .map((id) => data.posts[id])
      .sort((a, b) => a.create_at - b.create_at);
  }

  // Contents of an uploaded file. Returns the response body as a web
  // ReadableStream plus the headers worth passing on, without buffering.
  async getFile(fileId) {
    const path = `/files/${fileId}`;
    const res = await fetch(`${this.url}/api/v4${path}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    await ensureOk(res, "GET", path);
    return {
      body: res.body,
      contentType: res.headers.get("content-type") || "application/octet-stream",
      contentLength: res.headers.get("content-length"),
      contentDisposition: res.headers.get("content-disposition"),
    };
  }

  // Uploads one file for later use in a post's file_ids. body is streamed to
  // Mattermost as it arrives (any async iterable of bytes); contentLength,
  // when known, is passed on. Returns the stored file info.
  async uploadFile({ channelId, filename, body, contentLength }) {
    const path = `/files?${new URLSearchParams({ channel_id: channelId, filename })}`;
    const headers = {
      Authorization: `Bearer ${this.token}`,
      // Not multipart: Mattermost then reads the whole body as the file.
      "Content-Type": "application/octet-stream",
    };
    if (contentLength) headers["Content-Length"] = String(contentLength);
    const res = await fetch(`${this.url}/api/v4${path}`, { method: "POST", headers, body, duplex: "half" });
    await ensureOk(res, "POST", "/files");
    const data = await res.json();
    return data.file_infos[0];
  }

  createPost({ channelId, message, rootId, props, fileIds }) {
    const body = { channel_id: channelId, message, root_id: rootId || "" };
    if (props) body.props = props;
    if (fileIds?.length) body.file_ids = fileIds;
    return this.api("POST", "/posts", body);
  }

  // Updates only the given fields (useful for streamed replies).
  patchPost(postId, { message, props }) {
    const body = {};
    if (message !== undefined) body.message = message;
    if (props !== undefined) body.props = props;
    return this.api("PUT", `/posts/${postId}/patch`, body);
  }

  deletePost(postId) {
    return this.api("DELETE", `/posts/${postId}`);
  }

  // A post only userId sees, until they reload. Needs the system-wide
  // create_post_ephemeral permission, which no role has by default.
  createEphemeralPost({ userId, channelId, message, rootId, props }) {
    const post = { channel_id: channelId, message, root_id: rootId || "" };
    if (props) post.props = props;
    return this.api("POST", "/posts/ephemeral", { user_id: userId, post });
  }

  // The direct channel between the account and userId, created if needed.
  createDirectChannel(userId) {
    return this.api("POST", "/channels/direct", [this.userId, userId]);
  }

  addReaction(postId, emojiName) {
    return this.api("POST", "/reactions", { user_id: this.userId, post_id: postId, emoji_name: emojiName });
  }

  removeReaction(postId, emojiName) {
    return this.api("DELETE", `/users/${this.userId}/posts/${postId}/reactions/${encodeURIComponent(emojiName)}`);
  }

  // ---------- WebSocket ----------

  connect() {
    const wsUrl = this.url.replace(/^http/, "ws") + "/api/v4/websocket";
    this.log.info(`Connecting to WebSocket ${wsUrl}`);
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    this.ws = ws;

    ws.on("open", () => {
      this.retryMs = 1000;
      // Also authenticate with the challenge message (works behind proxies
      // that strip the Authorization header from the upgrade request).
      this.send("authentication_challenge", { token: this.token });
      this.pingTimer = setInterval(() => ws.ping(), 30_000);
      this.log.info("WebSocket connected");
      this.emit("connected");
    });

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.event) this.emit("event", msg);
    });

    ws.on("close", (code) => {
      clearInterval(this.pingTimer);
      this.emit("disconnected");
      if (this.stopped) return;
      this.log.warn(`WebSocket closed (${code}); reconnecting in ${this.retryMs} ms`);
      setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 60_000);
    });

    ws.on("error", (err) => {
      this.log.error(`WebSocket error: ${err.message}`);
    });
  }

  send(action, data) {
    if (!this.connected) return;
    this.ws.send(JSON.stringify({ seq: this.seq++, action, data }));
  }

  // Shows "<user> is typing..." in the channel or thread.
  typing(channelId, parentId) {
    this.send("user_typing", { channel_id: channelId, parent_id: parentId || "" });
  }

  close() {
    this.stopped = true;
    clearInterval(this.pingTimer);
    this.ws?.close();
  }
}

async function ensureOk(res, method, path) {
  if (res.ok) return;
  const text = await res.text().catch(() => "");
  throw new MattermostError(`Mattermost ${method} ${path} -> ${res.status} ${text}`, res.status);
}
