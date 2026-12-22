// User helpers: resolving ALLOWED_USERS at startup, and the user shape the
// HTTP API returns.

// Returns the ids of every username, or throws listing the ones that do not exist.
export async function resolveUsernames(client, usernames) {
  if (!usernames.length) return [];
  const users = await client.getUsersByUsernames(usernames);
  const ids = new Map(users.map((u) => [u.username.toLowerCase(), u.id]));
  const missing = usernames.filter((name) => !ids.has(name));
  if (missing.length) {
    throw new Error(
      `ALLOWED_USERS: user not found: ${missing.map((n) => "@" + n).join(", ")}. ` +
        "Check the spelling, and that the account can see these users.",
    );
  }
  return usernames.map((name) => ids.get(name));
}

// The fields of a Mattermost user the HTTP API returns. The raw object can
// carry the email address and authentication details, so nothing else is
// passed on.
export function publicUser(u) {
  const fullName = [u.first_name, u.last_name].filter(Boolean).join(" ");
  return {
    id: u.id,
    username: u.username,
    first_name: u.first_name || "",
    last_name: u.last_name || "",
    nickname: u.nickname || "",
    display_name: fullName || u.nickname || u.username,
    is_bot: Boolean(u.is_bot),
    deactivated: Boolean(u.delete_at),
    locale: u.locale || "",
  };
}
