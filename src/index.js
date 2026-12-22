import { loadConfig } from "./config.js";
import { makeLogger } from "./log.js";
import { MattermostClient } from "./mattermost.js";
import { createWebhook } from "./webhook.js";
import { createGateway } from "./gateway.js";
import { createApiServer } from "./http.js";
import { resolveUsernames } from "./users.js";
import { createThreadFormatter } from "./thread.js";

async function main() {
  const config = loadConfig();
  const log = makeLogger(config.logLevel);

  const client = new MattermostClient({
    url: config.mattermostUrl,
    token: config.mattermostToken,
    log,
  });

  const me = await client.getMe();
  log.info(
    `Logged in as @${me.username} (${me.id}); trigger=${config.trigger}; events=${config.forwardEvents.join(",")}; webhook=${new URL(config.webhookUrl).origin}`,
  );

  if (config.allowedUsers.length) {
    const ids = await resolveUsernames(client, config.allowedUsers);
    config.allowedUserIds = [...new Set([...config.allowedUserIds, ...ids])];
  }
  if (config.allowedUserIds.length) {
    const names = config.allowedUsers.map((u) => "@" + u).join(", ");
    log.info(`Only forwarding messages from ${config.allowedUserIds.length} user(s)${names ? `: ${names}` : ""}`);
  }

  const webhook = createWebhook({
    url: config.webhookUrl,
    secret: config.webhookSecret,
    headers: config.webhookHeaders,
    timeoutMs: config.webhookTimeoutMs,
    maxRetries: config.webhookMaxRetries,
    retryDelayMs: config.webhookRetryDelayMs,
    log,
  });

  // One formatter for both, so they share the username cache.
  const formatThread = createThreadFormatter({ client, me });
  const gateway = createGateway({ client, me, webhook, config, log, formatThread });
  client.on("event", (msg) => {
    gateway.onEvent(msg).catch((err) => log.error(err));
  });
  client.connect();

  let server = null;
  if (config.httpPort !== null) {
    server = createApiServer({
      client,
      apiToken: config.apiToken,
      formatThread,
      threadMaxPosts: config.threadMaxPosts,
      maxUploadBytes: config.apiMaxUploadBytes,
      log,
    });
    server.listen(config.httpPort, config.httpHost, () => {
      log.info(`HTTP API listening on http://${config.httpHost}:${server.address().port}`);
    });
  }

  const shutdown = () => {
    log.info("Shutting down...");
    client.close();
    server?.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
