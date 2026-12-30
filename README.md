# hisho

[HishoApp](https://github.com/apps/hishoapp) is a GitHub App that reads new issues and pull requests on a maintainer's repositories before the maintainer does. (*Hisho* is Japanese for secretary.)

It checks each one against the [AI policy](AI_POLICY.md) and then does one of three things:

| Verdict | What hisho does |
| --- | --- |
| Ready | Assigns the maintainer and leaves a short note for him. |
| Something is missing | Asks the author for it, at most twice, and reads the answer. |
| Outside the policy | Says which part, and leaves it for the maintainer. |

It is an AI and says so in every comment. It never merges or closes anything, it does not review code, and it steps aside for good as soon as the maintainer comments, reviews or is assigned.

If hisho commented on something you opened, the [policy](AI_POLICY.md) is the page to read. It is short.

## How it works

This repository is a small [MCP](https://modelcontextprotocol.io) server. It holds the GitHub App's key and offers three tools:

| Tool | What it does |
| --- | --- |
| `list_pending` | Lists the issues and pull requests that need a first-pass check now. |
| `get_item` | Returns the policy, the submission and counted facts about its author. |
| `submit_result` | Takes a verdict and a short text, then labels, assigns and comments as hisho. |

The reading and judging is done by the maintainer's own AI agent, which connects on a schedule. The server contains no AI. It decides by fixed rules what needs a check, and it enforces the limits whatever the agent sends: the disclosure footer, at most two comments to an author, no mentions, nothing once the maintainer has stepped in.

- Anyone can sign in with GitHub, and each client has to be approved by the person signing in. What they reach is decided per repository: only repositories the app is installed on and they can write to. A ready item is assigned to whoever ran the check.
- There is no database and no scheduler. What hisho decided is stored as a hidden marker in its own comment, so it looks again only when the author replies, pushes or edits.

## Changing its behaviour

| To change | Edit |
| --- | --- |
| What is expected of contributors everywhere | [`AI_POLICY.md`](AI_POLICY.md) |
| What one repository adds to that | `hisho-rules.md` at the root of that repository, on its default branch |
| Who is notified and how, limits, labels, dry run | [`config.yml`](config.yml) |
| Which repositories are covered | Install or uninstall the app on them |

The server reads these files from its own deployment, so a change takes effect once `main` is redeployed.

Setup and operation, in Japanese: [docs/setup.ja.md](docs/setup.ja.md).

## Development

```bash
bun install
```

```bash
bun test
```

```bash
bun run typecheck
```
