// The shape of the posts in `thread`, shared by the webhook payload and the
// HTTP API.

// Returns a function that turns Mattermost posts into `thread` entries.
export function createThreadFormatter({ client, me }) {
  const usernames = new Map([[me.id, me.username]]);

  async function usernameOf(userId) {
    if (!usernames.has(userId)) {
      const u = await client.getUser(userId).catch(() => null);
      usernames.set(userId, u?.username || userId);
    }
    return usernames.get(userId);
  }

  return async function formatThread(posts) {
    const out = [];
    for (const p of posts) {
      out.push({
        id: p.id,
        user_id: p.user_id,
        username: await usernameOf(p.user_id),
        message: p.message || "",
        create_at: p.create_at,
        is_self: p.user_id === me.id,
        type: p.type || "",
        file_ids: p.file_ids || [],
        files: formatFiles(p),
      });
    }
    return out;
  };
}

// Attachment metadata of a post, as in `post.files` and `thread[].files`.
export function formatFiles(post) {
  return (post.metadata?.files || []).map(formatFile);
}

// One Mattermost file info, in the shape of `post.files` entries.
export function formatFile(f) {
  return {
    id: f.id,
    name: f.name,
    extension: f.extension,
    mime_type: f.mime_type,
    size: f.size,
  };
}

// At most `max` posts of a chronological thread: the root and the most recent
// replies.
export function keepRootAndLatest(posts, max) {
  if (posts.length <= max) return posts;
  return [posts[0], ...posts.slice(posts.length - (max - 1))];
}
