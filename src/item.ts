import { createHash } from "node:crypto";
import type { GitHub } from "./github.ts";

const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

/** Whether GitHub says the writer of an issue, comment or review belongs to the repository. */
export function isTrusted(association: string | undefined): boolean {
  return TRUSTED_ASSOCIATIONS.includes(association ?? "");
}

/** One open issue or pull request, with the conversation around it. */
export class Item {
  constructor(
    readonly repo: string,
    readonly issue: any,
    readonly comments: any[] = [],
    readonly reviews: any[] = [],
    readonly headSha: string | null = null,
  ) {}

  /** Fetches what the issue itself does not carry. */
  static async fetch(github: GitHub, repo: string, issue: any): Promise<Item> {
    const comments = await github.list(`/repos/${repo}/issues/${issue.number}/comments`);
    if (!issue.pull_request) return new Item(repo, issue, comments);

    const reviews = await github.list(`/repos/${repo}/pulls/${issue.number}/reviews`);
    const pull = await github.get(`/repos/${repo}/pulls/${issue.number}`);
    return new Item(repo, issue, comments, reviews, pull.head.sha);
  }

  get number(): number { return this.issue.number; }
  get title(): string { return this.issue.title ?? ""; }
  get body(): string { return this.issue.body ?? ""; }
  get url(): string { return this.issue.html_url; }
  get author(): string { return this.issue.user?.login ?? ""; }
  get isPullRequest(): boolean { return Boolean(this.issue.pull_request); }
  get isDraft(): boolean { return this.issue.draft === true; }
  get kind(): string { return this.isPullRequest ? "pull request" : "issue"; }
  get ref(): string { return `${this.repo}#${this.number}`; }
  get authorIsBot(): boolean { return this.issue.user?.type === "Bot"; }
  get authorIsTrusted(): boolean { return isTrusted(this.issue.author_association); }
  get labelNames(): string[] { return (this.issue.labels ?? []).map((label: any) => label.name); }
  get assigneeLogins(): string[] { return (this.issue.assignees ?? []).map((user: any) => user.login); }

  /** Changes when the author rewrites the title or the description. */
  get bodyDigest(): string {
    return createHash("sha256").update(`${this.title}\n${this.body}`).digest("hex").slice(0, 12);
  }
}
