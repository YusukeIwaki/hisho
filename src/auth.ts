import { createHash, timingSafeEqual } from "node:crypto";
import type { Config } from "./config.ts";
import type { Signer } from "./signed.ts";
import type { State } from "./state.ts";

export interface User { id: number; login: string }

/**
 * Whoever signed in with the reviewer password instead of with GitHub. Not a GitHub account:
 * GitHub's IDs are positive, so this one can never be mistaken for a real person.
 */
export const REVIEWER: User = { id: -1, login: "monban-reviewer" };
export const isReviewer = (user: User) => user.id === REVIEWER.id;

function validUser(user: User | undefined): user is User {
  if (!user || typeof user.login !== "string" || !user.login) return false;
  return user.id === REVIEWER.id ? user.login === REVIEWER.login : Number.isSafeInteger(user.id) && user.id > 0;
}

export interface AuthOptions {
  /** Where this server is reachable from outside, without a trailing slash. */
  publicUrl: string;
  /** The GitHub App's own client ID and secret, used for "sign in with GitHub". */
  githubClientId: string;
  githubClientSecret: string;
  /** Turns the code GitHub hands back into the identity of whoever signed in. Replaceable in tests. */
  identify?: (code: string) => Promise<User>;
  /** Lets someone reviewing monban for an app directory sign in without a GitHub account. Off when unset. */
  reviewerPassword?: string;
}

const SESSION_LIFETIME = 7 * 86_400;
const REVIEWER_SESSION_LIFETIME = 12 * 3600;
const REVIEWER_PASSWORD_MIN = 20;
const REVIEWER_ATTEMPTS = 10;
const REVIEWER_ATTEMPT_WINDOW_MS = 15 * 60_000;
const SESSION_COOKIE = "monban_session";
const MCP_COOKIE = "monban_connect";
const LOGIN_COOKIE = "monban_login";
const ACCESS_LIFETIME = 3600;
const REFRESH_LIFETIME = 30 * 86_400;
const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", ...headers },
  });

const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export const page = (title: string, body: string, status = 200, width = "32rem") =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>` +
      `<body style="font-family:system-ui,sans-serif;max-width:${width};margin:4rem auto;padding:0 1rem;line-height:1.6"><h1>${escapeHtml(title)}</h1>${body}`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Content-Security-Policy": "frame-ancestors 'none'" } },
  );

const digest = (text: string) => createHash("sha256").update(text).digest("base64url");

/**
 * The OAuth side of the MCP server. Any MCP client may start the flow, but a
 * token is only ever issued after a person has signed in with GitHub and
 * pressed the approve button for that client. The token says who they are and
 * nothing more: what they may see and do is decided per repository, by the desk.
 *
 * Signed tokens reference revocable grants. Codes are consumed once.
 * Changing the signing secret revokes every one of them at once.
 */
export class Auth {
  private readonly identify: (code: string) => Promise<User>;
  private readonly reviewerPassword: string | null;
  private failedReviewerSignIns: number[] = [];

  constructor(private readonly config: Config, private readonly signer: Signer, private readonly options: AuthOptions, private readonly state: State) {
    this.identify = options.identify ?? ((code) => this.identifyWithGitHub(code));
    const password = options.reviewerPassword ?? "";
    if (password && password.length < REVIEWER_PASSWORD_MIN) console.warn(`The reviewer password is shorter than ${REVIEWER_PASSWORD_MIN} characters, so the reviewer sign-in stays off.`);
    this.reviewerPassword = config.reviewerRepo && password.length >= REVIEWER_PASSWORD_MIN ? password : null;
  }

  /**
   * The reviewer's way in: a password instead of GitHub. Whoever knows it reaches one demo repository and nothing else,
   * which the desk enforces. Wrong guesses are counted for everyone together, so guessing is slow from any number of places.
   */
  private async reviewerSignIn(request: Request): Promise<Response> {
    if (!this.reviewerPassword) return new Response("Not found", { status: 404 });
    const signedIn = this.browserLogin(request);
    if (request.method === "GET") {
      return signedIn && isReviewer(signedIn)
        ? page("Signed in as the reviewer", `<p>You are signed in as <strong>${escapeHtml(REVIEWER.login)}</strong>, which reaches only <strong>${escapeHtml(this.config.reviewerRepo!)}</strong>.</p>
            <p>Now connect monban from the app you are reviewing it in, in this browser. You will be asked to approve the connection.</p>`)
        : this.reviewerForm();
    }

    const now = Date.now();
    this.failedReviewerSignIns = this.failedReviewerSignIns.filter((at) => now - at < REVIEWER_ATTEMPT_WINDOW_MS);
    if (this.failedReviewerSignIns.length >= REVIEWER_ATTEMPTS) return this.reviewerForm("Too many wrong attempts. Try again in 15 minutes.", 429);

    const form = await request.formData().catch(() => null);
    const same = (given: string, expected: string) => timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest());
    const nameOk = same(form?.get("username")?.toString() ?? "", REVIEWER.login);
    const passwordOk = same(form?.get("password")?.toString() ?? "", this.reviewerPassword);
    if (!nameOk || !passwordOk) {
      this.failedReviewerSignIns.push(now);
      return this.reviewerForm("That username and password do not match.", 401);
    }
    return new Response(null, { status: 303, headers: {
      Location: "/review",
      "Set-Cookie": setCookie(SESSION_COOKIE, this.signer.sign("session", { user: REVIEWER }, REVIEWER_SESSION_LIFETIME), REVIEWER_SESSION_LIFETIME),
    } });
  }

  private reviewerForm(problem = "", status = 200): Response {
    const field = "display:block;margin:.25rem 0 1rem;font-size:1rem;padding:.4rem;width:100%;box-sizing:border-box";
    return page("Reviewer sign-in", `
      <p>For people reviewing monban for an app directory. Everyone else signs in with GitHub, from the app they connect.</p>
      ${problem ? `<p style="color:#b00020">${escapeHtml(problem)}</p>` : ""}
      <form method="post" action="/review">
        <label>Username<input name="username" autocomplete="username" style="${field}"></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" style="${field}"></label>
        <button style="font-size:1rem;padding:.5rem 1.25rem">Sign in</button>
      </form>`, status);
  }

  async loginFor(token: string | null): Promise<User | null> {
    const access = this.signer.verify<{ user: User; grant: string }>("access", token);
    return validUser(access?.user) && await this.state.active(access.grant, access.user.id) ? access.user : null;
  }

  browserLogin(request: Request): User | null {
    const session = this.signer.verify<{ user: User }>("session", cookie(request, SESSION_COOKIE));
    return validUser(session?.user) ? session.user : null;
  }

  async connections(user: User): Promise<string> {
    return (await this.state.connections(user.id)).map(({id, name}) => {
      const ticket = this.signer.sign("disconnect", { actor: user.id, id }, 600);
      return `<form method="post" action="/disconnect"><input type="hidden" name="ticket" value="${ticket}">
        <button>Disconnect ${escapeHtml(name)}</button></form>`;
    }).join("");
  }

  private async disconnect(request: Request) {
    const user = this.browserLogin(request);
    const form = await request.formData().catch(() => null);
    const ticket = this.signer.verify<{actor: number; id: string}>("disconnect", form?.get("ticket")?.toString());
    if (!user || !ticket || ticket.actor !== user.id) return new Response("Forbidden", { status: 403 });
    await this.state.revoke(ticket.id, user.id);
    return new Response(null, { status: 303, headers: { Location: "/tasks" } });
  }

  /**
   * Sends a browser to GitHub to sign in, and back to `returnTo` afterwards.
   * The sign-in is tied to this browser by a cookie, so a link made elsewhere cannot finish it.
   */
  startBrowserSignIn(returnTo: string): Response {
    const nonce = crypto.randomUUID();
    const state = this.signer.sign("browser", { nonce: digest(nonce), return_to: returnTo }, 600);
    return new Response(null, {
      status: 302,
      headers: {
        Location: withQuery("https://github.com/login/oauth/authorize", {
          client_id: this.options.githubClientId,
          redirect_uri: `${this.options.publicUrl}/oauth/github/callback`,
          state,
        }),
        "Set-Cookie": setCookie(LOGIN_COOKIE, nonce, 600),
      },
    });
  }

  private async finishBrowserSignIn(request: Request, browser: { nonce: string; return_to: string }, code: string | null): Promise<Response> {
    if (!code || digest(cookie(request, LOGIN_COOKIE) ?? "") !== browser.nonce) {
      return page("Sign-in expired", "<p>Open the page again to sign in.</p>", 400);
    }
    let user: User;
    try {
      user = await this.identify(code);
      if (!validUser(user)) throw new Error("Missing GitHub identity");
    } catch (error) {
      console.warn(`GitHub sign-in failed: ${error}`);
      return page("Sign-in failed", "<p>GitHub did not confirm who you are. Open the page again to sign in.</p>", 502);
    }
    const headers = new Headers({ Location: browser.return_to.startsWith("/") && !browser.return_to.startsWith("//") ? browser.return_to : "/tasks" });
    headers.append("Set-Cookie", setCookie(SESSION_COOKIE, this.signer.sign("session", { user }, SESSION_LIFETIME), SESSION_LIFETIME));
    headers.append("Set-Cookie", setCookie(LOGIN_COOKIE, "", 0));
    return new Response(null, { status: 302, headers });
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
        return json({ resource: this.resourceUrl, authorization_servers: [base], bearer_methods_supported: ["header"], resource_name: "monban" });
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
      case "POST /disconnect": return this.disconnect(request);
      case "POST /oauth/register": return this.register(request);
      case "GET /review":
      case "POST /review": return this.reviewerSignIn(request);
      case "GET /oauth/authorize": return this.authorize(request, url);
      case "GET /oauth/github/callback": return this.githubCallback(request, url);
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
  private authorize(request: Request, url: URL): Response {
    const query = url.searchParams;
    const clientId = query.get("client_id") ?? "";
    const redirectUri = query.get("redirect_uri") ?? "";
    const client = this.signer.verify<{ redirect_uris: string[]; name: string }>("client", clientId);
    // Nothing is sent to a redirect URI until it is known to belong to the client.
    if (!client || !client.redirect_uris.includes(redirectUri)) return page("Unknown client", "<p>This client is not registered with monban, or the address it wants to return to is not the one it registered.</p>", 400);

    const back = (error: string) => Response.redirect(withQuery(redirectUri, { error, state: query.get("state") }), 302);
    if (query.get("response_type") !== "code") return back("unsupported_response_type");
    if (!query.get("code_challenge") || query.get("code_challenge_method") !== "S256") return back("invalid_request");

    const nonce = crypto.randomUUID();
    const asked = {
      browser: digest(nonce),
      client: digest(clientId), name: client.name, redirect_uri: redirectUri,
      state: query.get("state"), challenge: query.get("code_challenge"),
    };
    // The reviewer has already proved who they are with the password, so they are asked straight away.
    const signedIn = this.browserLogin(request);
    if (this.reviewerPassword && signedIn && isReviewer(signedIn)) {
      const consent = this.consentPage(asked, REVIEWER);
      consent.headers.append("Set-Cookie", setCookie(MCP_COOKIE, nonce, 600));
      return consent;
    }
    const pending = this.signer.sign("pending", asked, 600);
    const location = withQuery("https://github.com/login/oauth/authorize", {
      client_id: this.options.githubClientId,
      redirect_uri: `${this.options.publicUrl}/oauth/github/callback`,
      state: pending,
    });
    return new Response(null, { status: 302, headers: {
      Location: location, "Set-Cookie": setCookie(MCP_COOKIE, nonce, 600), "Cache-Control": "no-store",
    } });
  }

  /** Back from GitHub, knowing who signed in. They get a page that asks, and nothing else yet. */
  private async githubCallback(request: Request, url: URL): Promise<Response> {
    const browser = this.signer.verify<{ nonce: string; return_to: string }>("browser", url.searchParams.get("state"));
    if (browser) return this.finishBrowserSignIn(request, browser, url.searchParams.get("code"));

    const pending = this.signer.verify<Record<string, any>>("pending", url.searchParams.get("state"));
    const code = url.searchParams.get("code");
    if (!pending || !code || pending.browser !== digest(cookie(request, MCP_COOKIE) ?? "")) return page("Sign-in expired", "<p>Start again from the app you were connecting.</p>", 400);

    let user: User;
    try {
      user = await this.identify(code);
      if (!validUser(user)) throw new Error("Missing GitHub identity");
    } catch (error) {
      console.warn(`GitHub sign-in failed: ${error}`);
      return page("Sign-in failed", "<p>GitHub did not confirm who you are. Start again from the app you were connecting.</p>", 502);
    }

    const { kind: _kind, exp: _exp, ...asked } = pending;
    return this.consentPage(asked, user);
  }

  /** The page that asks. Nothing is issued until its button is pressed. */
  private consentPage(asked: Record<string, any>, user: User): Response {
    const consent = this.signer.sign("consent", { ...asked, user, nonce: crypto.randomUUID() }, 300);
    const host = new URL(asked.redirect_uri).host;
    const reach = isReviewer(user)
      ? `on the demo repository <strong>${escapeHtml(this.config.reviewerRepo ?? "")}</strong>`
      : "on the public repositories you maintain";
    return page("Connect to monban?", `
      <p>Signed in as <strong>${escapeHtml(user.login)}</strong>.</p>
      <p><strong>${escapeHtml(asked.name)}</strong> is asking to act as monban ${reach}: to read pending issues and pull requests there and to post monban's comments, labels and assignments.</p>
      <p>After you approve, you will be sent to <strong>${escapeHtml(host)}</strong>. If you did not start this from that app just now, close this page.</p>
      <form method="post" action="/oauth/approve"><input type="hidden" name="consent" value="${escapeHtml(consent)}">
      <button style="font-size:1rem;padding:.5rem 1.25rem">Approve</button></form>`);
  }

  /** They pressed the button. The client gets its one-time code. */
  private async approve(request: Request): Promise<Response> {
    const consent = this.signer.verify<Record<string, any>>("consent", (await request.formData().catch(() => null))?.get("consent")?.toString());
    if (!consent || !validUser(consent.user) || consent.browser !== digest(cookie(request, MCP_COOKIE) ?? "")
        || !await this.state.once(`consent:${consent.nonce}`, consent.exp * 1000)) {
      return page("Approval expired", "<p>Start again from the app you were connecting.</p>", 400);
    }

    const code = this.signer.sign("code", { client: consent.client, redirect_uri: consent.redirect_uri, challenge: consent.challenge, user: consent.user, name: consent.name, nonce: consent.nonce }, 120);
    return Response.redirect(withQuery(consent.redirect_uri, { code, state: consent.state }), 303);
  }

  private async token(request: Request): Promise<Response> {
    const contentType = request.headers.get("content-type") ?? "";
    const form: Record<string, string> = contentType.includes("json")
      ? await request.json().catch(() => ({})) as Record<string, string>
      : Object.fromEntries([...(await request.formData().catch(() => new FormData()))].map(([key, value]) => [key, String(value)]));

    if (!form || typeof form !== "object" || Object.values(form).some(value => typeof value !== "string")) {
      return oauthError("invalid_request", "Expected string fields.");
    }
    if (form.grant_type === "authorization_code") {
      const code = this.signer.verify<{client: string; name: string; nonce: string; user: User; exp: number; redirect_uri: string; challenge: string}>("code", form.code);
      const valid = code
        && code.client === digest(form.client_id ?? "")
        && code.redirect_uri === form.redirect_uri
        && code.challenge === digest(form.code_verifier ?? "");
      if (!valid || !validUser(code.user) || !await this.state.once(`code:${code.nonce}`, code.exp * 1000)) {
        return oauthError("invalid_grant", "The authorization code is invalid or expired.");
      }
      const grant = await this.state.grant(code.user.id, code.client, code.name, Date.now() + REFRESH_LIFETIME * 1000);
      return this.issue(code.user, grant, code.client, 0);
    }
    if (form.grant_type === "refresh_token") {
      const refresh = this.signer.verify<{ user: User; grant: string; client: string; generation: number }>("refresh", form.refresh_token);
      if (!refresh || !validUser(refresh.user) || refresh.client !== digest(form.client_id ?? "")
          || !await this.state.rotate(refresh.grant, refresh.client, refresh.generation, Date.now() + REFRESH_LIFETIME * 1000)) {
        return oauthError("invalid_grant", "The refresh token is invalid or expired.");
      }
      return this.issue(refresh.user, refresh.grant, refresh.client, refresh.generation + 1);
    }
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
  }

  private issue(user: User, grant: string, client: string, generation: number): Response {
    return json({
      access_token: this.signer.sign("access", { user, grant, generation }, ACCESS_LIFETIME),
      token_type: "Bearer",
      expires_in: ACCESS_LIFETIME,
      refresh_token: this.signer.sign("refresh", { user, grant, client, generation }, REFRESH_LIFETIME),
    });
  }

  private async identifyWithGitHub(code: string): Promise<User> {
    const exchange = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: this.options.githubClientId, client_secret: this.options.githubClientSecret, code }),
    });
    const { access_token: token, error } = await exchange.json() as { access_token?: string; error?: string };
    if (!token) throw new Error(`no token from GitHub (${error ?? exchange.status})`);

    const user = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${token}`, "User-Agent": "monban" } });
    if (!user.ok) throw new Error(`GitHub /user answered ${user.status}`);
    const { id, login } = await user.json() as User;
    return { id, login };
  }
}

function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function withQuery(base: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) if (value != null) url.searchParams.set(key, value);
  return url.toString();
}
