import { createHash } from "node:crypto";
import type { Config } from "./config.ts";
import type { Signer } from "./signed.ts";

export interface AuthOptions {
  /** Where this server is reachable from outside, without a trailing slash. */
  publicUrl: string;
  /** The GitHub App's own client ID and secret, used for "sign in with GitHub". */
  githubClientId: string;
  githubClientSecret: string;
  /** Turns the code GitHub hands back into the login of whoever signed in. Replaceable in tests. */
  identify?: (code: string) => Promise<string>;
}

const ACCESS_LIFETIME = 3600;
const REFRESH_LIFETIME = 30 * 86_400;
const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", ...headers },
  });

const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.6"><h1>${escapeHtml(title)}</h1>${body}`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Content-Security-Policy": "frame-ancestors 'none'" } },
  );

const digest = (text: string) => createHash("sha256").update(text).digest("base64url");

/**
 * The OAuth side of the MCP server. Any MCP client may start the flow, but a
 * token is only ever issued after the maintainer has signed in with GitHub and
 * pressed the approve button for that client.
 *
 * Nothing is stored: registrations, codes and tokens are all signed values.
 * Changing the signing secret revokes every one of them at once.
 */
export class Auth {
  private readonly identify: (code: string) => Promise<string>;

  constructor(private readonly config: Config, private readonly signer: Signer, private readonly options: AuthOptions) {
    this.identify = options.identify ?? ((code) => this.identifyWithGitHub(code));
  }

  /** The login behind a bearer token, or null when the token is not acceptable. */
  loginFor(token: string | null): string | null {
    const access = this.signer.verify<{ sub: string }>("access", token);
    return access && this.config.isMaintainer(access.sub) ? access.sub : null;
  }

  get resourceUrl(): string { return `${this.options.publicUrl}/mcp`; }
  get resourceMetadataUrl(): string { return `${this.options.publicUrl}/.well-known/oauth-protected-resource/mcp`; }

  /** Answers the OAuth and discovery endpoints. Returns null for any other path. */
  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    const base = this.options.publicUrl;

    if (request.method === "OPTIONS" && (url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/"))) {
      return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" } });
    }

    switch (route) {
      case "GET /.well-known/oauth-protected-resource":
      case "GET /.well-known/oauth-protected-resource/mcp":
        return json({ resource: this.resourceUrl, authorization_servers: [base], bearer_methods_supported: ["header"], resource_name: "hisho" });
      case "GET /.well-known/oauth-authorization-server":
      case "GET /.well-known/oauth-authorization-server/mcp":
        return json({
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      case "POST /oauth/register": return this.register(request);
      case "GET /oauth/authorize": return this.authorize(url);
      case "GET /oauth/github/callback": return this.githubCallback(url);
      case "POST /oauth/approve": return this.approve(request);
      case "POST /oauth/token": return this.token(request);
      default: return null;
    }
  }

  /** An MCP client introduces itself. Its client ID is its own registration, signed. */
  private async register(request: Request): Promise<Response> {
    const body = await request.json().catch(() => null) as { redirect_uris?: unknown; client_name?: unknown } | null;
    const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.filter((uri): uri is string => typeof uri === "string") : [];
    if (!redirectUris.length) return oauthError("invalid_redirect_uri", "redirect_uris is required.");

    for (const uri of redirectUris) {
      const refused = this.refusalFor(uri);
      if (refused) {
        console.warn(`OAuth registration refused: ${refused}`);
        return oauthError("invalid_redirect_uri", refused);
      }
    }

    const name = typeof body?.client_name === "string" ? body.client_name.slice(0, 80) : "an MCP client";
    return json({
      client_id: this.signer.sign("client", { redirect_uris: redirectUris, name }),
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }, 201);
  }

  private refusalFor(redirectUri: string): string | null {
    let url: URL;
    try { url = new URL(redirectUri); } catch { return `${redirectUri} is not a URL.`; }

    const local = LOCAL_HOSTS.includes(url.hostname);
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return `${redirectUri} must use https.`;
    if (local || this.config.oauthRedirectHosts.includes(url.hostname)) return null;
    return `The host ${url.hostname} is not listed under oauth_redirect_hosts in config.yml.`;
  }

  /** The client sends the user here. They are passed on to GitHub to prove who they are. */
  private authorize(url: URL): Response {
    const query = url.searchParams;
    const clientId = query.get("client_id") ?? "";
    const redirectUri = query.get("redirect_uri") ?? "";
    const client = this.signer.verify<{ redirect_uris: string[]; name: string }>("client", clientId);
    // Nothing is sent to a redirect URI until it is known to belong to the client.
    if (!client || !client.redirect_uris.includes(redirectUri)) return page("Unknown client", "<p>This client is not registered with hisho, or the address it wants to return to is not the one it registered.</p>", 400);

    const back = (error: string) => Response.redirect(withQuery(redirectUri, { error, state: query.get("state") }), 302);
    if (query.get("response_type") !== "code") return back("unsupported_response_type");
    if (!query.get("code_challenge") || query.get("code_challenge_method") !== "S256") return back("invalid_request");

    const pending = this.signer.sign("pending", {
      client: digest(clientId), name: client.name, redirect_uri: redirectUri,
      state: query.get("state"), challenge: query.get("code_challenge"),
    }, 600);
    return Response.redirect(withQuery("https://github.com/login/oauth/authorize", {
      client_id: this.options.githubClientId,
      redirect_uri: `${this.options.publicUrl}/oauth/github/callback`,
      state: pending,
    }), 302);
  }

  /** Back from GitHub. Only the maintainer gets any further, and then only to a page that asks. */
  private async githubCallback(url: URL): Promise<Response> {
    const pending = this.signer.verify<Record<string, any>>("pending", url.searchParams.get("state"));
    const code = url.searchParams.get("code");
    if (!pending || !code) return page("Sign-in expired", "<p>Start again from the app you were connecting.</p>", 400);

    let login: string;
    try {
      login = await this.identify(code);
    } catch (error) {
      console.warn(`GitHub sign-in failed: ${error}`);
      return page("Sign-in failed", "<p>GitHub did not confirm who you are. Start again from the app you were connecting.</p>", 502);
    }
    if (!this.config.isMaintainer(login)) {
      console.warn(`OAuth sign-in refused for GitHub user ${login}`);
      return page("Not allowed", `<p>Only ${escapeHtml(this.config.maintainer)} can connect to this server.</p>`, 403);
    }

    const { kind: _kind, exp: _exp, ...request } = pending;
    const consent = this.signer.sign("consent", { ...request, sub: login }, 300);
    const host = new URL(pending.redirect_uri).host;
    return page("Connect to hisho?", `
      <p>Signed in as <strong>${escapeHtml(login)}</strong>.</p>
      <p><strong>${escapeHtml(pending.name)}</strong> is asking to act as hisho: to read pending issues and pull requests and to post hisho's comments, labels and assignments.</p>
      <p>After you approve, you will be sent to <strong>${escapeHtml(host)}</strong>. If you did not start this from that app just now, close this page.</p>
      <form method="post" action="/oauth/approve"><input type="hidden" name="consent" value="${escapeHtml(consent)}">
      <button style="font-size:1rem;padding:.5rem 1.25rem">Approve</button></form>`);
  }

  /** The maintainer pressed the button. The client gets its one-time code. */
  private async approve(request: Request): Promise<Response> {
    const consent = this.signer.verify<Record<string, any>>("consent", (await request.formData().catch(() => null))?.get("consent")?.toString());
    if (!consent) return page("Approval expired", "<p>Start again from the app you were connecting.</p>", 400);

    const code = this.signer.sign("code", { client: consent.client, redirect_uri: consent.redirect_uri, challenge: consent.challenge, sub: consent.sub }, 120);
    return Response.redirect(withQuery(consent.redirect_uri, { code, state: consent.state }), 303);
  }

  private async token(request: Request): Promise<Response> {
    const contentType = request.headers.get("content-type") ?? "";
    const form: Record<string, string> = contentType.includes("json")
      ? await request.json().catch(() => ({})) as Record<string, string>
      : Object.fromEntries([...(await request.formData().catch(() => new FormData()))].map(([key, value]) => [key, String(value)]));

    if (form.grant_type === "authorization_code") {
      const code = this.signer.verify<Record<string, string>>("code", form.code);
      const valid = code
        && code.client === digest(form.client_id ?? "")
        && code.redirect_uri === form.redirect_uri
        && code.challenge === digest(form.code_verifier ?? "");
      return valid ? this.issue(code.sub!) : oauthError("invalid_grant", "The authorization code is invalid or expired.");
    }
    if (form.grant_type === "refresh_token") {
      const refresh = this.signer.verify<{ sub: string }>("refresh", form.refresh_token);
      return refresh ? this.issue(refresh.sub) : oauthError("invalid_grant", "The refresh token is invalid or expired.");
    }
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  private issue(login: string): Response {
    if (!this.config.isMaintainer(login)) return oauthError("invalid_grant", "This account may not connect.");
    return json({
      access_token: this.signer.sign("access", { sub: login }, ACCESS_LIFETIME),
      token_type: "Bearer",
      expires_in: ACCESS_LIFETIME,
      refresh_token: this.signer.sign("refresh", { sub: login }, REFRESH_LIFETIME),
    });
  }

  private async identifyWithGitHub(code: string): Promise<string> {
    const exchange = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: this.options.githubClientId, client_secret: this.options.githubClientSecret, code }),
    });
    const { access_token: token, error } = await exchange.json() as { access_token?: string; error?: string };
    if (!token) throw new Error(`no token from GitHub (${error ?? exchange.status})`);

    const user = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${token}`, "User-Agent": "hisho" } });
    if (!user.ok) throw new Error(`GitHub /user answered ${user.status}`);
    return (await user.json() as { login: string }).login;
  }
}

function withQuery(base: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) if (value != null) url.searchParams.set(key, value);
  return url.toString();
}
