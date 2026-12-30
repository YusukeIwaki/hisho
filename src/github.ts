import { createSign } from "node:crypto";

export class GitHubError extends Error {
  constructor(readonly status: number, message: string) {
    super(`GitHub API ${status}: ${message}`);
  }
}

type Params = Record<string, string | number>;

/** A small GitHub REST client: only what monban needs. */
export class GitHub {
  constructor(private readonly token: string) {}

  get(path: string, params: Params = {}, accept = "application/vnd.github+json"): Promise<any> {
    const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])).toString();
    return this.request("GET", query ? `${path}?${query}` : path, undefined, accept);
  }

  /** A file from the default branch of a repository, or null when it is not there. */
  async file(repo: string, path: string): Promise<string | null> {
    try {
      return await this.request("GET", `/repos/${repo}/contents/${path}`, undefined, "application/vnd.github.raw", true);
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  post(path: string, body: unknown = {}): Promise<any> { return this.request("POST", path, body); }
  patch(path: string, body: unknown = {}): Promise<any> { return this.request("PATCH", path, body); }
  delete(path: string): Promise<any> { return this.request("DELETE", path); }

  /** Every page of a list endpoint. `key` names the array inside an object response. */
  async list(path: string, params: Params = {}, key?: string, maxPages = 10): Promise<any[]> {
    const all: any[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const result = await this.get(path, { ...params, per_page: 100, page });
      const rows: any[] = key ? result[key] : result;
      all.push(...rows);
      if (rows.length < 100) break;
    }
    return all;
  }

  private async request(method: string, path: string, body?: unknown, accept = "application/vnd.github+json", raw = false): Promise<any> {
    const response = await fetch(`https://api.github.com${path}`, {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "monban",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    if (response.status >= 300 && response.status < 400) throw new GitHubError(404, "Moved");
    if (!response.ok) throw new GitHubError(response.status, text.slice(0, 300));
    if (raw || !(response.headers.get("content-type") ?? "").includes("json")) return text;
    return text ? JSON.parse(text) : null;
  }
}

/** A JSON Web Token that identifies the GitHub App itself. */
export function appJwt(appId: string, privateKeyPem: string, now = Date.now()): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const seconds = Math.floor(now / 1000);
  const signedPart = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
  const signature = createSign("RSA-SHA256").update(signedPart).sign(privateKeyPem, "base64url");
  return `${signedPart}.${signature}`;
}

export function publicRepo(repository: any, repo: string): boolean {
  return repository?.private === false && repository.visibility === "public" && repository.archived === false
    && Number.isSafeInteger(repository.id) && repository.id > 0
    && repository.full_name?.toLowerCase() === repo.toLowerCase();
}

/** The GitHub App: finds where it is installed and hands out a client for each repository. */
export class App {
  private readonly tokens = new Map<number, { token: string; expiresAt: number }>();
  private login?: string;

  constructor(private readonly appId: string, private readonly privateKeyPem: string) {}

  private asApp(): GitHub { return new GitHub(appJwt(this.appId, this.privateKeyPem)); }

  /** The name the app's comments appear under, e.g. `monbanapp[bot]`. */
  async botLogin(): Promise<string> {
    this.login ??= `${(await this.asApp().get("/app")).slug}[bot]`;
    return this.login;
  }

  /** Every repository the app is installed on, with a client that can act there. */
  async repositories(): Promise<{ repo: string; github: GitHub }[]> {
    const found: { repo: string; github: GitHub }[] = [];
    for (const installation of await this.asApp().list("/app/installations")) {
      if (installation.suspended_at) continue;
      const github = await this.forInstallation(installation.id);
      for (const repository of await github.list("/installation/repositories", {}, "repositories")) {
        if (publicRepo(repository, repository.full_name)) found.push({ repo: repository.full_name, github });
      }
    }
    return found;
  }

  /** A client for one repository. Fails with 404 when the app is not installed there. */
  async forRepo(repo: string): Promise<GitHub> {
    const installation = await this.asApp().get(`/repos/${repo}/installation`);
    return this.forInstallation(installation.id);
  }

  private async forInstallation(id: number): Promise<GitHub> {
    const cached = this.tokens.get(id);
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return new GitHub(cached.token);

    const issued = await this.asApp().post(`/app/installations/${id}/access_tokens`);
    this.tokens.set(id, { token: issued.token, expiresAt: Date.parse(issued.expires_at) });
    return new GitHub(issued.token);
  }
}
