import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Auth } from "../src/auth.ts";
import { Config } from "../src/config.ts";
import { Desk, type Installations } from "../src/desk.ts";
import { createHandler } from "../src/server.ts";
import { Signer } from "../src/signed.ts";
import { MemoryAuditLog, type AuditLog } from "../src/audit.ts";
import { BOT, issue, maintainerComment } from "./helpers.ts";
import { ClickHouseAuditLog } from "../src/audit.ts";

const BASE = "https://hisho.test";
const REDIRECT = "https://chatgpt.com/connector/callback";
const VERIFIER = "a-code-verifier-that-is-long-enough-to-be-valid-1234567890";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const settings = Bun.YAML.parse(readFileSync("config.yml", "utf8")) as Record<string, unknown>;

/** A stand-in for GitHub holding one open issue. It records everything written to it. */
function fakeGitHub(comments: any[] = [], rules: string | null = null, permission = "admin") {
  const written: { method: string; path: string; body?: any }[] = [];
  const read = async (path: string) => {
    if (path.endsWith("/permission")) return { permission };
    if (path.endsWith("/comments")) return comments;
    if (path.startsWith("/search/issues")) return { total_count: 0, items: [] };
    if (path.startsWith("/users/")) return { created_at: "2020-01-01T00:00:00Z" };
    if (path.endsWith("/issues")) return [issue()];
    return issue();
  };
  const write = (method: string) => async (path: string, body?: any) => { written.push({ method, path, body }); };
  return { written, file: async () => rules, get: read, list: read, post: write("POST"), patch: write("PATCH"), delete: write("DELETE") };
}

function setUp(options: { dryRun?: boolean; signedInAs?: string; comments?: any[]; rules?: string; permission?: string; audit?: AuditLog } = {}) {
  const config = new Config({ ...settings, dry_run: options.dryRun ?? true });
  const github = fakeGitHub(options.comments, options.rules ?? null, options.permission);
  const installations = {
    botLogin: async () => BOT,
    repositories: async () => [{ repo: "o/r", github }],
    forRepo: async () => github,
  } as unknown as Installations;
  const auth = new Auth(config, new Signer("s".repeat(40)), {
    publicUrl: BASE, githubClientId: "gh-client", githubClientSecret: "gh-secret",
    identify: async () => options.signedInAs ?? "YusukeIwaki",
  });
  const handle = createHandler(auth, new Desk(config, installations, options.audit));
  const send = (path: string, init?: RequestInit) => handle(new Request(`${BASE}${path}`, init));
  const form = (fields: Record<string, string>): RequestInit => ({ method: "POST", body: new URLSearchParams(fields) });
  return { github, send, form };
}

type Site = ReturnType<typeof setUp>;

async function register(site: Site, redirectUri = REDIRECT) {
  return site.send("/oauth/register", { method: "POST", body: JSON.stringify({ client_name: "Codex", redirect_uris: [redirectUri] }) });
}

/** Walks the sign-in as far as the page GitHub sends the browser back to. */
async function signIn(site: Site, clientId: string) {
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "client-state", code_challenge: CHALLENGE, code_challenge_method: "S256" });
  const toGitHub = await site.send(`/oauth/authorize?${query}`);
  const state = new URL(toGitHub.headers.get("location")!).searchParams.get("state")!;
  return site.send(`/oauth/github/callback?${new URLSearchParams({ code: "from-github", state })}`);
}

/** Presses the approve button and returns the code the client is given. */
async function approve(site: Site, consentPage: Response) {
  const consent = (await consentPage.text()).match(/name="consent" value="([^"]+)"/)![1]!;
  const back = new URL((await site.send("/oauth/approve", site.form({ consent }))).headers.get("location")!);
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
    expect(tools).toEqual(["list_pending", "list_recent", "get_item", "submit_result"]);
  });

  test("the client gets its own state back with the code", async () => {
    const site = setUp();
    const { client_id: clientId } = await (await register(site)).json() as { client_id: string };
    const back = await approve(site, await signIn(site, clientId));
    expect([back.host, back.state]).toEqual(["chatgpt.com", "client-state"]);
  });

  test("a refresh token gives a new access token", async () => {
    const site = setUp();
    const { refresh_token: refreshToken } = await connect(site);
    const renewed = await (await site.send("/oauth/token", site.form({ grant_type: "refresh_token", refresh_token: refreshToken }))).json() as { access_token: string };
    expect((await mcp(site, renewed.access_token, "tools/list")).tools).toHaveLength(4);
  });
});

describe("the audit log in ClickHouse", () => {
  test("waits for a database that is not reachable yet", async () => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = probe.port;
    await probe.stop(true);
    const log = new ClickHouseAuditLog(`http://127.0.0.1:${port}`, "u", "p");
    const asked = log.recent("someone", 5);
    await Bun.sleep(700);
    const late = Bun.serve({ port, fetch: () => new Response("") });
    try {
      expect(await asked).toEqual([]);
    } finally {
      await late.stop(true);
    }
  });
});

describe("the plugin", () => {
  test("carries the same skills for Claude and for ChatGPT", () => {
    const diff = Bun.spawnSync(["diff", "-r", "plugins/hisho/skills", "plugins/hisho-codex/skills"]);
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

describe("what hisho did recently", () => {
  const cookies = (response: Response) => response.headers.getSetCookie().map((line) => line.split(";")[0]).join("; ");
  const ask = { repo: "o/r", number: 1, verdict: "needs_author", reason: "No account of their own use.", message_to_author: "How did you run into this?", note_for_maintainer: "" };

  async function browserSignIn(site: Site) {
    const toGitHub = await site.send("/tasks");
    const state = new URL(toGitHub.headers.get("location")!).searchParams.get("state")!;
    return site.send(`/oauth/github/callback?${new URLSearchParams({ code: "from-github", state })}`, { headers: { cookie: cookies(toGitHub) } });
  }

  /** Has hisho apply one verdict for whoever is signed in, then opens the tasks page as them. */
  async function tasksAfterOneVerdict(site: Site) {
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { ...ask, ticket: new Date().toISOString() });
    const back = await browserSignIn(site);
    return { token, back, text: await (await site.send("/tasks", { headers: { cookie: cookies(back) } })).text() };
  }

  test("the tasks page sends a visitor to GitHub first", async () => {
    const response = await setUp().send("/tasks");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toStartWith("https://github.com/login/oauth/authorize");
  });

  test("a verdict is written down with who it was for, why, and what was done", async () => {
    const audit = new MemoryAuditLog();
    const site = setUp({ dryRun: false, audit });
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { ...ask, ticket: new Date().toISOString() });

    const [entry] = await audit.recent("yusukeiwaki");
    expect(entry).toMatchObject({
      actor: "YusukeIwaki", repo: "o/r", number: 1, kind: "issue", author: "someone", verdict: "needs_author",
      reason: "No account of their own use.", comment: "How did you run into this?", dryRun: false,
      actions: ['added label "hisho: waiting for author"', "posted a comment"],
    });
  });

  test("a dry run is written down as one", async () => {
    const audit = new MemoryAuditLog();
    const site = setUp({ dryRun: true, audit });
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { ...ask, ticket: new Date().toISOString() });
    expect((await audit.recent("YusukeIwaki"))[0]!.dryRun).toBe(true);
  });

  test("after signing in, the page shows it without asking GitHub again", async () => {
    const site = setUp({ dryRun: false });
    const { back, text } = await tasksAfterOneVerdict(site);
    expect(back.headers.get("location")).toBe("/tasks");
    expect(text).toContain("Asked the author");
    expect(text).toContain("No account of their own use.");
    expect(text).toContain("How did you run into this?");
    expect(text).not.toContain("hisho:v1");
  });

  test("nobody is shown what hisho did for someone else", async () => {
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
    expect(await callTool(site, token, "submit_result", { ...ask, ticket: new Date().toISOString() })).toStartWith("Done on o/r#1");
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
    expect((await site.send("/tasks", { headers: { cookie: `hisho_session=${token}` } })).status).toBe(302);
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

  test("someone without write access cannot have hisho write there", async () => {
    const site = setUp({ dryRun: false, signedInAs: "someone-else", permission: "read" });
    const { access_token: token } = await connect(site);
    const answer = await callTool(site, token, "submit_result", { repo: "o/r", number: 1, ticket: new Date().toISOString(), verdict: "ready", reason: "r", message_to_author: "", note_for_maintainer: "Looks real." });
    expect(answer).toStartWith("Not found.");
    expect(site.github.written).toEqual([]);
  });

  test("a ready item is assigned to the maintainer who ran the check", async () => {
    const site = setUp({ dryRun: false, signedInAs: "co-maintainer", permission: "write" });
    const { access_token: token } = await connect(site);
    await callTool(site, token, "submit_result", { repo: "o/r", number: 1, ticket: new Date().toISOString(), verdict: "ready", reason: "r", message_to_author: "", note_for_maintainer: "Looks real." });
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
    const { refresh_token: refreshToken } = await connect(site);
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

  test("get_item returns the policy together with the submission", async () => {
    const site = setUp();
    const { access_token: token } = await connect(site);
    const briefing = await callTool(site, token, "get_item", { repo: "o/r", number: 1 });
    expect(briefing).toContain("A human answers");
    expect(briefing).toContain("<description>\nIt crashes\n</description>");
  });

  test("get_item adds the rules from the repository's hisho-rules.md", async () => {
    const site = setUp({ rules: "Only bug fixes are taken." });
    const { access_token: token } = await connect(site);
    expect(await callTool(site, token, "get_item", { repo: "o/r", number: 1 })).toContain("Only bug fixes are taken.");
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
