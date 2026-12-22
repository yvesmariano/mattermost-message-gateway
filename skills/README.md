# Agent skills

[![skills.sh](https://skills.sh/b/yvesmariano/mattermost-message-gateway)](https://skills.sh/yvesmariano/mattermost-message-gateway)

Three [Agent Skills](https://agentskills.io) that teach an AI coding agent (Claude Code, or any agent that reads `SKILL.md` folders) to work with this gateway. They sit outside `src/` on purpose: the gateway stays AI-agnostic, and the skills only describe how to set it up, how to call it and how to build what goes behind it.

| Skill | Teaches the agent to | Bundled files |
|---|---|---|
| [`mattermost-gateway-setup`](mattermost-gateway-setup/SKILL.md) | Install, configure, deploy and troubleshoot the gateway | `check-setup.mjs` (validates a configuration with the gateway's own `loadConfig`, checks the token and the webhook, hides secrets), `set-env.mjs` (edits `.env`, generates secrets without printing them) |
| [`mattermost-gateway-api`](mattermost-gateway-api/SKILL.md) | Post, reply, edit, stream, read threads, download files, react and show "typing..." through the HTTP API | `gateway-api.mjs` (command-line client for every route), `references/api.md` |
| [`mattermost-gateway-receiver`](mattermost-gateway-receiver/SKILL.md) | Write the service behind `WEBHOOK_URL`: signature check, payload, sync or async replies, deduplication | `assets/receiver.mjs` (zero-dependency template, sync and async), `references/payload.md` |

The scripts need Node.js 20+ and no packages. `check-setup.mjs` runs against a gateway checkout (`--repo`); the other two skills work anywhere, so a receiver can live in a separate project.

## Installing

With the [`skills`](https://skills.sh/yvesmariano/mattermost-message-gateway) CLI, which works with Claude Code, Codex, Cursor and other agents:

```bash
npx skills add yvesmariano/mattermost-message-gateway                                   # pick skills and agents
npx skills add yvesmariano/mattermost-message-gateway --skill mattermost-gateway-api   # just one
npx skills add yvesmariano/mattermost-message-gateway -g                               # for your user, every project
npx skills add yvesmariano/mattermost-message-gateway --list                           # see what is available
```

Or copy or symlink a skill folder to where your agent looks for skills. For Claude Code:

```bash
# for one project
mkdir -p .claude/skills && ln -s "$PWD/skills/mattermost-gateway-api" .claude/skills/
# for every project of your user
mkdir -p ~/.claude/skills && cp -r skills/mattermost-gateway-receiver ~/.claude/skills/
```

The agent loads a skill when a request matches its description, for example "reply in that Mattermost thread saying the deploy is done" or "write a FastAPI receiver for the gateway that calls our model".

## Keeping them current

The skills restate parts of `docs/`; the docs are the source of truth. When you change configuration, the payload or the API, update the matching skill too (see AGENTS.md). `e2e/skills.test.js` runs the bundled scripts and the receiver template against the real gateway, so `npm run test:e2e` catches the code drifting.
