// Optional HTTP API so the destination service can reply later
// (asynchronously), update or delete a reply, show "typing...", read a thread,
// download or upload attachments, open direct channels and look up users,
// all as the gateway's account and without holding the Mattermost token.
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { normalizeEmojiName } from "./emoji.js";
import { formatFile, keepRootAndLatest } from "./thread.js";
import { publicUser } from "./users.js";

const MAX_BODY_BYTES = 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Mattermost usernames: lowercase letters, digits, ".", "-" and "_".
const USERNAME = /^[a-z0-9._-]+$/;

export function createApiServer({ client, apiToken, formatThread, threadMaxPosts, maxUploadBytes, log }) {
  const expected = Buffer.from(`Bearer ${apiToken}`);

  function authorized(req) {
    const got = Buffer.from(req.headers.authorization || "");
    return got.length === expected.length && timingSafeEqual(got, expected);
  }

  const routes = [
    {
      method: "GET",
      path: /^\/healthz$/,
      auth: false,
      handle: () => {
        const ok = client.connected;
        return [ok ? 200 : 503, { status: ok ? "ok" : "disconnected", websocket: ok }];
      },
    },
    {
      method: "POST",
      path: /^\/v1\/posts$/,
      handle: async (req) => {
        const b = await readBody(req);
        requireString(b, "channel_id");
        requireString(b, "message");
        const post = await client.createPost({
          channelId: b.channel_id,
          message: b.message,
          rootId: optionalString(b, "root_id"),
          props: optionalObject(b, "props"),
          fileIds: optionalStringArray(b, "file_ids"),
        });
        return [201, post];
      },
    },
    {
      method: "POST",
      path: /^\/v1\/posts\/ephemeral$/,
      handle: async (req) => {
        const b = await readBody(req);
        requireString(b, "user_id");
        requireString(b, "channel_id");
        requireString(b, "message");
        const post = await client.createEphemeralPost({
          userId: b.user_id,
          channelId: b.channel_id,
          message: b.message,
          rootId: optionalString(b, "root_id"),
          props: optionalObject(b, "props"),
        });
        return [201, post];
      },
    },
    {
      method: "GET",
      path: /^\/v1\/posts\/([A-Za-z0-9]+)\/thread$/,
      handle: async (_req, [, postId]) => {
        // postId may be the root or any reply; the whole thread comes back.
        const posts = await client.getThread(postId);
        const [root] = posts;
        const thread = await formatThread(keepRootAndLatest(posts, threadMaxPosts));
        return [200, { thread_id: root.id, channel_id: root.channel_id, thread }];
      },
    },
    {
      method: "GET",
      path: /^\/v1\/files\/([A-Za-z0-9]+)$/,
      handle: async (_req, [, fileId]) => [200, new FileBody(await client.getFile(fileId))],
    },
    {
      method: "POST",
      path: /^\/v1\/files$/,
      handle: (req, _match, url) => uploadFile(req, url),
    },
    {
      method: "PATCH",
      path: /^\/v1\/posts\/([A-Za-z0-9]+)$/,
      handle: async (req, [, postId]) => {
        const b = await readBody(req);
        if (b.message === undefined && b.props === undefined) {
          throw new HttpError(400, "Send message and/or props");
        }
        if (b.message !== undefined) requireString(b, "message");
        const post = await client.patchPost(postId, {
          message: b.message,
          props: optionalObject(b, "props"),
        });
        return [200, post];
      },
    },
    {
      method: "DELETE",
      path: /^\/v1\/posts\/([A-Za-z0-9]+)$/,
      handle: async (_req, [, postId]) => {
        await client.deletePost(postId);
        return [204, null];
      },
    },
    {
      method: "POST",
      path: /^\/v1\/posts\/([A-Za-z0-9]+)\/reactions$/,
      handle: async (req, [, postId]) => {
        const b = await readBody(req);
        const emojiName = normalizeEmojiName(b.emoji_name);
        if (!emojiName) throw new HttpError(400, "emoji_name is required (e.g. eyes or white_check_mark)");
        return [201, await client.addReaction(postId, emojiName)];
      },
    },
    {
      method: "DELETE",
      path: /^\/v1\/posts\/([A-Za-z0-9]+)\/reactions\/([^/]+)$/,
      handle: async (_req, [, postId, rawName]) => {
        let emojiName = null;
        try {
          emojiName = normalizeEmojiName(decodeURIComponent(rawName));
        } catch {
          // malformed percent-encoding
        }
        if (!emojiName) throw new HttpError(400, "Invalid emoji name");
        await client.removeReaction(postId, emojiName);
        return [204, null];
      },
    },
    {
      method: "POST",
      path: /^\/v1\/typing$/,
      handle: async (req) => {
        const b = await readBody(req);
        requireString(b, "channel_id");
        client.typing(b.channel_id, optionalString(b, "parent_id"));
        return [204, null];
      },
    },
    {
      method: "POST",
      path: /^\/v1\/channels\/direct$/,
      handle: async (req) => {
        const b = await readBody(req);
        requireString(b, "user_id");
        return [200, await client.createDirectChannel(b.user_id)];
      },
    },
    {
      method: "GET",
      path: /^\/v1\/users\/username\/([^/]+)$/,
      handle: async (_req, [, rawName]) => {
        let username = null;
        try {
          username = decodeURIComponent(rawName).replace(/^@/, "").toLowerCase();
        } catch {
          // malformed percent-encoding
        }
        if (!username || !USERNAME.test(username)) throw new HttpError(400, "Invalid username");
        return [200, publicUser(await client.getUserByUsername(username))];
      },
    },
    {
      method: "GET",
      path: /^\/v1\/users\/([A-Za-z0-9]+)$/,
      handle: async (_req, [, userId]) => [200, publicUser(await client.getUser(userId))],
    },
  ];

  // The file is the raw request body, streamed to Mattermost without being
  // buffered; channel_id and filename come in the query string.
  async function uploadFile(req, url) {
    const channelId = url.searchParams.get("channel_id");
    const filename = url.searchParams.get("filename");
    if (!channelId) throw new HttpError(400, "channel_id is required (query parameter)");
    if (!filename) throw new HttpError(400, "filename is required (query parameter)");
    if (/^multipart\//i.test(req.headers["content-type"] || "")) {
      throw new HttpError(415, "Send the file's bytes as the body, not multipart/form-data");
    }
    const tooLarge = () => new HttpError(413, `File larger than ${maxUploadBytes} bytes (API_MAX_UPLOAD_BYTES)`);
    const length = req.headers["content-length"] === undefined ? null : Number(req.headers["content-length"]);
    if (length === 0) throw new HttpError(400, "The body is empty; send the file's bytes");
    if (length > maxUploadBytes) throw tooLarge();

    // Without a Content-Length (chunked upload) the limit is enforced while
    // streaming: going over it aborts the request to Mattermost.
    let overLimit = false;
    async function* limited() {
      let received = 0;
      for await (const chunk of req) {
        received += chunk.length;
        if (received > maxUploadBytes) {
          overLimit = true;
          throw tooLarge();
        }
        yield chunk;
      }
    }
    try {
      const info = await client.uploadFile({ channelId, filename, body: limited(), contentLength: length });
      return [201, formatFile(info)];
    } catch (err) {
      if (overLimit) throw tooLarge();
      throw err;
    }
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const pathRoutes = routes.filter((r) => r.path.test(url.pathname));
    const route = pathRoutes.find((r) => r.method === req.method);
    try {
      if (!pathRoutes.length) throw new HttpError(404, "Not found");
      if (!route) throw new HttpError(405, "Method not allowed");
      if (route.auth !== false && !authorized(req)) throw new HttpError(401, "Invalid token");
      const [status, body] = await route.handle(req, url.pathname.match(route.path), url);
      if (body instanceof FileBody) {
        await sendFile(res, status, body.file, log);
        return;
      }
      send(res, status, body);
    } catch (err) {
      // Mattermost 4xx errors (e.g. the account is not in the channel) keep their status code.
      const status = err instanceof HttpError ? err.status : err.status >= 400 && err.status < 500 ? err.status : 502;
      if (status >= 500) log.error(`API ${req.method} ${url.pathname}: ${err.message}`);
      send(res, status, { error: err.message });
    }
  });
}

// Marks a route result that is a file to stream instead of JSON.
class FileBody {
  constructor(file) {
    this.file = file;
  }
}

// Streams a file from Mattermost to the caller. Once the headers are out, an
// error can only cut the connection short; it is logged, not turned into JSON.
async function sendFile(res, status, file, log) {
  const headers = {
    "Content-Type": file.contentType || "application/octet-stream",
    // The receiver gets the bytes as Mattermost stored them; never let a
    // browser guess a different type.
    "X-Content-Type-Options": "nosniff",
  };
  if (file.contentLength) headers["Content-Length"] = file.contentLength;
  if (file.contentDisposition) headers["Content-Disposition"] = file.contentDisposition;
  res.writeHead(status, headers);
  try {
    await pipeline(Readable.fromWeb(file.body), res);
  } catch (err) {
    log.warn(`API file download interrupted: ${err.message}`);
    res.destroy();
  }
}

function send(res, status, body) {
  if (body === null) {
    res.writeHead(status).end();
    return;
  }
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" }).end(data);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Body larger than 1 MiB");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new HttpError(400, "Body must be a JSON object");
  }
}

function requireString(b, key) {
  if (typeof b[key] !== "string" || !b[key]) throw new HttpError(400, `${key} is required (string)`);
}

function optionalString(b, key) {
  if (b[key] === undefined) return undefined;
  if (typeof b[key] !== "string") throw new HttpError(400, `${key} must be a string`);
  return b[key];
}

function optionalObject(b, key) {
  if (b[key] === undefined) return undefined;
  if (b[key] === null || typeof b[key] !== "object" || Array.isArray(b[key])) {
    throw new HttpError(400, `${key} must be an object`);
  }
  return b[key];
}

function optionalStringArray(b, key) {
  if (b[key] === undefined) return undefined;
  if (!Array.isArray(b[key]) || b[key].some((v) => typeof v !== "string")) {
    throw new HttpError(400, `${key} must be an array of strings`);
  }
  return b[key];
}
