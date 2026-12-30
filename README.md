# Monban: My OSS gate keeper

[MonbanApp](https://github.com/apps/monbanapp) is a GitHub App that reads new issues and pull requests on a maintainer's public repositories before the maintainer does. (*Monban* is Japanese for gatekeeper.)

It checks each one against the [AI policy](AI_POLICY.md) and then does one of three things:

| Verdict | What monban does |
| --- | --- |
| Ready | Assigns the maintainer and leaves a short note for him. |
| Something is missing | Asks the author for it, at most twice, and reads the answer. |
| Outside the policy | Says which part, and leaves it for the maintainer. |

It is an AI and says so in every comment. It never merges or closes anything, it does not review code, and it steps aside for good as soon as the maintainer comments, reviews or is assigned.

If monban commented on something you opened, the [policy](AI_POLICY.md) is the page to read. It is short.

## How it works

This repository is a small [MCP](https://modelcontextprotocol.io) server. It holds the GitHub App's key and offers four tools:

| Tool | What it does |
| --- | --- |
| `list_pending` | Lists the issues and pull requests that need a first-pass check now. |
| `get_item` | Returns one submission as data: its text, the conversation, the diff, the issues it refers to and counted facts about its author. |
| `get_repository_rules_for_item` | Returns the standard for that submission: the general policy and the repository's `monban-rules.md`. |
| `submit_result` | Takes a verdict and a short text, then labels, assigns and comments as monban. |
| `list_recent` | Lists what monban did for you recently, from its audit log. |

The reading and judging is done by the maintainer's own AI agent, which connects on a schedule. The server contains no AI. It does not tell the agent how to judge either: that is written in the plugin's `check` skill, and the server only supplies the material and the maintainer's rules. It decides by fixed rules what needs a check, and it enforces the limits whatever the agent sends: the disclosure footer, at most two comments to an author, no mentions, nothing once the maintainer has stepped in.

- Anyone can sign in with GitHub, and each client has to be approved by the person signing in. What they reach is decided per repository: only public, unarchived repositories the app is installed on and they can write to. A ready item is assigned to whoever ran the check.
- Scheduling happens in the connected AI tool. What monban decided is kept as a hidden marker in its own comment, so it looks again only when the author replies, pushes or edits. PostgreSQL stores the audit log and tracks revocable connections, single-use codes and duplicate submissions. The check never reads the audit log.

## Using it on your own repositories

Choose **Only select repositories** and select public repositories only. Monban skips private and internal repositories and counts only public author activity. Installing the GitHub App does not start anything. You also connect the MCP server to your own AI tool, which does the judging. The plugin does that and walks you through the rest: writing a `monban-rules.md` for your repository, trying one check, and putting the check on a schedule.

**Claude** (desktop app or claude.ai): Customize > Plugins > Add > Add marketplace, enter `YusukeIwaki/monban`, then add the Monban plugin and connect "monban" under its Connectors.

**ChatGPT**: Plugins > Add ZIP file, with `dist/monban-chatgpt.zip`, made by `scripts/plugin-zip.sh`.

The Claude plugin is `plugins/monban` and the ChatGPT one is `plugins/monban-codex`; they are kept apart because each directory refuses the manifests of the other. The Claude one also installs in Claude Code (`/plugin marketplace add YusukeIwaki/monban`).

Then ask it to set up Monban. The plugin has three skills: `setup`, `write-rules` and `check`.

## What it did

Every verdict monban applies is written to an audit log: whose behalf it acted on, the repository, the verdict and the reason, what it did on GitHub and what it wrote. [/tasks](https://monban.up.railway.app/tasks) shows the newest entries to the person they were made for, after a GitHub sign-in. You can disconnect individual clients there. History is limited to your GitHub account ID and public repositories where you still have write access. Entries disappear after 30 days. The server deletes expired rows at startup and hourly while running.

## Changing its behaviour

| To change | Edit |
| --- | --- |
| What is expected of contributors everywhere | [`AI_POLICY.md`](AI_POLICY.md) |
| What one repository adds to that | `monban-rules.md` at the root of that repository, on its default branch |
| Who is notified and how, limits, labels, dry run | [`config.yml`](config.yml) |
| Which repositories are covered | Install or uninstall the app on them |

The server reads these files from its own deployment, so a change takes effect once `main` is redeployed.

Setup and operation, in Japanese: [docs/setup.ja.md](docs/setup.ja.md).

## Development

The server requires a PostgreSQL connection in `DATABASE_URL`. It creates its tables at startup. All replicas must share the same database and signing secret.

Set `MONBAN_TEST_DATABASE_URL` to a separate PostgreSQL test database to run the integration tests. CI runs them against PostgreSQL 17. Without this variable, only tests that do not require a database run.

```bash
bun install
```

```bash
bun test
```

```bash
bun run typecheck
```
