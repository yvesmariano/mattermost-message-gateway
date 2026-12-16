// Turns the ALLOWED_USERS usernames into user ids, once, at startup.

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
