import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { Auth } from "./auth.ts";
import { SERVER_INSTRUCTIONS } from "./briefing.ts";
import { Config, VERDICTS } from "./config.ts";
import { Desk, Refusal } from "./desk.ts";
import { App, GitHubError } from "./github.ts";
import { Signer } from "./signed.ts";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** Runs a tool and turns the failures an agent can act on into an answer it can read. */
async function answer(work: () => Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: await work() }] };
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof GitHubError)) throw error;
    const notInstalled = error instanceof GitHubError && error.status === 404;
    const text = notInstalled ? "Not found. hisho is not installed on that repository, you do not have write access to it, or the number does not exist there." : error.message;
    return { content: [{ type: "text", text }], isError: true };
  }
}

/** The tools, bound to the GitHub user who signed in: they reach only what that user maintains. */
function mcpServer(desk: Desk, user: string): McpServer {
  const server = new McpServer({ name: "hisho", version: "1.0.0" }, { instructions: SERVER_INSTRUCTIONS });

  server.registerTool("list_pending", {
    title: "List what needs a first-pass check",
    description: "Lists the open issues and pull requests, across every repository you maintain that hisho is installed on, that need a first-pass check now. Call this first.",
    annotations: { readOnlyHint: true },
  }, () => answer(() => desk.pending(user)));

  server.registerTool("get_item", {
    title: "Read one issue or pull request",
    description: "Returns the instructions for the check, the policy to apply, and everything known about one issue or pull request: description, diff, conversation and facts about its author.",
    inputSchema: {
      repo: z.string().describe("owner/name, as listed by list_pending"),
      number: z.number().int().positive().describe("Issue or pull request number"),
    },
    annotations: { readOnlyHint: true },
  }, ({ repo, number }) => answer(() => desk.open(user, repo, number)));

  server.registerTool("submit_result", {
    title: "Submit the result of a check",
    description: "Records your verdict on one issue or pull request. hisho then posts the comment, sets the labels and, for `ready`, assigns you. Call it once per item, after get_item.",
    inputSchema: {
      repo: z.string().describe("owner/name"),
      number: z.number().int().positive(),
      ticket: z.string().describe("The ticket from get_item, unchanged"),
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
export function createHandler(auth: Auth, desk: Desk): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") return new Response("ok");

    const oauth = await auth.handle(request);
    if (oauth) return oauth;
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });

    const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? null;
    const login = auth.loginFor(token);
    if (!login) {
      const challenge = `Bearer resource_metadata="${auth.resourceMetadataUrl}"${token ? ', error="invalid_token"' : ""}`;
      return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": challenge } });
    }

    // No sessions: each request gets a fresh server, so any instance can answer and a restart loses nothing.
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await mcpServer(desk, login).connect(transport);
    return transport.handleRequest(request, { authInfo: { token: token!, clientId: login, scopes: [] } });
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. See docs/setup.ja.md.`);
  return value;
}

if (import.meta.main) {
  const config = Config.load();
  const publicUrl = required("HISHO_PUBLIC_URL").replace(/\/+$/, "");
  const app = new App(required("HISHO_APP_ID"), required("HISHO_PRIVATE_KEY").replace(/\\n/g, "\n"));
  const auth = new Auth(config, new Signer(required("HISHO_SIGNING_SECRET")), {
    publicUrl,
    githubClientId: required("HISHO_GITHUB_CLIENT_ID"),
    githubClientSecret: required("HISHO_GITHUB_CLIENT_SECRET"),
  });
  const handler = createHandler(auth, new Desk(config, app));

  const server = Bun.serve({
    port: Number(process.env.PORT ?? 3000),
    idleTimeout: 120,
    fetch: (request) => handler(request).catch((error) => {
      console.error(error);
      return new Response("Internal error", { status: 500 });
    }),
  });
  console.log(`hisho is listening on port ${server.port} as ${publicUrl}${config.dryRun ? " (dry run: nothing will be written to GitHub)" : ""}`);
}
