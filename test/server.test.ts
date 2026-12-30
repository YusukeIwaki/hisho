import type { State } from "../src/state.ts";
import { MemoryState, MemoryAuditLog } from "./memory-state.ts";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Auth } from "../src/auth.ts";
import { Config } from "../src/config.ts";
import { Desk, type Installations } from "../src/desk.ts";
import { createHandler } from "../src/server.ts";
import { Signer } from "../src/signed.ts";
import type { AuditLog } from "../src/audit.ts";
import { BOT, issue, maintainerComment } from "./helpers.ts";

const BASE = "https://monban.test";
const REDIRECT = "https://chatgpt.com/connector/callback";
const VERIFIER = "a-code-verifier-that-is-long-enough-to-be-valid-1234567890";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const settings = Bun.YAML.parse(readFileSync("config.yml", "utf8")) as Record<string, unknown>;

/** A stand-in for GitHub holding one open issue. It records everything written to it. */
function fakeGitHub(comments: any[] = [], rules: string | null = null, permission = "admin", id = 1) {
  const repository = { id: 10, full_name: "o/r", private: false, visibility: "public", archived: false };
  const collaborator = { permission, user: { id } };
  const current = issue() as any;
  const queries: string[] = [];
  const failures = new Set<string>();
  const written: { method: string; path: string; body?: any }[] = [];
  const read = async (path: string, params?: any, accept?: string) => {
    if (accept === "application/vnd.github.diff") return "sample diff";
    if (path === "/repos/o/r") return repository;
    if (path.endsWith("/reviews") || path.endsWith("/files")) return [];
    if (path.endsWith("/pulls/1")) return { head: { sha: current.sha } };
    if (path.endsWith("/permission")) return collaborator;
    if (path.endsWith("/comments")) return comments;
    if (path.startsWith("/search/issues")) {
      queries.push(params.q);
      return { total_count: 0, items: [] };
    }
    if (path.startsWith("/users/")) return { created_at: "2020-01-01T00:00:00Z" };
    if (path.endsWith("/issues")) return [current];
    return current;
  };
  const write = (method: string) => async (path: string, body?: any) => {
    if (failures.has(path.split("/").pop()!)) throw new Error("offline");
    written.push({ method, path, body });
  };
  return { written, repository, collaborator, current, queries, comments, failures, file: async () => rules, get: read, list: read, post: write("POST"), patch: write("PATCH"), delete: write("DELETE") };
}

function setUp(options: { dryRun?: boolean; signedInAs?: string; id?: number; state?: State; comments?: any[]; rules?: string; permission?: string; audit?: AuditLog; reviewerPassword?: string; reviewerRepo?: string } = {}) {
  const config = new Config({ ...settings, dry_run: options.dryRun ?? true, reviewer_repo: options.reviewerRepo ?? "o/r" });
  const id = options.id ?? (options.signedInAs ? 2 : 1);
  const github = fakeGitHub(options.comments, options.rules ?? null, options.permission, id);
  const signer = new Signer("s".repeat(40));
  const state = options.state ?? new MemoryState();
  const installations = {
    botLogin: async () => BOT,
    repositories: async () => [{ repo: "o/r", github }],
    forRepo: async () => github,
  } as unknown as Installations;
  const auth = new Auth(config, signer, {
    publicUrl: BASE, githubClientId: "gh-client", githubClientSecret: "gh-secret",
    identify: async () => ({ id, login: options.signedInAs ?? "YusukeIwaki" }),
    reviewerPassword: options.reviewerPassword,
  }, state);
  const handle = createHandler(auth, new Desk(config, installations, signer, state, options.audit ?? new MemoryAuditLog()));
  const send = (path: string, init?: RequestInit) => handle(new Request(`${BASE}${path}`, init));
  const form = (fields: Record<string, string>): RequestInit => ({ method: "POST", body: new URLSearchParams(fields) });
  return { github, send, form, connectCookie: "" };
}

type Site = ReturnType<typeof setUp>;

async function register(site: Site, redirectUri = REDIRECT) {
  return site.send("/oauth/register", { method: "POST", body: JSON.stringify({ client_name: "Codex", redirect_uris: [redirectUri] }) });
}

/** Walks the sign-in as far as the page GitHub sends the browser back to. */
async function signIn(site: Site, clientId: string, sameBrowser = true) {
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "client-state", code_challenge: CHALLENGE, code_challenge_method: "S256" });
  const toGitHub = await site.send(`/oauth/authorize?${query}`);
  const state = new URL(toGitHub.headers.get("location")!).searchParams.get("state")!;
  site.connectCookie = toGitHub.headers.getSetCookie()[0]!.split(";")[0]!;
  return site.send(`/oauth/github/callback?${new URLSearchParams({ code: "from-github", state })}`, {
    headers: { cookie: sameBrowser ? site.connectCookie : "" },
  });
}

/** Presses the approve button and returns the code the client is given. */
async function approve(site: Site, consentPage: Response) {
  const consent = (await consentPage.text()).match(/name="consent" value="([^"]+)"/)![1]!;
  const back = new URL((await site.send("/oauth/approve", { ...site.form({ consent }), headers: { cookie: site.connectCookie } })).headers.get("location")!);
  return { code: back.searchParams.get("code")!, state: back.searchParams.get("state"), host: back.host };
}

async function connect(site: Site) {
  const { client_id: clientId } = await (await register(site)).json() as { client_id: string };
  const { code } = await approve(site, await signIn(site, clientId));
  const tokens = await site.send("/oauth/token", site.form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER }));
  return { clientId, code, ...(await tokens.json() as { access_token: string; refresh_token: string }) };
}

async function mcp(site: Site, token: string, method: string, params: unknown = {}) {
  const response = await site.send("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await response.json() as { result: any }).result;
}

const callTool = async (site: Site, token: string, name: string, args: unknown = {}) =>
  (await mcp(site, token, "tools/call", { name, arguments: args })).content[0].text as string;

async function getTicket(site: Site, token: string) {
  const briefing = await callTool(site, token, "get_item", { repo: "o/r", number: 1 });
  return briefing.match(/^Ticket: (.+)$/m)![1]!;
}

describe("connecting", () => {
  test("without a token the MCP endpoint points to the sign-in", async () => {
    const response = await setUp().send("/mcp", { method: "POST" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
  });

  test("a maintainer can sign in and reach the tools", async () => {
    const site = setUp();
    const { access_token: token } = await connect(site);
    const tools = (await mcp(site, token, "tools/list")).tools.map((tool: any) => tool.name);
    expect(tools).toEqual(["list_pending", "list_recent", "get_item", "get_repository_rules_for_item", "submit_result"]);
  });

  test("the client gets its own state back with the code", async () => {
    const site = setUp();
    const { client_id: clientId } = await (await register(site)).json() as { client_id: string };
    const back = await approve(site, await signIn(site, clientId));
    expect([back.host, back.state]).toEqual(["chatgpt.com", "client-state"]);
  });

  test("a refresh token gives a new access token", async () => {
    const site = setUp();
    const { clientId, refresh_token: refreshToken } = await connect(site);
    const renewed = await (await site.send("/oauth/token", site.form({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken }))).json() as { access_token: string };
    expect((await mcp(site, renewed.access_token, "tools/list")).tools).toHaveLength(5);
  });
});

describe("the plugin", () => {
  test("the prompt for an unattended run says how to judge, word for word as the skill does", () => {
    const read = (name: string) => readFileSync(`plugins/monban/skills/check/${name}`, "utf8");
    const judging = read("judging.md").split("\n").slice(1).join("\n").trim();
    expect(read("schedule-prompt.md")).toContain(judging);
  });

  test("carries the same skills for Claude and for ChatGPT", () => {
    const diff = Bun.spawnSync(["diff", "-r", "plugins/monban/skills", "plugins/monban-codex/skills"]);
    expect(diff.stdout.toString()).toBe("");
    expect(diff.exitCode).toBe(0);
  });
});

describe("the public pages", () => {
  test.each(["/privacy", "/terms"])("%s is readable without signing in", async (path) => {
    const response = await setUp().send(path);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Last updated");
  });
});

describe("what monban did recently", () => {
  const cookies = (response: Response) => response.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
  const ask = { repo: "o/r", number: 1, verdict: "needs_author", reason: "No account of their own use.", message_to_author: "How did you run into this?", note_for_maintainer: "" };

  async function browserSignIn(site: Site) {
    const toGitHub = await site.send("/tasks");
    const state = new URL(toGitHub.headers.get("location")!).searchParams.get("state")!;
    return site.send(`/oauth/github/callback?${new URLSearchParams({ code: "from-github", state })}`, { headers: { cookie: cookies(toGitHub) } });
  }

  /** Has monban apply one verdict for whoever is signed in, then opens the tasks page as them. */
  async function tasksAfterOneVerdict(site: Site) {
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { ...ask, ticket: await getTicket(site, token) });
    const back = await browserSignIn(site);
    return { token, back, text: await (await site.send("/tasks", { headers: { cookie: cookies(back) } })).text() };
  }

  test("only the owner can disconnect a grant on the tasks page", async () => {
    const state = new MemoryState();
    const site = setUp({ state });
    const { token, back, text } = await tasksAfterOneVerdict(site);
    const ticket = text.match(/name="ticket" value="([^"]+)"/)![1]!;
    const disconnect = (s: Site, cookie: string) => s.send("/disconnect", { ...s.form({ ticket }), headers: { cookie } });
    const other = setUp({ state, id: 42 });
    expect((await disconnect(other, cookies(await browserSignIn(other)))).status).toBe(403);
    expect((await mcp(site, token, "tools/list")).tools).toHaveLength(5);
    expect((await disconnect(site, cookies(back))).status).toBe(303);
    expect((await site.send("/mcp", { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);
  });

  test("the browser hides history after the repository becomes private", async () => {
    const site = setUp();
    const { back } = await tasksAfterOneVerdict(site);
    site.github.repository.visibility = "private";
    const page = await site.send("/tasks", { headers: { cookie: cookies(back) } });
    expect(await page.text()).not.toContain("How did you run into this?");
  });

  test("the tasks page sends a visitor to GitHub first", async () => {
    const response = await setUp().send("/tasks");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toStartWith("https://github.com/login/oauth/authorize");
  });

  test("a verdict is written down with who it was for, why, and what was done", async () => {
    const audit = new MemoryAuditLog();
    const site = setUp({ dryRun: false, audit });
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { ...ask, ticket: await getTicket(site, token) });

    const [entry] = await audit.recent(1);
    expect(entry).toMatchObject({
      actor: "YusukeIwaki", repo: "o/r", number: 1, kind: "issue", author: "someone", verdict: "needs_author",
      reason: "No account of their own use.", comment: "How did you run into this?", dryRun: false,
      actions: ['added label "monban: waiting for author"', "posted a comment"],
    });
  });

  test("a dry run is written down as one", async () => {
    const audit = new MemoryAuditLog();
    const site = setUp({ dryRun: true, audit });
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { ...ask, ticket: await getTicket(site, token) });
    expect((await audit.recent(1))[0]!.dryRun).toBe(true);
  });

  test("after signing in, the page shows it after confirming repository access", async () => {
    const site = setUp({ dryRun: false });
    const { back, text } = await tasksAfterOneVerdict(site);
    expect(back.headers.get("location")).toBe("/tasks");
    expect(text).toContain("Asked the author");
    expect(text).toContain("No account of their own use.");
    expect(text).toContain("How did you run into this?");
    expect(text).not.toContain("monban:v1");
  });

  test("nobody is shown what monban did for someone else", async () => {
    const audit = new MemoryAuditLog();
    await tasksAfterOneVerdict(setUp({ dryRun: false, audit }));
    const other = setUp({ signedInAs: "someone-else", audit });
    const text = await (await other.send("/tasks", { headers: { cookie: cookies(await browserSignIn(other)) } })).text();
    expect(text).toContain("Nothing yet.");
    expect(text).not.toContain("How did you run into this?");
  });

  test("a verdict still goes through when the log cannot be reached", async () => {
    const broken = { record: async () => { throw new Error("down"); }, recent: async () => [] };
    const site = setUp({ dryRun: false, audit: broken });
    const { access_token: token } = await connect(site);
    expect(await callTool(site, token, "submit_result", { ...ask, ticket: await getTicket(site, token) })).toStartWith("Done on o/r#1");
  });

  test("a sign-in started in another browser cannot be finished here", async () => {
    const site = setUp();
    const state = new URL((await site.send("/tasks")).headers.get("location")!).searchParams.get("state")!;
    const back = await site.send(`/oauth/github/callback?${new URLSearchParams({ code: "from-github", state })}`);
    expect(back.status).toBe(400);
    expect(back.headers.getSetCookie()).toEqual([]);
  });

  test("an MCP token is not a browser session", async () => {
    const site = setUp();
    const { access_token: token } = await connect(site);
    expect((await site.send("/tasks", { headers: { cookie: `monban_session=${token}` } })).status).toBe(302);
  });

  test("list_recent tells an agent the same", async () => {
    const site = setUp({ dryRun: false });
    const { token } = await tasksAfterOneVerdict(site);
    const text = await callTool(site, token, "list_recent");
    expect(text).toContain("o/r #1 (issue by someone): needs_author");
    expect(text).toContain("why: No account of their own use.");
    expect(text).toContain("wrote: How did you run into this?");
  });
});

describe("keeping everyone else out", () => {
  test("someone without write access to a repository sees nothing of it", async () => {
    const site = setUp({ signedInAs: "someone-else", permission: "read" });
    const { access_token: token } = await connect(site);
    expect(await callTool(site, token, "list_pending")).toBe("Nothing needs a first-pass check.");
    expect(await callTool(site, token, "get_item", { repo: "o/r", number: 1 })).toStartWith("Not found.");
  });

  test("someone without write access cannot have monban write there", async () => {
    const site = setUp({ dryRun: false, signedInAs: "someone-else", permission: "read" });
    const { access_token: token } = await connect(site);
    const answer = await callTool(site, token, "submit_result", { repo: "o/r", number: 1, ticket: new Date().toISOString(), verdict: "ready", reason: "r", message_to_author: "", note_for_maintainer: "Looks real." });
    expect(answer).toStartWith("Not found.");
    expect(site.github.written).toEqual([]);
  });

  test("a ready item is assigned to the maintainer who ran the check", async () => {
    const site = setUp({ dryRun: false, signedInAs: "co-maintainer", permission: "write" });
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { repo: "o/r", number: 1, ticket: await getTicket(site, token), verdict: "ready", reason: "r", message_to_author: "", note_for_maintainer: "Looks real." });
    expect(site.github.written.find((call) => call.path.endsWith("/assignees"))?.body).toEqual({ assignees: ["co-maintainer"] });
  });

  test("signing in alone issues nothing: the person must press approve", async () => {
    const site = setUp();
    const { client_id: clientId } = await (await register(site)).json() as { client_id: string };
    const response = await signIn(site, clientId);
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });

  test("a client that would send the code to an unlisted host cannot register", async () => {
    const response = await register(setUp(), "https://evil.example/callback");
    expect(response.status).toBe(400);
  });

  test("a client cannot ask for the code to go somewhere it did not register", async () => {
    const site = setUp();
    const { client_id: clientId } = await (await register(site)).json() as { client_id: string };
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://chatgpt.com/elsewhere", code_challenge: CHALLENGE, code_challenge_method: "S256" });
    expect((await site.send(`/oauth/authorize?${query}`)).status).toBe(400);
  });

  test("a code is useless without the verifier it was requested with", async () => {
    const site = setUp();
    const { clientId, code } = await connect(site);
    const response = await site.send("/oauth/token", site.form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: "some-other-verifier" }));
    expect(response.status).toBe(400);
  });

  test("a code is useless to a different client", async () => {
    const site = setUp();
    const { code } = await connect(site);
    const response = await site.send("/oauth/token", site.form({ grant_type: "authorization_code", code, client_id: "another-client", redirect_uri: REDIRECT, code_verifier: VERIFIER }));
    expect(response.status).toBe(400);
  });

  test("a token signed with another secret is refused", async () => {
    const forged = new Signer("x".repeat(40)).sign("access", { sub: "YusukeIwaki" }, 3600);
    const response = await setUp().send("/mcp", { method: "POST", headers: { Authorization: `Bearer ${forged}` } });
    expect(response.status).toBe(401);
  });

  test("a refresh token cannot be used as an access token", async () => {
    const site = setUp();
    const { clientId, refresh_token: refreshToken } = await connect(site);
    const response = await site.send("/mcp", { method: "POST", headers: { Authorization: `Bearer ${refreshToken}` } });
    expect(response.status).toBe(401);
  });
});

describe("the tools", () => {
  const submission = { repo: "o/r", number: 1, verdict: "needs_author", reason: "unclear", message_to_author: "How did you run into this?", note_for_maintainer: "" };
  const ticketFrom = (briefing: string) => briefing.match(/^Ticket: (.+)$/m)![1]!;

  test("list_pending names the item that needs a check", async () => {
    const site = setUp();
    const { access_token: token } = await connect(site);
    expect(await callTool(site, token, "list_pending")).toContain("o/r #1 (issue by someone): Crash [not checked yet]");
  });

  test("list_pending says so when there is nothing to do", async () => {
    const site = setUp({ comments: [maintainerComment("On it.")] });
    const { access_token: token } = await connect(site);
    expect(await callTool(site, token, "list_pending")).toBe("Nothing needs a first-pass check.");
  });

  test("get_item returns the submission and no word on how to judge it", async () => {
    const site = setUp({ rules: "Only bug fixes are taken." });
    const { access_token: token } = await connect(site);
    const material = await callTool(site, token, "get_item", { repo: "o/r", number: 1 });
    expect(material).toStartWith("Ticket: ");
    expect(material).toContain("<description>\nIt crashes\n</description>");
    expect(material).not.toContain("A human answers");
    expect(material).not.toContain("Only bug fixes are taken.");
    expect(material).not.toMatch(/You are|verdict|submit_result/);
  });

  test("get_item brings along the issue a description points at, closing it or not", async () => {
    const site = setUp();
    site.github.current.body = "Grew out of #7, see also https://github.com/o/r/issues/8 and https://github.com/other/repo/issues/9.";
    const { access_token: token } = await connect(site);
    const material = await callTool(site, token, "get_item", { repo: "o/r", number: 1 });
    expect(material).toContain('<referenced_issue>\nIssue #7 "Crash"');
    expect(material).toContain('<referenced_issue>\nIssue #8 "Crash"');
    expect(material).not.toContain("#9");
  });

  test("get_repository_rules_for_item returns the general policy", async () => {
    const site = setUp();
    const { access_token: token } = await connect(site);
    const rules = await callTool(site, token, "get_repository_rules_for_item", { repo: "o/r", number: 1 });
    expect(rules).toContain("A human answers");
    expect(rules).toContain("o/r has no monban-rules.md");
  });

  test("get_repository_rules_for_item adds the repository's monban-rules.md", async () => {
    const site = setUp({ rules: "Only bug fixes are taken." });
    const { access_token: token } = await connect(site);
    expect(await callTool(site, token, "get_repository_rules_for_item", { repo: "o/r", number: 1 })).toContain('<repository_rules file="monban-rules.md" repository="o/r">\nOnly bug fixes are taken.');
  });

  test("the rules of a repository are shown only to someone who can write to it", async () => {
    const site = setUp({ permission: "read", rules: "Only bug fixes are taken." });
    const { access_token: token } = await connect(site);
    expect(await callTool(site, token, "get_repository_rules_for_item", { repo: "o/r", number: 1 })).toStartWith("Not found.");
  });

  test("in a dry run submit_result shows the comment and writes nothing", async () => {
    const site = setUp({ dryRun: true });
    const { access_token: token } = await connect(site);
    const ticket = ticketFrom(await callTool(site, token, "get_item", { repo: "o/r", number: 1 }));
    const result = await callTool(site, token, "submit_result", { ...submission, ticket });
    expect(result).toContain("Dry run: nothing was written.");
    expect(result).toContain("How did you run into this?");
    expect(site.github.written).toEqual([]);
  });

  test("outside a dry run submit_result labels the item and posts the comment", async () => {
    const site = setUp({ dryRun: false });
    const { access_token: token } = await connect(site);
    const ticket = ticketFrom(await callTool(site, token, "get_item", { repo: "o/r", number: 1 }));
    await callTool(site, token, "submit_result", { ...submission, ticket });
    expect(site.github.written.map((write) => `${write.method} ${write.path}`)).toEqual(["POST /repos/o/r/issues/1/labels", "POST /repos/o/r/issues/1/comments"]);
    expect(site.github.written[1]!.body.body).toContain("How did you run into this?");
  });

  test("submit_result does nothing once a maintainer has stepped in", async () => {
    const site = setUp({ dryRun: false, comments: [maintainerComment("On it.")] });
    const { access_token: token } = await connect(site);
    const result = await callTool(site, token, "submit_result", { ...submission, ticket: new Date().toISOString() });
    expect(result).toContain("no longer needs a check");
    expect(site.github.written).toEqual([]);
  });

  test("submit_result refuses a verdict that says nothing to the author", async () => {
    const site = setUp({ dryRun: false });
    const { access_token: token } = await connect(site);
    const result = await callTool(site, token, "submit_result", { ...submission, message_to_author: " ", ticket: new Date().toISOString() });
    expect(result).toContain("message_to_author is required");
    expect(site.github.written).toEqual([]);
  });
});

describe("public repositories and signed decisions", () => {
  const ask = { repo: "o/r", number: 1, verdict: "needs_author", reason: "unclear", message_to_author: "Which version?", note_for_maintainer: "" };

  test.each(["private", "internal", "unknown", "archived", "renamed", "permission", "identity"])(
    "%s change blocks listing, direct reads and submission", async change => {
      const site = setUp({ dryRun: false, signedInAs: "o" });
      const { access_token: token } = await connect(site);
      const ticket = await getTicket(site, token);
      const { repository, collaborator } = site.github;
      if (change === "permission") collaborator.permission = "read";
      else if (change === "identity") collaborator.user.id++;
      else if (change === "archived") repository.archived = true;
      else if (change === "renamed") repository.full_name = "other/r";
      else if (change === "private") repository.private = true;
      else repository.visibility = change;
      expect(await callTool(site, token, "list_pending")).toStartWith("Nothing");
      expect(await callTool(site, token, "get_item", { repo: "o/r", number: 1 })).toStartWith("Not found");
      expect(await callTool(site, token, "submit_result", { ...ask, ticket })).toStartWith("Not found");
      expect(site.github.written).toEqual([]);
      expect(site.github.queries).toHaveLength(4);
    });

  test("every author search is restricted to public repositories", async () => {
    const site = setUp();
    await getTicket(site, (await connect(site)).access_token);
    expect(site.github.queries).toHaveLength(4);
    for (const q of site.github.queries) expect(q).toStartWith("is:public ");
  });

  test("history follows numeric user and repository IDs and current permissions", async () => {
    const audit = new MemoryAuditLog();
    const site = setUp({ audit });
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { ...ask, ticket: await getTicket(site, token) });
    const history = async (s: Site) => callTool(s, (await connect(s)).access_token, "list_recent");
    expect(await history(setUp({ audit, id: 2 }))).not.toContain("Which version?");
    expect(await history(setUp({ audit, id: 1, signedInAs: "new-name" }))).toContain("Which version?");
    site.github.repository.private = true;
    expect(await history(site)).not.toContain("Which version?");
    site.github.repository.private = false;
    site.github.collaborator.permission = "read";
    expect(await history(site)).not.toContain("Which version?");
    site.github.collaborator.permission = "admin";
    site.github.repository.id++;
    expect(await history(site)).not.toContain("Which version?");
  });

  test.each(["body", "head", "reply", "repository", "timestamp", "actor"])("refuses mismatched ticket (%s)", async change => {
    const site = setUp({ dryRun: false });
    const { access_token: token } = await connect(site);
    if (change === "head") Object.assign(site.github.current, { pull_request: {}, sha: "before" });
    let ticket = await getTicket(site, token);
    if (change === "body") site.github.current.body = "updated";
    if (change === "head") site.github.current.sha = "after";
    if (change === "reply") site.github.comments.push({ body: "more details", user: { login: "someone" } });
    if (change === "repository") site.github.repository.id++;
    if (change === "timestamp") ticket = new Date().toISOString();
    if (change === "actor") {
      const other = setUp({ id: 2 });
      ticket = await getTicket(other, (await connect(other)).access_token);
    }
    expect(await callTool(site, token, "submit_result", { ...ask, ticket })).toContain("get_item again");
    expect(site.github.written).toEqual([]);
  });

  test("two maintainers cannot submit the same snapshot twice", async () => {
    const state = new MemoryState();
    const sites = [setUp({ state, dryRun: false }), setUp({ state, dryRun: false, id: 2 })];
    const submissions = await Promise.all(sites.map(async site => {
      const { access_token: token } = await connect(site);
      const ticket = await getTicket(site, token);
      return () => callTool(site, token, "submit_result", { ...ask, ticket });
    }));
    const results = await Promise.all(submissions.map(send => send()));
    expect(results.filter(r => r.startsWith("Done"))).toHaveLength(1);
    expect(sites.flatMap(s => s.github.written).filter(w => w.path.endsWith("/comments"))).toHaveLength(1);
    expect(await submissions[0]!()).not.toStartWith("Done");
  });

  test("a failed comment does not assign, and a failed assignment is reported and logged", async () => {
    const site = setUp({ dryRun: false });
    const { access_token: token } = await connect(site);
    const ticket = await getTicket(site, token);
    const ready = { ...ask, ticket, verdict: "ready", message_to_author: "", note_for_maintainer: "Clear report." };
    site.github.failures.add("comments");
    await callTool(site, token, "submit_result", ready);
    expect(site.github.written.some(w => w.path.endsWith("/assignees"))).toBe(false);
    site.github.failures.clear();
    site.github.failures.add("assignees");
    expect(await callTool(site, token, "submit_result", ready)).toContain("Assignment failed");
    expect(await callTool(site, token, "list_recent")).toContain("Assignment failed");
  });
});

describe("grant lifecycle", () => {
  test("MCP sign-in and consent stay in the initiating browser", async () => {
    const site = setUp();
    const { client_id } = await (await register(site)).json() as { client_id: string };
    expect((await signIn(site, client_id, false)).status).toBe(400);
    const page = await signIn(site, client_id);
    const consent = (await page.text()).match(/name="consent" value="([^"]+)"/)![1]!;
    expect((await site.send("/oauth/approve", site.form({ consent }))).status).toBe(400);
  });

  test("a code is single use even with the same client and verifier", async () => {
    const site = setUp();
    const { clientId, code } = await connect(site);
    const response = await site.send("/oauth/token", site.form({
      grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER,
    }));
    expect(response.status).toBe(400);
  });

  test("a refresh is client-bound and reuse revokes only that grant", async () => {
    const site = setUp();
    const first = await connect(site);
    const other = await connect(site);
    const renew = (client_id: string) => site.send("/oauth/token", site.form({
      grant_type: "refresh_token", client_id, refresh_token: first.refresh_token,
    }));
    expect((await renew("other")).status).toBe(400);
    const next = await (await renew(first.clientId)).json() as typeof first;
    expect(next.refresh_token).not.toBe(first.refresh_token);
    expect((await renew(first.clientId)).status).toBe(400);
    const status = async (token: string) => (await site.send("/mcp", { headers: { Authorization: `Bearer ${token}` } })).status;
    expect(await status(next.access_token)).toBe(401);
    expect(await status(first.access_token)).toBe(401);
    expect((await mcp(site, other.access_token, "tools/list")).tools).toHaveLength(5);
  });
});

test.skipIf(!process.env.MONBAN_TEST_DATABASE_URL)("OAuth grants work across server instances backed by PostgreSQL", async () => {
  const { PostgresState } = await import("../src/state.ts");
  const url = process.env.MONBAN_TEST_DATABASE_URL!;
  const first = await PostgresState.open(url);
  const second = await PostgresState.open(url);
  const id = Date.now();
  try {
    const issuer = setUp({ state: first, id });
    const peer = setUp({ state: second, id });
    const { access_token, refresh_token, clientId } = await connect(issuer);
    expect((await mcp(peer, access_token, "tools/list")).tools).toHaveLength(5);
    const form = issuer.form({ grant_type: "refresh_token", client_id: clientId, refresh_token });
    expect((await peer.send("/oauth/token", form)).status).toBe(200);
    expect((await issuer.send("/oauth/token", form)).status).toBe(400);
    expect((await peer.send("/mcp", { headers: { Authorization: `Bearer ${access_token}` } })).status).toBe(401);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test.skipIf(!process.env.MONBAN_TEST_DATABASE_URL)("a verdict reaches list_recent on another PostgreSQL-backed server", async () => {
  const { PostgresState } = await import("../src/state.ts");
  const { SQL } = await import("bun");
  const url = process.env.MONBAN_TEST_DATABASE_URL!;
  const db = new SQL(url);
  const writer = await PostgresState.open(url);
  const reader = await PostgresState.open(url);
  const id = Date.now();
  try {
    const site = setUp({ id, state: writer, audit: writer.audit });
    const peer = setUp({ id, state: reader, audit: reader.audit });
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", {
      repo: "o/r", number: 1, ticket: await getTicket(site, token), verdict: "needs_author",
      reason: "Version missing", message_to_author: "Which version?", note_for_maintainer: "",
    });
    const text = await callTool(peer, token, "list_recent");
    expect(text).toContain("Which version?");
    expect(text).toContain("posted a comment");
    peer.github.repository.private = true;
    expect(await callTool(peer, token, "list_recent")).not.toContain("Which version?");
  } finally {
    await db`DELETE FROM monban_audit_log WHERE actor_id = ${id}`;
    await db`DELETE FROM monban_grants WHERE actor = ${id}`;
    await Promise.all([db.close(), writer.close(), reader.close()]);
  }
});

describe("the reviewer sign-in", () => {
  const PASSWORD = "a-reviewer-password-long-enough";
  const credentials = (site: Site, password = PASSWORD) => site.send("/review", site.form({ username: "monban-reviewer", password }));

  /** Signs in with the password, then connects a client in the same browser: GitHub is never involved. */
  async function connectAsReviewer(site: Site) {
    const session = (await credentials(site)).headers.getSetCookie()[0]!.split(";")[0]!;
    const { client_id: clientId } = await (await register(site)).json() as { client_id: string };
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "client-state", code_challenge: CHALLENGE, code_challenge_method: "S256" });
    const consentPage = await site.send(`/oauth/authorize?${query}`, { headers: { cookie: session } });
    site.connectCookie = consentPage.headers.getSetCookie()[0]!.split(";")[0]!;
    const { code } = await approve(site, consentPage);
    const tokens = await site.send("/oauth/token", site.form({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER }));
    return (await tokens.json() as { access_token: string }).access_token;
  }

  test("does not exist until a password is set", async () => {
    expect((await setUp().send("/review")).status).toBe(404);
    expect((await setUp({ reviewerPassword: "too-short" }).send("/review")).status).toBe(404);
  });

  test("a wrong password signs nobody in", async () => {
    const response = await credentials(setUp({ reviewerPassword: PASSWORD }), "not-the-password");
    expect([response.status, response.headers.getSetCookie()]).toEqual([401, []]);
  });

  test("after ten wrong attempts even the right password has to wait", async () => {
    const site = setUp({ reviewerPassword: PASSWORD });
    for (let attempt = 0; attempt < 10; attempt++) await credentials(site, "guess");
    expect((await credentials(site)).status).toBe(429);
  });

  test("the reviewer connects without GitHub and is told which repository they reach", async () => {
    const site = setUp({ reviewerPassword: PASSWORD });
    const session = (await credentials(site)).headers.getSetCookie()[0]!.split(";")[0]!;
    const { client_id: clientId } = await (await register(site)).json() as { client_id: string };
    const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s", code_challenge: CHALLENGE, code_challenge_method: "S256" });
    const consentPage = await site.send(`/oauth/authorize?${query}`, { headers: { cookie: session } });
    expect(consentPage.status).toBe(200);
    const text = await consentPage.text();
    expect(text).toContain("monban-reviewer");
    expect(text).toContain("o/r");
  });

  test("the reviewer sees the demo repository, including what its owner wrote", async () => {
    const site = setUp({ reviewerPassword: PASSWORD });
    site.github.current.author_association = "OWNER";
    expect(await callTool(site, await connectAsReviewer(site), "list_pending")).toContain("o/r #1");
  });

  test("a maintainer signed in with GitHub still passes over what the owner wrote there", async () => {
    const site = setUp({ reviewerPassword: PASSWORD });
    site.github.current.author_association = "OWNER";
    expect(await callTool(site, (await connect(site)).access_token, "list_pending")).toBe("Nothing needs a first-pass check.");
  });

  test("the reviewer reaches no repository but the demo one", async () => {
    const site = setUp({ reviewerPassword: PASSWORD, reviewerRepo: "o/demo" });
    const token = await connectAsReviewer(site);
    expect(await callTool(site, token, "list_pending")).toBe("Nothing needs a first-pass check.");
    expect(await callTool(site, token, "get_item", { repo: "o/r", number: 1 })).toContain("Not found.");
  });

  test("a ready item in the demo repository is handed to its owner", async () => {
    const site = setUp({ reviewerPassword: PASSWORD, dryRun: false });
    const token = await connectAsReviewer(site);
    await callTool(site, token, "submit_result", { repo: "o/r", number: 1, ticket: await getTicket(site, token), verdict: "ready", reason: "real user", message_to_author: "", note_for_maintainer: "A crash report." });
    expect(site.github.written.find((call) => call.path.endsWith("/assignees"))?.body).toEqual({ assignees: ["o"] });
  });

  test("what the reviewer did is kept apart from what a maintainer did", async () => {
    const site = setUp({ reviewerPassword: PASSWORD, dryRun: false });
    const token = await connectAsReviewer(site);
    await callTool(site, token, "submit_result", { repo: "o/r", number: 1, ticket: await getTicket(site, token), verdict: "ready", reason: "real user", message_to_author: "", note_for_maintainer: "A crash report." });
    expect(await callTool(site, token, "list_recent")).toContain("o/r #1");
    expect(await callTool(site, (await connect(site)).access_token, "list_recent")).toBe("monban has not done anything for you yet.");
  });
});
