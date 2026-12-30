# AI policy for issues and pull requests

This policy applies to every repository where the [MonbanApp](https://github.com/apps/monbanapp) GitHub App is installed.
A repository may add its own rules on top of it, in a `monban-rules.md` file at its root.

## The idea

These projects are open source in the old sense: people who use a library improve it and talk to each other about it.
That is intellectual work done by humans, and the maintainer does it in limited spare time.

AI tools are welcome when they help a person do that work.
They are not welcome when they do the work in a person's place.
The maintainer does not want to hold conversations with an AI standing in for a contributor,
and does not want to dig through AI output that the person who submitted it has not understood.

## What is expected of you

### 1. You use the library, and the problem is yours

Report a bug or send a fix because it got in your way, or would get in the way of your own work with the library.
Say in a sentence or two what you were doing when you met it: your test suite, your app, the versions, what you saw.

Issues and pull requests that exist because a tool went looking for something to fix are not wanted,
even when the bug is real. The same goes for contributions made in order to have contributed.

### 2. You understand what you submit, and you say it in your own words

Read and test your change before you send it. You should be able to explain why it is correct
and answer the maintainer's questions about it without asking a model first.

The description must tell a human what is wrong and why the change fixes it.
Code with no explanation will not be reviewed.
A long generated description is no substitute: three honest sentences from you are worth more than three screens from a model.
Rough English is fine, and so is Japanese.

### 3. A human answers

Do not let an autonomous agent open issues or pull requests here, and do not let one reply for you.
When someone comments on your issue or pull request, you read it and you answer.
Using a tool to translate or tidy your reply is fine as long as you have read the result and it says what you mean.

### 4. Say how you used AI

If AI tools wrote a meaningful part of the report or the change, say so, and say which parts you are less sure about.
Disclosure does not count against you. An undisclosed generated submission does.

### 5. Keep it small

One problem per issue, one fix per pull request.
For a bug, include the smallest reproduction you can manage and the versions involved.
Do not add refactoring, extra tests or behaviour that the problem does not call for.

## What this policy is not

It is not a ban on AI-assisted work, and it is not a demand for long reports.
Someone who hit a real failure in a Rails test suite and writes four plain lines about it is exactly who these projects are for.
If you are that person, you already meet this policy.

## How it is applied

Monban is an automated assistant, itself an AI, that reads new issues and pull requests before the maintainer does.

- If a submission meets this policy, it hands the submission to the maintainer.
- If something is missing, it asks you for it, once or twice, and reads your answer.
- If a submission is plainly outside this policy, it says so and leaves it for the maintainer to close or pick up.

It never merges or closes anything, it does not review code, and its opinion is not a decision.
It will not argue with you: after two comments it stays silent.
If it has misjudged you, say so plainly in the thread and the maintainer will see it in time.
