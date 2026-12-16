// Mattermost emoji names: "eyes", "+1", "white_check_mark", "my-custom_emoji".
// Accepts the name with or without surrounding colons (":eyes:").
const EMOJI_NAME = /^[a-z0-9_+-]{1,64}$/;

export function normalizeEmojiName(value) {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/^:(.*):$/, "$1").toLowerCase();
  return EMOJI_NAME.test(name) ? name : null;
}
