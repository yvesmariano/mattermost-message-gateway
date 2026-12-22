// All configuration comes from environment variables. No secrets live in the code.
import { normalizeEmojiName } from "./emoji.js";
import { decodeSecret } from "./webhook.js";

// loadConfig takes the environment as a parameter so it can be tested.

export const TRIGGERS = ["mention", "direct", "mention_or_direct", "all"];
// INCLUDE_THREAD: "always" (also accepts true), "replies" or "never" (also accepts false).
const INCLUDE_THREAD_VALUES = ["always", "replies", "never"];
const LOG_LEVELS = ["debug", "info", "warn", "error"];
// ACK_MODE: when ACK_REACTION is added. "accepted": on 202 only. "no_reply":
// on any 2xx the gateway posted no reply for. "delivered": on any 2xx.
export const ACK_MODES = ["accepted", "no_reply", "delivered"];

export function loadConfig(env = process.env) {
  const errors = [];
  const get = (name) => {
    const v = env[name];
    return v === undefined || v.trim() === "" ? undefined : v.trim();
  };

  const required = (name) => {
    const v = get(name);
    if (!v) errors.push(`${name} is required`);
    return v;
  };

  const url = (name, { req = false } = {}) => {
    const v = req ? required(name) : get(name);
    if (!v) return undefined;
    try {
      const u = new URL(v);
      if (!["http:", "https:"].includes(u.protocol)) throw new Error();
    } catch {
      errors.push(`${name} must be a valid http(s) URL`);
    }
    return v.replace(/\/+$/, "");
  };

  const bool = (name, fallback) => {
    const v = get(name);
    if (v === undefined) return fallback;
    const s = v.toLowerCase();
    if (["1", "true", "yes", "on"].includes(s)) return true;
    if (["0", "false", "no", "off"].includes(s)) return false;
    errors.push(`${name} must be true or false (got: ${v})`);
    return fallback;
  };

  const int = (name, fallback, { min = 0 } = {}) => {
    const v = get(name);
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) {
      errors.push(`${name} must be an integer >= ${min} (got: ${v})`);
      return fallback;
    }
    return n;
  };

  const oneOf = (name, options, fallback) => {
    const v = get(name)?.toLowerCase() ?? fallback;
    if (!options.includes(v)) errors.push(`${name} must be one of: ${options.join(", ")} (got: ${v})`);
    return v;
  };

  const list = (name) =>
    (get(name) || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  // Mattermost usernames: lowercase letters, digits, ".", "-" and "_". "@" optional.
  const usernames = (name) =>
    list(name).map((raw) => {
      const u = raw.replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9._-]+$/.test(u)) errors.push(`${name} has an invalid username: ${raw}`);
      return u;
    });

  const includeThread = () => {
    const v = get("INCLUDE_THREAD")?.toLowerCase();
    if (v === undefined) return "replies";
    if (["1", "true", "yes", "on"].includes(v)) return "always";
    if (["0", "false", "no", "off"].includes(v)) return "never";
    if (INCLUDE_THREAD_VALUES.includes(v)) return v;
    errors.push(`INCLUDE_THREAD must be true, replies or false (got: ${v})`);
    return "replies";
  };

  const headers = () => {
    const v = get("WEBHOOK_HEADERS");
    if (!v) return {};
    try {
      const obj = JSON.parse(v);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error();
      for (const value of Object.values(obj)) if (typeof value !== "string") throw new Error();
      return obj;
    } catch {
      errors.push('WEBHOOK_HEADERS must be a JSON object of strings, e.g. {"Authorization":"Bearer xyz"}');
      return {};
    }
  };

  const emoji = (name) => {
    const v = get(name);
    if (v === undefined) return null;
    const normalized = normalizeEmojiName(v);
    if (!normalized) errors.push(`${name} must be an emoji name such as eyes or white_check_mark (got: ${v})`);
    return normalized;
  };

  // Standard Webhooks secret. The value itself never goes into an error message.
  const webhookSecret = () => {
    const v = get("WEBHOOK_SECRET");
    if (v === undefined) return null;
    if (!decodeSecret(v)) {
      errors.push(
        'WEBHOOK_SECRET must be "whsec_" followed by 24 to 64 random bytes in base64; generate one with: echo "whsec_$(openssl rand -base64 32)"',
      );
    }
    return v;
  };

  const httpPort = get("HTTP_PORT") === undefined ? null : int("HTTP_PORT", null, { min: 0 });

  const config = {
    // Mattermost
    mattermostUrl: url("MATTERMOST_URL", { req: true }),
    mattermostToken: required("MATTERMOST_TOKEN"),

    // Destination webhook
    webhookUrl: url("WEBHOOK_URL", { req: true }),
    webhookSecret: webhookSecret(),
    webhookHeaders: headers(),
    webhookTimeoutMs: int("WEBHOOK_TIMEOUT_MS", 30_000, { min: 1 }),
    webhookMaxRetries: int("WEBHOOK_MAX_RETRIES", 3),
    webhookRetryDelayMs: int("WEBHOOK_RETRY_DELAY_MS", 1_000),

    // What to forward
    forwardEvents: list("FORWARD_EVENTS").length ? list("FORWARD_EVENTS") : ["posted"],
    trigger: oneOf("TRIGGER", TRIGGERS, "mention_or_direct"),
    stripMention: bool("STRIP_MENTION", true),
    ignoreSelf: bool("IGNORE_SELF", true),
    ignoreBots: bool("IGNORE_BOTS", true),
    ignoreSystemMessages: bool("IGNORE_SYSTEM_MESSAGES", true),
    allowedTeamIds: list("ALLOWED_TEAM_IDS"),
    allowedChannelIds: list("ALLOWED_CHANNEL_IDS"),
    ignoredUserIds: list("IGNORED_USER_IDS"),
    // Only these users are forwarded (empty = everyone). Usernames are turned
    // into ids at startup and merged into allowedUserIds.
    allowedUsers: usernames("ALLOWED_USERS"),
    allowedUserIds: list("ALLOWED_USER_IDS"),
    // Keep forwarding replies in threads where the account was mentioned or posted.
    followThreads: bool("FOLLOW_THREADS", true),
    // Thread history in the payload: "always", "replies" (only for posts
    // inside an existing thread) or "never".
    includeThread: includeThread(),
    threadMaxPosts: int("THREAD_MAX_POSTS", 50, { min: 1 }),

    // Synchronous reply (webhook response body)
    replyFromResponse: bool("REPLY_FROM_RESPONSE", true),
    replyInThread: bool("REPLY_IN_THREAD", true),
    typingIndicator: bool("TYPING_INDICATOR", true),
    errorReply: get("ERROR_REPLY") || null,
    // Reaction added to the message when the webhook answers 202 Accepted.
    ackReaction: emoji("ACK_REACTION"),
    // When to add it. Only matters when ackReaction is set.
    ackMode: oneOf("ACK_MODE", ACK_MODES, "accepted"),

    // HTTP API for asynchronous replies (off unless HTTP_PORT is set)
    httpPort,
    httpHost: get("HTTP_HOST") || "0.0.0.0",
    apiToken: get("API_TOKEN") || null,
    // Largest file POST /v1/files accepts. Mattermost's own limit
    // (MaxFileSize, 100 MiB by default) still applies.
    apiMaxUploadBytes: int("API_MAX_UPLOAD_BYTES", 100 * 1024 * 1024, { min: 1 }),

    logLevel: oneOf("LOG_LEVEL", LOG_LEVELS, "info"),
  };

  if (config.httpPort !== null && !config.apiToken) {
    errors.push("API_TOKEN is required when HTTP_PORT is set");
  }

  if (errors.length) {
    const err = new Error(`Invalid configuration:\n- ${errors.join("\n- ")}`);
    err.errors = errors;
    throw err;
  }
  return config;
}
