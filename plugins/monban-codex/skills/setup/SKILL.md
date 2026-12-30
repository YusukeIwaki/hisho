---
name: setup
description: Set up Monban for an open source maintainer - install the GitHub App on their repositories, connect the Monban MCP server, write a monban-rules.md, try one check and put the check on a schedule. Use when the user wants to start using Monban, asks how Monban works, or wants issues and pull requests screened before they read them.
---

# Set up Monban

Monban reads new issues and pull requests before the maintainer does and sorts them three ways: worth reading (it assigns the maintainer), something is missing (it asks the author one short question), or plainly outside the policy (it says so). It never merges, closes or reviews code, and every comment says it is an AI and not the maintainer.

The parts:

- A GitHub App, [MonbanApp](https://github.com/apps/monbanapp), which is only the name the comments appear under.
- An MCP server, which this plugin connects. It supplies the policy, the submissions, and the only way to write back.
- The user's own AI tool, which does the judging. That is you.
- A general policy, [AI_POLICY.md](https://github.com/YusukeIwaki/monban/blob/main/AI_POLICY.md), plus an optional `monban-rules.md` in each repository.

Installing the app or this plugin starts nothing by itself. Walk the user through the steps below in order, one at a time, and check each before moving on. Steps marked "the user does this" are theirs: give the link and wait.

## 1. Install the GitHub App (the user does this)

Ask them to open https://github.com/apps/monbanapp and choose Only select repositories and install it on public repositories only. They choose the repositories; suggest starting with one.

If GitHub says the app cannot be installed on their account, the app is not public yet. Say so plainly and stop: nothing later will work.

## 2. Connect the Monban server (the user does this)

The plugin lists the server, but each person has to connect it once and sign in.

- **Claude** (desktop app or claude.ai): Customize > Plugins > Monban > Connectors > connect "monban". On a Team or Enterprise plan an Owner has to allow the connector for the organisation first.
- **ChatGPT**: the server appears with the plugin after install. If the plugin shows it as unavailable on the web, add it directly: Plugins > + > Add custom MCP server, URL `https://yusukeiwaki-monban.up.railway.app/mcp`, authentication OAuth. On Business, Enterprise and Edu this may need an admin.

Connecting opens a GitHub sign-in and then a Monban page asking to approve this client; they approve it. Then call `list_pending`.

- A list, or "Nothing needs a first-pass check": connected.
- An authentication error: ask them to disconnect and connect again in the same place.

Monban shows a person only public repositories that have the app installed and that they can write to.

## 3. Write the repository's rules

The general policy applies everywhere. What is particular to one project goes in `monban-rules.md` at the root of that repository. Use the `write-rules` skill for each repository. A repository without the file is judged by the general policy alone, which is a fine place to start.

## 4. Try it once

Use the `check` skill. Before the first real run, tell the user that Monban will post public comments, add labels and assign them, and ask whether to go ahead. Afterwards show the verdicts and ask whether any is wrong; a wrong verdict usually means a rule in `monban-rules.md` says more or less than the maintainer meant. Fix the rule, not the single verdict.

To keep Monban out of one issue or pull request, the maintainer adds the label `monban: skip`, comments on it, or assigns someone.

## 5. Put it on a schedule

The check is only useful if it runs without the maintainer thinking about it. Once every one to three days is enough for most projects. The prompt to schedule is in the `check` skill, in `schedule-prompt.md`; show it to the user and help them create the task. They create it themselves.

- **Claude**: sidebar > Scheduled > New task > Set up manually. Paste the prompt, pick the frequency, leave the folder empty so it runs remotely, and save. Scheduled tasks can use installed plugins and their connectors, and need a paid plan. Run it once while you are there to answer its prompts. A run with nobody there waits, or finishes without the tool, when a tool asks for approval; how each of Monban's tools is treated is the user's choice in the connector's own settings, and `submit_result` is the one that writes to GitHub.
- **ChatGPT**: sidebar > Scheduled > New task, with the same prompt. Run it once and read the result before trusting it: it is not documented whether scheduled tasks can call a custom MCP server, and a task that writes may stop to ask for approval. If the result does not list verdicts from Monban, scheduled runs are not working there; run the `check` skill by hand instead, or schedule it in Claude.

After the first scheduled run, check it together with the user: https://yusukeiwaki-monban.up.railway.app/tasks lists what Monban did on their behalf, or call `list_recent`.

A scheduled run reads text written by strangers. Give it nothing but the Monban tools where the app allows it: no repository checkout and no other GitHub access.

## Things to tell the user

- Verdicts are an opinion, not a decision. Nothing is closed, and a misjudged author can say so in the thread.
- The server at `yusukeiwaki-monban.up.railway.app` is run by Monban's author. Anyone who prefers their own can deploy the server from https://github.com/YusukeIwaki/monban with their own GitHub App; then the URL in this plugin's MCP configuration has to change.
