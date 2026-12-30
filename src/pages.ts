import { page } from "./auth.ts";

const UPDATED = "30 December 2026";
const CONTACT = `<a href="https://github.com/YusukeIwaki/hisho/issues">github.com/YusukeIwaki/hisho/issues</a>`;

const PRIVACY = `
<p>Last updated: ${UPDATED}</p>
<p>Hisho is a service run by Yusuke Iwaki. It lets an AI tool you connect do a first-pass check of issues and pull requests on GitHub repositories you maintain. This page says what it handles and what it keeps.</p>

<h2>What Hisho receives</h2>
<ul>
<li><strong>Your GitHub account ID and login.</strong> When you sign in, GitHub tells Hisho which account you are. Hisho asks GitHub for nothing else about you and does not keep the token GitHub issues during sign-in.</li>
<li><strong>Content of your repositories' issues and pull requests.</strong> For public repositories where you installed the HishoApp GitHub App, Hisho reads open issues and pull requests, their comments, diffs, and public facts about their authors, and passes them to the AI tool you connected so that it can judge them. It also reads the repository's <code>hisho-rules.md</code>.</li>
<li><strong>Verdicts from your AI tool.</strong> The verdict, a short reason, and the text to post.</li>
</ul>

<h2>What Hisho keeps</h2>
<ul>
<li><strong>An audit log, for 30 days.</strong> Each verdict records the GitHub account ID, repository ID and login it was applied for, the repository, the issue or pull request number, title and author, the verdict and its reason, what was done on GitHub, and the comment posted. Hisho stores the log in PostgreSQL and shows it only to that account while it can still write to the public repository. Entries are hidden after 30 days. The server deletes expired rows at startup and hourly while running.</li>
<li><strong>Server logs</strong> kept by the hosting provider for a limited time, which can include the same items.</li>
<li><strong>Client connections.</strong> Hisho stores your GitHub ID, client name and identifiers, renewal counter and expiry in PostgreSQL. Connections expire after 30 days without renewal. Hisho also stores temporary identifiers and hashes to prevent repeated requests. Tokens stay in your AI tool or browser.</li>
</ul>

<h2>What is made public</h2>
<p>Comments, labels and assignments that Hisho makes appear on GitHub under the name of the HishoApp GitHub App, visible to anyone who can see the repository. A hidden marker in those comments records the verdict and when it was made.</p>

<h2>Who else handles the data</h2>
<ul>
<li><strong>GitHub</strong>, which Hisho reads from and writes to.</li>
<li><strong>Railway</strong>, which hosts the server and the audit log.</li>
<li><strong>The AI tool you connect</strong>, such as Claude or ChatGPT. It receives the issue and pull request content, under your own agreement with its provider.</li>
</ul>
<p>Hisho does not sell data, show advertising, or use data to train models.</p>

<h2>Your choices</h2>
<p>Uninstall the GitHub App from a repository and Hisho can no longer read or write there. Use <a href="/tasks">Disconnect</a> to revoke a connection. To have audit log entries about you removed before they expire, open an issue at ${CONTACT}.</p>

<h2>Changes and contact</h2>
<p>Changes to this page appear here with a new date. Questions: ${CONTACT}.</p>`;

const TERMS = `
<p>Last updated: ${UPDATED}</p>
<p>These terms cover the Hisho service run by Yusuke Iwaki: the HishoApp GitHub App, the server it talks to, and the plugin that connects them to an AI tool. By using Hisho you agree to them.</p>

<h2>What Hisho does</h2>
<p>Hisho gives an AI tool that you connect a way to read new issues and pull requests on repositories you maintain and to label them, assign you, and post short comments under the name of the HishoApp GitHub App. It does not merge, close or review code. The judging is done by your AI tool, not by Hisho.</p>

<h2>Your responsibilities</h2>
<ul>
<li>Use Hisho only on repositories you are allowed to maintain.</li>
<li>You decide which repositories it covers and when it runs. What it posts there is posted on your behalf, and you are responsible for it. Verdicts are an opinion; decisions about a contribution remain yours.</li>
<li>Do not use Hisho to harass contributors, to post content unrelated to screening issues and pull requests, or to get around GitHub's terms or rate limits.</li>
<li>Your use of GitHub and of your AI tool is under your agreements with their providers.</li>
</ul>

<h2>No warranty</h2>
<p>Hisho is provided free of charge, as is, with no warranty of any kind. It can misjudge a submission, miss one, or be unavailable. It may be changed or shut down at any time.</p>

<h2>Liability</h2>
<p>To the extent the law allows, Yusuke Iwaki is not liable for any damage arising from the use of Hisho or from being unable to use it.</p>

<h2>Ending use</h2>
<p>You can stop at any time by uninstalling the GitHub App and disconnecting Hisho from your AI tool. Access may be withdrawn from anyone who misuses the service.</p>

<h2>Changes and contact</h2>
<p>Changes to these terms appear here with a new date. Questions: <a href="https://github.com/YusukeIwaki/hisho/issues">github.com/YusukeIwaki/hisho/issues</a>.</p>`;

/** The pages a public listing has to link to. Returns null for any other path. */
export function staticPage(pathname: string): Response | null {
  if (pathname === "/privacy" || pathname === "/privacy/") return page("Hisho privacy policy", PRIVACY, 200, "44rem");
  if (pathname === "/terms" || pathname === "/terms/") return page("Hisho terms of service", TERMS, 200, "44rem");
  return null;
}
