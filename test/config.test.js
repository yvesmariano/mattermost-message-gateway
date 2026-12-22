import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";

const base = {
  MATTERMOST_URL: "https://chat.example.com/",
  MATTERMOST_TOKEN: "t",
  WEBHOOK_URL: "https://hooks.example.com/in",
};

test("applies defaults", () => {
  const c = loadConfig(base);
  assert.equal(c.mattermostUrl, "https://chat.example.com");
  assert.equal(c.trigger, "mention_or_direct");
  assert.deepEqual(c.forwardEvents, ["posted"]);
  assert.deepEqual(c.webhookHeaders, {});
  assert.equal(c.webhookSecret, null);
  assert.equal(c.webhookTimeoutMs, 30000);
  assert.equal(c.webhookMaxRetries, 3);
  assert.equal(c.replyFromResponse, true);
  assert.equal(c.includeThread, "replies");
  assert.equal(c.httpPort, null);
  assert.equal(c.apiMaxUploadBytes, 104857600);
  assert.equal(c.ackReaction, null);
  assert.equal(c.ackMode, "accepted");
  assert.equal(c.followThreads, true);
  assert.deepEqual(c.allowedUsers, []);
  assert.deepEqual(c.allowedUserIds, []);
});

test("normalizes ALLOWED_USERS and rejects invalid usernames", () => {
  const c = loadConfig({ ...base, ALLOWED_USERS: "@Joao, maria.silva,,", ALLOWED_USER_IDS: "abc" });
  assert.deepEqual(c.allowedUsers, ["joao", "maria.silva"]);
  assert.deepEqual(c.allowedUserIds, ["abc"]);
  assert.throws(() => loadConfig({ ...base, ALLOWED_USERS: "joao, maria silva" }), /ALLOWED_USERS has an invalid username: maria silva/);
});

test("parses lists, numbers, booleans and headers", () => {
  const c = loadConfig({
    ...base,
    FORWARD_EVENTS: "posted, reaction_added",
    ALLOWED_CHANNEL_IDS: "a,b,,",
    WEBHOOK_MAX_RETRIES: "0",
    INCLUDE_THREAD: "yes",
    WEBHOOK_HEADERS: '{"Authorization":"Bearer x"}',
    HTTP_PORT: "8080",
    API_TOKEN: "k",
    API_MAX_UPLOAD_BYTES: "1048576",
    ACK_REACTION: ":Eyes:",
  });
  assert.equal(c.apiMaxUploadBytes, 1048576);
  assert.equal(c.ackReaction, "eyes");
  assert.deepEqual(c.forwardEvents, ["posted", "reaction_added"]);
  assert.deepEqual(c.allowedChannelIds, ["a", "b"]);
  assert.equal(c.webhookMaxRetries, 0);
  assert.equal(c.includeThread, "always");
  assert.deepEqual(c.webhookHeaders, { Authorization: "Bearer x" });
  assert.equal(c.httpPort, 8080);
});

test("WEBHOOK_SECRET must be a Standard Webhooks secret, and errors never echo it", () => {
  const secret = "whsec_" + Buffer.from("fake-secret-for-config-tests-01!").toString("base64");
  assert.equal(loadConfig({ ...base, WEBHOOK_SECRET: ` ${secret} ` }).webhookSecret, secret);
  for (const bad of ["change-me-not-a-real-secret", "whsec_short", Buffer.alloc(32, 1).toString("base64")]) {
    assert.throws(
      () => loadConfig({ ...base, WEBHOOK_SECRET: bad }),
      (err) => /WEBHOOK_SECRET must be "whsec_"/.test(err.message) && !err.message.includes(bad),
    );
  }
});

test("ACK_MODE accepts accepted, no_reply and delivered", () => {
  assert.equal(loadConfig({ ...base, ACK_MODE: "No_Reply" }).ackMode, "no_reply");
  assert.equal(loadConfig({ ...base, ACK_MODE: "delivered" }).ackMode, "delivered");
  assert.throws(() => loadConfig({ ...base, ACK_MODE: "always" }), /ACK_MODE must be one of: accepted, no_reply, delivered/);
});

test("INCLUDE_THREAD accepts true, replies and false", () => {
  assert.equal(loadConfig({ ...base, INCLUDE_THREAD: "true" }).includeThread, "always");
  assert.equal(loadConfig({ ...base, INCLUDE_THREAD: "always" }).includeThread, "always");
  assert.equal(loadConfig({ ...base, INCLUDE_THREAD: "Replies" }).includeThread, "replies");
  assert.equal(loadConfig({ ...base, INCLUDE_THREAD: "false" }).includeThread, "never");
  assert.equal(loadConfig({ ...base, INCLUDE_THREAD: "never" }).includeThread, "never");
  assert.throws(() => loadConfig({ ...base, INCLUDE_THREAD: "sometimes" }), /INCLUDE_THREAD must be true, replies or false/);
});

test("reports every error in a single message", () => {
  assert.throws(
    () =>
      loadConfig({
        WEBHOOK_URL: "ftp://x",
        TRIGGER: "always",
        WEBHOOK_TIMEOUT_MS: "abc",
        IGNORE_BOTS: "maybe",
        WEBHOOK_HEADERS: "[1]",
        ACK_REACTION: "olhinho 👀",
        HTTP_PORT: "8080",
        WEBHOOK_SECRET: "change-me",
        API_MAX_UPLOAD_BYTES: "0",
      }),
    (err) => {
      for (const s of [
        "MATTERMOST_URL is required",
        "MATTERMOST_TOKEN is required",
        "WEBHOOK_URL must be a valid http(s) URL",
        "TRIGGER must be one of",
        "WEBHOOK_TIMEOUT_MS must be an integer",
        "IGNORE_BOTS must be true or false",
        "WEBHOOK_HEADERS must be a JSON object",
        "ACK_REACTION must be an emoji name",
        "API_TOKEN is required",
        "WEBHOOK_SECRET must be",
        "API_MAX_UPLOAD_BYTES must be an integer >= 1",
      ]) {
        assert.ok(err.message.includes(s), `missing: ${s}\n${err.message}`);
      }
      return true;
    },
  );
});
