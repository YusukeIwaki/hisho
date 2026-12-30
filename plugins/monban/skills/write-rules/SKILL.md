---
name: write-rules
description: Write or revise monban-rules.md, the file in a repository's root that tells Monban what this particular project accepts. Use when the user wants to create, change or test their Monban rules, or when a Monban verdict was wrong and the rules need adjusting.
---

# Write monban-rules.md

Monban applies a general policy to every repository: [AI_POLICY.md](https://github.com/YusukeIwaki/monban/blob/main/AI_POLICY.md). Read it first. `monban-rules.md` holds only what is particular to this project, and wins where the two disagree. Monban reads it from the root of the default branch on every check, so a merged change takes effect at once and a pull request cannot change the rules it is judged by.

The file is public and contributors will read it. It is the maintainer's voice, so the maintainer decides every line. Your job is to find out what they actually do, write that down plainly, and show them where it would lead.

Confirm the repository is public before reading it. Stop if visibility is unknown, internal or private.

## 1. Learn the project before asking anything

- Read the README, CONTRIBUTING and any existing AI or contribution policy. Do not repeat or contradict a policy the project already has; refer to it.
- Look at the last twenty or so closed pull requests and issues from outside contributors: which were merged, which were closed unmerged, and what the maintainer said. What they did tells you more than what they would say if asked.

## 2. Ask the maintainer a few questions

Ask only what the history did not answer, a few at a time. Useful ones:

- What is this project for, and who is it for? One sentence each.
- Is there something it must stay faithful to: an upstream project, a specification, another implementation?
- What do you turn down even when it is well made?
- What do you take without asking questions?
- Which jobs do you keep for yourself, such as releases or version bumps?
- Which change that looked harmless caused you trouble?

## 3. Draft

Keep it under about fifteen lines: one or two sentences on what the project is, then a short list. Each rule is one sentence a stranger can apply to their own pull request.

Mistakes that have come up in practice:

- **Rules that say more than the maintainer means.** "CI fixes from outsiders are not wanted" turned away small fixes the maintainer was glad to get. If they sometimes accept a thing, the rule must leave room for it.
- **Measuring a change by its size.** What matters is what it can break. A few lines in the transport or the threading reach every user; a long port of upstream tests may reach nobody. Say what "small" means for this project in those terms.
- **Asking everyone for proof of use.** Say when a record of real use is needed and when it is not. A faithful port of something upstream already has, agreed in an issue first, needed none.
- **Restating the general policy.** It already applies.
- **Rules about tone or effort.** Monban cannot judge them, and contributors cannot check themselves against them.

## 4. Test against the past

Before anything is committed, take three to five past pull requests the maintainer remembers, some they were glad to merge and some they closed, and say what verdict the draft gives each one and which rule decided it. A good contribution that would have been stopped, or noise that would have passed, means a rule is wrong. Change the rule and test again. This step finds most problems; do not skip it.

## 5. Put it in the repository

Write the file as `monban-rules.md` at the repository root and open a pull request for the maintainer to read and merge. Do not push to the default branch. Start the file with one line saying what it is and linking the general policy, for contributors who arrive at it cold.

## Revising after a wrong verdict

Find the rule that produced the verdict, or the gap where a rule is missing. Ask the maintainer what they would have wanted and why, change that one rule, and run step 4 again with the case that went wrong added to the list.
