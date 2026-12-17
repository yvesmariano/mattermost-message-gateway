// Decides which Mattermost events become webhook calls, builds the payload
// and posts the synchronous reply, if any. It knows nothing about AI or
// about the bot: it only forwards.
import { randomUUID } from "node:crypto";

export const PAYLOAD_VERSION = 1;

// How many threads to remember as followed (or not). Oldest entries go first.
const THREAD_CACHE_LIMIT = 10_000;

export function createGateway({ client, me, webhook, config, log }) {
  const usernames = new Map([[me.id, me.username]]);
  const mentionSrc = `(^|\\W)@${escapeRe(me.username)}(?![\\w-])`;
  const mentionTest = new RegExp(mentionSrc, "i");
  const mentionStrip = new RegExp(mentionSrc, "gi");
  const forwardAll = config.forwardEvents.includes("*");
  const allowedUsers = new Set(config.allowedUserIds);
  const followThreads = config.followThreads && ["mention", "mention_or_direct"].includes(config.trigger);

  // Thread id -> whether the account takes part in it (was mentioned or has
  // posted). A pending lookup is stored as a promise so concurrent replies in
  // the same thread share one request.
  const threads = new Map();

  function remember(threadId, value) {
    threads.delete(threadId);
    threads.set(threadId, value);
    if (threads.size > THREAD_CACHE_LIMIT) threads.delete(threads.keys().next().value);
  }

  async function isFollowedThread(threadId) {
    let entry = threads.get(threadId);
    if (entry === undefined) {
      // Not seen since startup: look at the thread once and keep the answer.
      entry = client
        .getThread(threadId)
        .then((posts) => posts.some((p) => p.user_id === me.id || mentionTest.test(p.message || "")))
        .catch((err) => {
          log.warn(`Could not load thread ${threadId}: ${err.message}`);
          return null;
        });
      remember(threadId, entry);
      entry.then((result) => {
        if (threads.get(threadId) !== entry) return; // a mention updated it meanwhile
        if (result === null) threads.delete(threadId); // failed: try again next time
        else remember(threadId, result);
      });
    }
    return (await entry) === true;
  }

  function envelope(event) {
    return {
      version: PAYLOAD_VERSION,
      id: randomUUID(),
      event,
      // Same as event. Standard Webhooks receivers route on "type".
      type: event,
      timestamp: Date.now(),
      account: { id: me.id, username: me.username },
    };
  }

  async function usernameOf(userId) {
    if (!usernames.has(userId)) {
      const u = await client.getUser(userId).catch(() => null);
      usernames.set(userId, u?.username || userId);
    }
    return usernames.get(userId);
  }

  async function loadThread(post, threadId) {
    const posts = post.root_id ? await client.getThread(threadId) : [post];
    const out = [];
    for (const p of posts.slice(-config.threadMaxPosts)) {
      out.push({
        id: p.id,
        user_id: p.user_id,
        username: await usernameOf(p.user_id),
        message: p.message || "",
        create_at: p.create_at,
        is_self: p.user_id === me.id,
        type: p.type || "",
      });
    }
    return out;
  }

  async function onEvent(msg) {
    if (!msg?.event) return;
    if (!forwardAll && !config.forwardEvents.includes(msg.event)) return;
    if (msg.event === "posted") return handlePosted(msg);

    // Other events are forwarded as Mattermost sent them, without filters.
    const payload = { ...envelope(msg.event), data: msg.data ?? {}, broadcast: msg.broadcast ?? {} };
    try {
      await webhook.deliver(payload);
    } catch (err) {
      log.error(`Failed to deliver ${msg.event} (${payload.id}): ${err.message}`);
    }
  }

  async function handlePosted(msg) {
    const d = msg.data ?? {};
    const post = parseJson(d.post);
    if (!post?.id) return;

    // The account's own posts mark their thread as followed.
    if (followThreads && post.user_id === me.id) remember(post.root_id || post.id, true);

    if (config.ignoreSelf && post.user_id === me.id) return;
    if (config.ignoreSystemMessages && post.type) return;
    if (config.ignoreBots && (post.props?.from_bot === "true" || post.props?.from_webhook === "true")) return;
    if (config.ignoredUserIds.includes(post.user_id)) return;
    if (allowedUsers.size && !allowedUsers.has(post.user_id)) return;
    if (config.allowedChannelIds.length && !config.allowedChannelIds.includes(post.channel_id)) return;
    // Direct and group messages have no team and skip this filter.
    if (config.allowedTeamIds.length && d.team_id && !config.allowedTeamIds.includes(d.team_id)) return;

    const message = post.message || "";
    const isDirect = d.channel_type === "D";
    const mentioned = parseJson(d.mentions, []).includes(me.id) || mentionTest.test(message);
    const threadId = post.root_id || post.id;
    if (followThreads && mentioned) remember(threadId, true);

    let reason = mentioned ? "mention" : isDirect ? "direct" : "message";
    let triggered = {
      all: true,
      mention: mentioned,
      direct: isDirect,
      mention_or_direct: mentioned || isDirect,
    }[config.trigger];
    // A reply without a mention, in a thread the account already takes part in.
    if (!triggered && followThreads && post.root_id && (await isFollowedThread(post.root_id))) {
      triggered = true;
      reason = "thread";
    }
    if (!triggered) return;

    const replyRootId = config.replyInThread ? threadId : post.root_id || "";
    const text = config.stripMention ? message.replace(mentionStrip, "$1").trim() : message;

    const payload = {
      ...envelope("posted"),
      reason,
      post: {
        id: post.id,
        root_id: post.root_id || "",
        thread_id: threadId,
        channel_id: post.channel_id,
        user_id: post.user_id,
        message,
        text,
        type: post.type || "",
        create_at: post.create_at,
        props: post.props || {},
        file_ids: post.file_ids || [],
        files: (post.metadata?.files || []).map((f) => ({
          id: f.id,
          name: f.name,
          extension: f.extension,
          mime_type: f.mime_type,
          size: f.size,
        })),
      },
      channel: {
        id: post.channel_id,
        type: d.channel_type || "",
        name: d.channel_name || "",
        display_name: d.channel_display_name || "",
        team_id: d.team_id || "",
      },
      sender: {
        id: post.user_id,
        username: (d.sender_name || "").replace(/^@/, ""),
      },
      reply: { channel_id: post.channel_id, root_id: replyRootId },
    };

    if (config.includeThread === "always" || (config.includeThread === "replies" && post.root_id)) {
      try {
        payload.thread = await loadThread(post, threadId);
      } catch (err) {
        log.warn(`Could not load thread ${threadId}: ${err.message}`);
        payload.thread = [];
      }
    }

    log.info(`Forwarding post ${post.id} from @${payload.sender.username || post.user_id} (${payload.reason}) delivery ${payload.id}`);

    let typingTimer;
    if (config.typingIndicator) {
      client.typing(post.channel_id, replyRootId);
      typingTimer = setInterval(() => client.typing(post.channel_id, replyRootId), 4000);
    }

    try {
      const { status, body: response } = await webhook.deliver(payload);
      let replied = false;
      if (config.replyFromResponse && typeof response?.text === "string" && response.text.trim()) {
        await client.createPost({
          channelId: post.channel_id,
          message: response.text,
          rootId: typeof response.root_id === "string" ? response.root_id : replyRootId,
          props: isPlainObject(response.props) ? response.props : undefined,
          fileIds: Array.isArray(response.file_ids) ? response.file_ids : undefined,
        });
        replied = true;
      }
      if (config.ackReaction && shouldAck(config.ackMode, status, replied)) {
        // Mark the message as seen; with a 202 the receiver will reply later.
        await client
          .addReaction(post.id, config.ackReaction)
          .catch((e) => log.warn(`Could not add :${config.ackReaction}: to post ${post.id}: ${e.message}`));
      }
    } catch (err) {
      log.error(`Delivery ${payload.id} failed: ${err.message}`);
      if (config.errorReply) {
        await client
          .createPost({ channelId: post.channel_id, message: config.errorReply, rootId: replyRootId })
          .catch((e) => log.error(`Failed to post ERROR_REPLY: ${e.message}`));
      }
    } finally {
      clearInterval(typingTimer);
    }
  }

  return { onEvent };
}

// ACK_MODE: "accepted" reacts to a 202 that brought no reply, "no_reply" to
// any 2xx that brought no reply (202, 204, 200 without text), "delivered" to
// every successful delivery.
function shouldAck(mode, status, replied) {
  if (mode === "delivered") return true;
  if (mode === "no_reply") return !replied;
  return status === 202 && !replied;
}

function parseJson(value, fallback = null) {
  if (!value) return fallback;
  try {
    const v = JSON.parse(value);
    return Array.isArray(fallback) && !Array.isArray(v) ? fallback : v;
  } catch {
    return fallback;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
