import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { PostgresState } from "./state.ts";
import { Auth, type User, escapeHtml, page } from "./auth.ts";
import { SERVER_INSTRUCTIONS } from "./briefing.ts";
import { Config, VERDICTS } from "./config.ts";
import type { AuditEntry } from "./audit.ts";
import { Desk, Refusal } from "./desk.ts";
import { staticPage } from "./pages.ts";
import { App, GitHubError } from "./github.ts";
import { Signer } from "./signed.ts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** Runs a tool and turns the failures an agent can act on into an answer it can read. */
async function answer(work: () => Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: await work() }] };
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof GitHubError)) throw error;
    const notInstalled = error instanceof GitHubError && [403, 404].includes(error.status);
    const text = notInstalled ? "Not found. monban is not installed on that repository, you do not have write access to it, or the number does not exist there." : error instanceof GitHubError ? "GitHub request failed. Try again later." : error.message;
    return { content: [{ type: "text", text }], isError: true };
  }
}

/** The tools, bound to the GitHub user who signed in: they reach only what that user maintains. */
function mcpServer(desk: Desk, user: User): McpServer {
  const server = new McpServer({ name: "monban", version: "1.0.0" }, { instructions: SERVER_INSTRUCTIONS });

  server.registerTool("list_pending", {
    title: "List what needs a first-pass check",
    description: "Lists the open issues and pull requests, across every public repository you maintain that monban is installed on, that need a first-pass check now.",
    annotations: { title: "List what needs a first-pass check", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, () => answer(() => desk.pending(user)));

  server.registerTool("list_recent", {
    title: "List what monban did recently",
    description: "Lists what monban did for you recently, newest first: the repository, the verdict and why, what it did on GitHub and what it wrote. Read from monban's audit log. For reporting only; it is not part of the check.",
    annotations: { title: "List what monban did recently", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  }, () => answer(() => desk.recentText(user)));

  server.registerTool("get_item", {
    title: "Read one issue or pull request",
    description: "Returns one issue or pull request as data: its description, the conversation on it, a pull request's changed files and diff, the issues it refers to with their conversation, and counted facts about its author. Also returns the ticket submit_result needs. The standard to judge it by comes from get_repository_rules_for_item.",
    inputSchema: {
      repo: z.string().describe("owner/name"),
      number: z.number().int().positive().describe("Issue or pull request number"),
    },
    annotations: { title: "Read one issue or pull request", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, ({ repo, number }) => answer(() => desk.open(user, repo, number)));

  server.registerTool("get_repository_rules_for_item", {
    title: "Read the rules that apply to one item",
    description: "Returns the standard the maintainer set for one issue or pull request: the general policy, and the monban-rules.md of its repository when it has one.",
    inputSchema: {
      repo: z.string().describe("owner/name"),
      number: z.number().int().positive().describe("Issue or pull request number"),
    },
    annotations: { title: "Read the rules that apply to one item", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  }, ({ repo, number }) => answer(() => desk.rules(user, repo, number)));

  server.registerTool("submit_result", {
    title: "Submit the result of a check",
    description: "Records your verdict on one issue or pull request. monban then posts the comment, sets the labels and, for `ready`, assigns you.",
    // It writes to GitHub, and only adds: a comment, labels, an assignee. Not safe to repeat blindly.
    annotations: { title: "Submit the result of a check", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      repo: z.string().describe("owner/name"),
      number: z.number().int().positive(),
      ticket: z.string().describe("The ticket that came with the item, unchanged"),
      verdict: z.enum(VERDICTS),
      reason: z.string().describe("One or two sentences for the log: why this verdict"),
      message_to_author: z.string().describe("Posted to the author for needs_author and out_of_policy. Empty for ready."),
      note_for_maintainer: z.string().describe("Posted for the maintainer when the verdict is ready. Empty otherwise."),
    },
  }, (input) => answer(() => desk.submit(user, {
    repo: input.repo, number: input.number, ticket: input.ticket, verdict: input.verdict, reason: input.reason,
    messageToAuthor: input.message_to_author, noteForMaintainer: input.note_for_maintainer,
  })));

  return server;
}

/** The whole HTTP surface: health check, OAuth, and the MCP endpoint behind it. */
export function createHandler(auth: Auth, desk: Desk, challenge: string | null = null): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return new Response("ok");
    if (url.pathname === "/.well-known/openai-apps-challenge" && challenge) return new Response(challenge);
    const fixed = request.method === "GET" ? staticPage(url.pathname) : null;
    if (fixed) return fixed;

    const oauth = await auth.handle(request);
    if (oauth) return oauth;
    if (url.pathname === "/tasks" && request.method === "GET") {
      const viewer = auth.browserLogin(request);
      return viewer ? tasksPage(viewer.login, await desk.recent(viewer), await auth.connections(viewer)) : auth.startBrowserSignIn("/tasks");
    }
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });

    const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? null;
    const login = await auth.loginFor(token);
    if (!login) {
      const challenge = `Bearer resource_metadata="${auth.resourceMetadataUrl}"${token ? ', error="invalid_token"' : ""}`;
      return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": challenge } });
    }

    // Each HTTP request gets a fresh MCP transport.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await mcpServer(desk, login).connect(transport);
    return transport.handleRequest(request, { authInfo: { token: token!, clientId: String(login.id), scopes: [] } });
  };
}

const VERDICT_WORDS: Record<string, string> = { ready: "Ready", needs_author: "Asked the author", out_of_policy: "Outside policy" };

/** What monban did for the person looking. Titles, reasons and comments quote strangers, so everything is escaped. */
function tasksPage(viewer: string, entries: AuditEntry[], connections: string): Response {
  const cell = "padding:.6rem .75rem .6rem 0";
  const rows = entries.map((entry) => `
    <tr style="vertical-align:top;border-top:1px solid #ddd">
      <td style="${cell};white-space:nowrap;color:#666">${escapeHtml(entry.at.toISOString().slice(0, 16).replace("T", " "))}</td>
      <td style="${cell};white-space:nowrap">${escapeHtml(VERDICT_WORDS[entry.verdict] ?? entry.verdict)}${entry.dryRun ? '<div style="color:#666;font-size:.85rem">dry run</div>' : ""}</td>
      <td style="padding:.6rem 0">
        <a href="${escapeHtml(entry.url)}">${escapeHtml(`${entry.repo}#${entry.number}`)}</a>
        ${escapeHtml(entry.title)}
        <span style="color:#666">(${escapeHtml(`${entry.kind} by ${entry.author}`)})</span>
        <div style="font-size:.9rem;color:#444">${escapeHtml(entry.reason)}</div>
        <div style="font-size:.85rem;color:#666">${escapeHtml(entry.actions.join("; "))}</div>
        ${entry.comment ? `<blockquote style="margin:.4rem 0 0;padding-left:.75rem;border-left:3px solid #ddd;font-size:.9rem">${escapeHtml(entry.comment)}</blockquote>` : ""}
      </td>
    </tr>`).join("");
  const who = `<p>What monban did on behalf of <strong>${escapeHtml(viewer)}</strong>, newest first. Times are UTC.</p>${connections}`;
  return page("What monban did recently", entries.length
    ? `${who}<table style="border-collapse:collapse;width:100%">${rows}</table>`
    : `${who}<p>Nothing yet.</p>`, 200, "60rem");
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. See docs/setup.ja.md.`);
  return value;
}

if (import.meta.main) {
  const config = Config.load();
  const publicUrl = required("MONBAN_PUBLIC_URL").replace(/\/+$/, "");
  const app = new App(required("MONBAN_APP_ID"), required("MONBAN_PRIVATE_KEY").replace(/\\n/g, "\n"));
  const signer = new Signer(required("MONBAN_SIGNING_SECRET"));
  const state = await PostgresState.open(required("DATABASE_URL"));
  const auth = new Auth(config, signer, {
    publicUrl,
    githubClientId: required("MONBAN_GITHUB_CLIENT_ID"),
    githubClientSecret: required("MONBAN_GITHUB_CLIENT_SECRET"),
    reviewerPassword: process.env.MONBAN_REVIEWER_PASSWORD,
  }, state);
  // Expire old entries even when no one is running a check.
  setInterval(() => {
    state.audit.purgeExpired().catch(error => console.error("Audit cleanup failed", error));
  }, 3_600_000).unref();
  const handler = createHandler(auth, new Desk(config, app, signer, state, state.audit), config.openaiAppsChallenge);

  const server = Bun.serve({
    port: Number(process.env.PORT ?? 3000),
    idleTimeout: 120,
    fetch: (request) => handler(request).catch((error) => {
      console.error(error);
      return new Response("Internal error", { status: 500 });
    }),
  });
  console.log(`monban is listening on port ${server.port} as ${publicUrl}${config.dryRun ? " (dry run: nothing will be written to GitHub)" : ""}`);
}
