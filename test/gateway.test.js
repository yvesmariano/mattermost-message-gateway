// No network: fake Mattermost client and fake webhook.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createGateway } from "../src/gateway.js";
import { loadConfig } from "../src/config.js";
import { silentLogger as log } from "../src/log.js";

const me = { id: "bot1", username: "assistant" };

function makeConfig(env = {}) {
  return loadConfig({
    MATTERMOST_URL: "https://chat.example.com",
    MATTERMOST_TOKEN: "t",
    WEBHOOK_URL: "https://hooks.example.com/in",
    TYPING_INDICATOR: "false",
    ...env,
  });
}

function fakeClient() {
  return {
    posts: [],
    typings: [],
    typing(channelId, parentId) {
      this.typings.push([channelId, parentId]);
    },
    getUser: async (id) => ({ id, username: `user_${id}` }),
    threadCalls: 0,
    threadPosts: [
      { id: "root", user_id: "u1", message: "first", create_at: 1 },
      { id: "r1", user_id: "bot1", message: "reply", create_at: 2 },
      { id: "p1", user_id: "u1", message: "@assistant and now?", create_at: 3 },
    ],
    async getThread() {
      this.threadCalls++;
      if (this.threadPosts instanceof Error) throw this.threadPosts;
      return this.threadPosts;
    },
    async createPost(p) {
      this.posts.push(p);
      return { id: "new" };
    },
    reactions: [],
    async addReaction(postId, emojiName) {
      if (this.failReactions) throw new Error("no permission");
      this.reactions.push([postId, emojiName]);
    },
  };
}

function fakeWebhook(response = null, status = 200) {
  return {
    calls: [],
    async deliver(payload) {
      this.calls.push(payload);
      if (response instanceof Error) throw response;
      return { status, body: response };
    },
  };
}

function setup({ env, response, status } = {}) {
  const client = fakeClient();
  const webhook = fakeWebhook(response, status);
  const gateway = createGateway({ client, me, webhook, config: makeConfig(env), log });
  return { client, webhook, gateway };
}

function posted(post = {}, data = {}) {
  return {
    event: "posted",
    data: {
      post: JSON.stringify({ id: "p1", root_id: "", channel_id: "c1", user_id: "u1", type: "", props: {}, create_at: 10, ...post }),
      channel_type: "O",
      channel_name: "town-square",
      channel_display_name: "Town Square",
      team_id: "t1",
      sender_name: "@maria",
      ...data,
    },
  };
}

test("forwards a mention with the normalized payload", async () => {
  const { webhook, gateway } = setup();
  await gateway.onEvent(posted({ message: "@assistant what's the status?" }, { mentions: JSON.stringify(["bot1"]) }));

  assert.equal(webhook.calls.length, 1);
  const p = webhook.calls[0];
  assert.equal(p.version, 1);
  assert.equal(p.event, "posted");
  assert.equal(p.type, "posted");
  assert.equal(p.reason, "mention");
  assert.match(p.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(p.account, { id: "bot1", username: "assistant" });
  assert.equal(p.post.message, "@assistant what's the status?");
  assert.equal(p.post.text, "what's the status?");
  assert.equal(p.post.thread_id, "p1");
  assert.deepEqual(p.channel, { id: "c1", type: "O", name: "town-square", display_name: "Town Square", team_id: "t1" });
  assert.deepEqual(p.sender, { id: "u1", username: "maria" });
  assert.deepEqual(p.reply, { channel_id: "c1", root_id: "p1" });
  assert.equal(p.thread, undefined);
});

test("detects mentions in the text without matching similar names", async () => {
  const { webhook, gateway } = setup();
  await gateway.onEvent(posted({ message: "hi @assistant, how are you?" }));
  await gateway.onEvent(posted({ message: "ask @assistant-2" }));
  await gateway.onEvent(posted({ message: "ask the @assistants" }));
  await gateway.onEvent(posted({ message: "good morning everyone" }));
  assert.equal(webhook.calls.length, 1);
});

test("TRIGGER controls DMs, mentions and plain messages", async () => {
  const dm = posted({ message: "hi" }, { channel_type: "D", team_id: "" });
  const plain = posted({ message: "hi" });

  let s = setup();
  await s.gateway.onEvent(dm);
  await s.gateway.onEvent(plain);
  assert.deepEqual(s.webhook.calls.map((c) => c.reason), ["direct"]);

  s = setup({ env: { TRIGGER: "mention" } });
  await s.gateway.onEvent(dm);
  assert.equal(s.webhook.calls.length, 0);

  s = setup({ env: { TRIGGER: "all" } });
  await s.gateway.onEvent(dm);
  await s.gateway.onEvent(plain);
  assert.deepEqual(s.webhook.calls.map((c) => c.reason), ["direct", "message"]);
});

test("ignores its own account, bots, webhooks and system messages", async () => {
  const { webhook, gateway } = setup();
  await gateway.onEvent(posted({ message: "@assistant x", user_id: "bot1" }));
  await gateway.onEvent(posted({ message: "@assistant x", props: { from_bot: "true" } }));
  await gateway.onEvent(posted({ message: "@assistant x", props: { from_webhook: "true" } }));
  await gateway.onEvent(posted({ message: "@assistant x", type: "system_join_channel" }));
  assert.equal(webhook.calls.length, 0);
});

test("IGNORE_* filters can be turned off", async () => {
  const { webhook, gateway } = setup({ env: { IGNORE_BOTS: "false", IGNORE_SYSTEM_MESSAGES: "false" } });
  await gateway.onEvent(posted({ message: "@assistant x", props: { from_bot: "true" } }));
  await gateway.onEvent(posted({ message: "@assistant x", type: "system_join_channel" }));
  await gateway.onEvent(posted({ message: "@assistant x", user_id: "bot1" }));
  assert.equal(webhook.calls.length, 2);
});

test("filters by channel, team and user", async () => {
  const { webhook, gateway } = setup({
    env: { ALLOWED_CHANNEL_IDS: "c1, c2", ALLOWED_TEAM_IDS: "t1", IGNORED_USER_IDS: "u9" },
  });
  const m = { message: "@assistant x" };
  await gateway.onEvent(posted(m)); // allowed
  await gateway.onEvent(posted({ ...m, channel_id: "c3" })); // channel not allowed
  await gateway.onEvent(posted({ ...m, channel_id: "c2" }, { team_id: "t2" })); // team not allowed
  await gateway.onEvent(posted({ ...m, user_id: "u9" })); // ignored user
  await gateway.onEvent(posted({ ...m, channel_id: "c2" }, { channel_type: "D", team_id: "" })); // DM: no team
  assert.equal(webhook.calls.length, 2);
});

test("STRIP_MENTION=false keeps the original text", async () => {
  const { webhook, gateway } = setup({ env: { STRIP_MENTION: "false" } });
  await gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(webhook.calls[0].post.text, "@assistant hi");
});

test("posts the webhook's synchronous reply in the thread", async () => {
  const { client, gateway } = setup({ response: { text: "done", props: { source: "x" } } });
  await gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.deepEqual(client.posts, [
    { channelId: "c1", message: "done", rootId: "p1", props: { source: "x" }, fileIds: undefined },
  ]);
});

test("REPLY_IN_THREAD=false replies in the channel; REPLY_FROM_RESPONSE=false does not reply", async () => {
  let s = setup({ env: { REPLY_IN_THREAD: "false" }, response: { text: "ok" } });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(s.client.posts[0].rootId, "");
  assert.equal(s.webhook.calls[0].reply.root_id, "");

  s = setup({ env: { REPLY_FROM_RESPONSE: "false" }, response: { text: "ok" } });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(s.client.posts.length, 0);
});

test("an empty response or one without text posts nothing", async () => {
  for (const response of [null, {}, { text: "  " }, { ok: true }]) {
    const { client, gateway } = setup({ response });
    await gateway.onEvent(posted({ message: "@assistant hi" }));
    assert.equal(client.posts.length, 0);
  }
});

test("a failed delivery posts ERROR_REPLY only when configured", async () => {
  let s = setup({ response: new Error("down") });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(s.client.posts.length, 0);

  s = setup({ env: { ERROR_REPLY: "Unavailable right now." }, response: new Error("down") });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.deepEqual(s.client.posts, [{ channelId: "c1", message: "Unavailable right now.", rootId: "p1" }]);
});

test("by default, a mention inside an existing thread carries the whole thread", async () => {
  const { client, webhook, gateway } = setup();
  await gateway.onEvent(posted({ message: "@assistant and now?", root_id: "root" }));
  const p = webhook.calls[0];
  assert.equal(p.reason, "mention");
  assert.deepEqual(
    p.thread.map((t) => [t.id, t.username, t.message, t.is_self]),
    [
      ["root", "user_u1", "first", false],
      ["r1", "assistant", "reply", true],
      ["p1", "user_u1", "@assistant and now?", false],
    ],
  );
  assert.equal(client.threadCalls, 1);
});

test("attachments come in post.files and in every thread entry", async () => {
  const { client, webhook, gateway } = setup();
  const img = { id: "f1", name: "image.png", extension: "png", mime_type: "image/png", size: 227342, post_id: "root" };
  const log = { id: "f2", name: "log.txt", extension: "txt", mime_type: "text/plain", size: 12, post_id: "p1" };
  const strip = ({ post_id, ...f }) => f;
  client.threadPosts[0] = { ...client.threadPosts[0], file_ids: ["f1"], metadata: { files: [img] } };
  client.threadPosts[2] = { ...client.threadPosts[2], file_ids: ["f2"], metadata: { files: [log] } };
  await gateway.onEvent(
    posted({ message: "@assistant and now?", root_id: "root", file_ids: ["f2"], metadata: { files: [log] } }),
  );
  const p = webhook.calls[0];
  assert.deepEqual(p.post.file_ids, ["f2"]);
  assert.deepEqual(p.post.files, [strip(log)]);
  assert.deepEqual(
    p.thread.map((t) => [t.id, t.file_ids, t.files]),
    [
      ["root", ["f1"], [strip(img)]],
      ["r1", [], []],
      ["p1", ["f2"], [strip(log)]],
    ],
  );
});

test("INCLUDE_THREAD=false sends no thread, even for replies", async () => {
  const { client, webhook, gateway } = setup({ env: { INCLUDE_THREAD: "false" } });
  await gateway.onEvent(posted({ message: "@assistant and now?", root_id: "root" }));
  assert.equal(webhook.calls[0].thread, undefined);
  assert.equal(client.threadCalls, 0);
});

test("INCLUDE_THREAD=true also sends the thread for top-level posts", async () => {
  const { client, webhook, gateway } = setup({ env: { INCLUDE_THREAD: "true" } });
  await gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.deepEqual(webhook.calls[0].thread.map((t) => t.id), ["p1"]);
  assert.equal(client.threadCalls, 0);
});

test("INCLUDE_THREAD sends the history with usernames", async () => {
  const { webhook, gateway } = setup({ env: { INCLUDE_THREAD: "true", THREAD_MAX_POSTS: "2" } });
  await gateway.onEvent(posted({ message: "@assistant and now?", root_id: "root" }));
  const p = webhook.calls[0];
  assert.equal(p.post.thread_id, "root");
  assert.deepEqual(
    p.thread.map((t) => [t.id, t.username, t.is_self]),
    [
      ["r1", "assistant", true],
      ["p1", "user_u1", false],
    ],
  );
});

test("shows 'typing' while waiting for the webhook", async () => {
  const { client, gateway } = setup({ env: { TYPING_INDICATOR: "true" } });
  await gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.deepEqual(client.typings, [["c1", "p1"]]);
});

test("other events are forwarded only when listed in FORWARD_EVENTS", async () => {
  const reaction = { event: "reaction_added", data: { reaction: "{}" }, broadcast: { channel_id: "c1" } };

  let s = setup();
  await s.gateway.onEvent(reaction);
  assert.equal(s.webhook.calls.length, 0);

  s = setup({ env: { FORWARD_EVENTS: "posted,reaction_added" } });
  await s.gateway.onEvent(reaction);
  assert.equal(s.webhook.calls[0].event, "reaction_added");
  assert.equal(s.webhook.calls[0].type, "reaction_added");
  assert.deepEqual(s.webhook.calls[0].broadcast, { channel_id: "c1" });

  s = setup({ env: { FORWARD_EVENTS: "*" } });
  await s.gateway.onEvent({ event: "status_change", data: {} });
  assert.equal(s.webhook.calls.length, 1);
});

test("ACK_REACTION marks the message when the webhook answers 202", async () => {
  const s = setup({ env: { ACK_REACTION: ":eyes:" }, status: 202 });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.deepEqual(s.client.reactions, [["p1", "eyes"]]);
  assert.equal(s.client.posts.length, 0);
});

test("no reaction for synchronous replies, 204, or without ACK_REACTION", async () => {
  let s = setup({ env: { ACK_REACTION: "eyes" }, response: { text: "now" }, status: 200 });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(s.client.reactions.length, 0);
  assert.equal(s.client.posts.length, 1);

  s = setup({ env: { ACK_REACTION: "eyes" }, status: 204 });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(s.client.reactions.length, 0);

  s = setup({ status: 202 });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(s.client.reactions.length, 0);
});

test("ACK_MODE=no_reply reacts to any 2xx that brought no reply", async () => {
  for (const [status, response] of [[200, null], [200, { other: 1 }], [204, null], [202, null]]) {
    const s = setup({ env: { ACK_REACTION: "eyes", ACK_MODE: "no_reply" }, status, response });
    await s.gateway.onEvent(posted({ message: "@assistant hi" }));
    assert.deepEqual(s.client.reactions, [["p1", "eyes"]], `status ${status}`);
    assert.equal(s.client.posts.length, 0);
  }

  // A synchronous reply is its own acknowledgement.
  let s = setup({ env: { ACK_REACTION: "eyes", ACK_MODE: "no_reply" }, response: { text: "now" }, status: 200 });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(s.client.reactions.length, 0);
  assert.equal(s.client.posts.length, 1);

  // With REPLY_FROM_RESPONSE=false the text is not posted, so the message gets the reaction.
  s = setup({ env: { ACK_REACTION: "eyes", ACK_MODE: "no_reply", REPLY_FROM_RESPONSE: "false" }, response: { text: "now" }, status: 200 });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.deepEqual(s.client.reactions, [["p1", "eyes"]]);
  assert.equal(s.client.posts.length, 0);
});

test("ACK_MODE=delivered reacts to every successful delivery, replies included", async () => {
  let s = setup({ env: { ACK_REACTION: "eyes", ACK_MODE: "delivered" }, response: { text: "now" }, status: 200 });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.deepEqual(s.client.reactions, [["p1", "eyes"]]);
  assert.equal(s.client.posts.length, 1);

  s = setup({ env: { ACK_REACTION: "eyes", ACK_MODE: "delivered" }, status: 204 });
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.deepEqual(s.client.reactions, [["p1", "eyes"]]);
});

test("no reaction when the delivery fails, whatever ACK_MODE says", async () => {
  for (const mode of ["accepted", "no_reply", "delivered"]) {
    const s = setup({ env: { ACK_REACTION: "eyes", ACK_MODE: mode }, response: new Error("Webhook returned HTTP 500") });
    await s.gateway.onEvent(posted({ message: "@assistant hi" }));
    assert.equal(s.client.reactions.length, 0, mode);
  }
});

test("a failed reaction is only logged, never turned into ERROR_REPLY", async () => {
  const s = setup({ env: { ACK_REACTION: "eyes", ERROR_REPLY: "oops" }, status: 202 });
  s.client.failReactions = true;
  await s.gateway.onEvent(posted({ message: "@assistant hi" }));
  assert.equal(s.client.posts.length, 0);
});

// ---------- FOLLOW_THREADS ----------

// These tests count the lookups FOLLOW_THREADS makes, so the thread is not
// also loaded for the payload.
const noThread = { INCLUDE_THREAD: "false" };

const humansOnly = [
  { id: "root", user_id: "u1", message: "anyone around?", create_at: 1 },
  { id: "x1", user_id: "u2", message: "yes", create_at: 2 },
];

test("keeps answering in a thread after being mentioned there, without a lookup", async () => {
  const { client, webhook, gateway } = setup({ env: noThread });
  client.threadPosts = humansOnly;
  await gateway.onEvent(posted({ id: "root", message: "@assistant help me" }));
  await gateway.onEvent(posted({ id: "x2", root_id: "root", message: "and one more thing" }));
  assert.deepEqual(webhook.calls.map((c) => [c.reason, c.post.text]), [
    ["mention", "help me"],
    ["thread", "and one more thing"],
  ]);
  assert.equal(webhook.calls[1].reply.root_id, "root");
  assert.equal(client.threadCalls, 0);
});

test("follows threads it posted in, looking the thread up once", async () => {
  const { client, webhook, gateway } = setup({ env: noThread }); // default thread has a post by bot1
  await gateway.onEvent(posted({ id: "x2", root_id: "root", message: "thanks!" }));
  await gateway.onEvent(posted({ id: "x3", root_id: "root", message: "one more" }));
  assert.deepEqual(webhook.calls.map((c) => c.reason), ["thread", "thread"]);
  assert.equal(client.threadCalls, 1);
});

test("ignores threads it is not part of, until it is mentioned there", async () => {
  const { client, webhook, gateway } = setup({ env: noThread });
  client.threadPosts = humansOnly;
  await gateway.onEvent(posted({ id: "x2", root_id: "root", message: "chatting" }));
  await gateway.onEvent(posted({ id: "x3", root_id: "root", message: "still chatting" }));
  assert.equal(webhook.calls.length, 0);
  assert.equal(client.threadCalls, 1); // the "no" is remembered too

  await gateway.onEvent(posted({ id: "x4", root_id: "root", message: "@assistant thoughts?" }));
  await gateway.onEvent(posted({ id: "x5", root_id: "root", message: "go on" }));
  assert.deepEqual(webhook.calls.map((c) => c.reason), ["mention", "thread"]);
});

test("its own posts mark the thread as followed", async () => {
  const { client, webhook, gateway } = setup({ env: noThread });
  client.threadPosts = humansOnly;
  await gateway.onEvent(posted({ id: "b1", root_id: "root", user_id: "bot1", message: "Here is the answer" }));
  await gateway.onEvent(posted({ id: "x2", root_id: "root", message: "thanks" }));
  assert.deepEqual(webhook.calls.map((c) => c.reason), ["thread"]);
  assert.equal(client.threadCalls, 0);
});

test("top-level messages still need a mention", async () => {
  const { webhook, gateway } = setup();
  await gateway.onEvent(posted({ id: "root", message: "@assistant hi" }));
  await gateway.onEvent(posted({ id: "other", message: "unrelated message" }));
  assert.equal(webhook.calls.length, 1);
});

test("FOLLOW_THREADS=false needs a mention every time", async () => {
  const { client, webhook, gateway } = setup({ env: { FOLLOW_THREADS: "false" } });
  await gateway.onEvent(posted({ id: "root", message: "@assistant hi" }));
  await gateway.onEvent(posted({ id: "x2", root_id: "root", message: "and then?" }));
  assert.deepEqual(webhook.calls.map((c) => c.reason), ["mention"]);
  assert.equal(client.threadCalls, 0);
});

test("a failed thread lookup forwards nothing and is retried next time", async () => {
  const { client, webhook, gateway } = setup({ env: noThread });
  client.threadPosts = new Error("Mattermost is down");
  await gateway.onEvent(posted({ id: "x2", root_id: "root", message: "hello?" }));
  assert.equal(webhook.calls.length, 0);

  client.threadPosts = [{ id: "r1", user_id: "bot1", message: "earlier answer", create_at: 1 }];
  await gateway.onEvent(posted({ id: "x3", root_id: "root", message: "hello again" }));
  assert.deepEqual(webhook.calls.map((c) => c.reason), ["thread"]);
  assert.equal(client.threadCalls, 2);
});

test("filters still apply inside followed threads", async () => {
  const { webhook, gateway } = setup({ env: { IGNORED_USER_IDS: "u9" } });
  await gateway.onEvent(posted({ id: "root", message: "@assistant hi" }));
  await gateway.onEvent(posted({ id: "x2", root_id: "root", user_id: "u9", message: "me too" }));
  await gateway.onEvent(posted({ id: "x3", root_id: "root", message: "bot reply", props: { from_bot: "true" } }));
  assert.deepEqual(webhook.calls.map((c) => c.reason), ["mention"]);
});

// ---------- allowed users ----------

test("with an allow-list, only those users are forwarded", async () => {
  const { webhook, gateway } = setup({ env: { ALLOWED_USER_IDS: "u1,u2" } });
  await gateway.onEvent(posted({ id: "a", message: "@assistant hi", user_id: "u1" }));
  await gateway.onEvent(posted({ id: "b", message: "@assistant hi", user_id: "u2" }));
  await gateway.onEvent(posted({ id: "c", message: "@assistant hi", user_id: "u3" }));
  await gateway.onEvent(posted({ id: "d", message: "hi" }, { channel_type: "D", team_id: "" })); // DM from u1
  await gateway.onEvent(posted({ id: "e", message: "hi", user_id: "u3" }, { channel_type: "D", team_id: "" }));
  assert.deepEqual(webhook.calls.map((c) => c.post.id), ["a", "b", "d"]);
});

test("users outside the allow-list are ignored in followed threads, with no reaction", async () => {
  const { client, webhook, gateway } = setup({ env: { ALLOWED_USER_IDS: "u1", ACK_REACTION: "eyes" }, status: 202 });
  await gateway.onEvent(posted({ id: "root", message: "@assistant hi", user_id: "u1" }));
  await gateway.onEvent(posted({ id: "x2", root_id: "root", message: "me too", user_id: "u3" }));
  await gateway.onEvent(posted({ id: "x3", root_id: "root", message: "@assistant me too!", user_id: "u3" }));
  assert.deepEqual(webhook.calls.map((c) => c.post.id), ["root"]);
  assert.deepEqual(client.reactions, [["root", "eyes"]]);
});
