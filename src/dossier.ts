import type { Config } from "./config.ts";
import { GitHubError, type GitHub } from "./github.ts";
import type { Item } from "./item.ts";
import { MARKER_PATTERN, type Marker } from "./marker.ts";

const DIFF_LIMIT = 200_000;
/** How a description points at another issue of the same repository: `#12`, or its address. */
const REFERENCE = /(?:^|[^\w/])#(\d+)\b|github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)/gi;

const section = (name: string, text: string) => `<${name}>\n${text}\n</${name}>`;

/** Collects what the reader needs to know about one item, as plain text. */
export class Dossier {
  constructor(
    private readonly github: GitHub,
    private readonly config: Config,
    private readonly botLogin: string,
  ) {}

  async build(item: Item, previous: Marker | null): Promise<string> {
    const parts = [
      this.header(item, previous),
      section("author_facts", await this.authorFacts(item)),
      section("description", item.body || "(empty)"),
      ...(await this.linkedIssues(item)),
    ];
    if (item.isPullRequest) {
      parts.push(section("changed_files", await this.changedFiles(item)), section("diff", await this.diff(item)));
    }
    parts.push(section("conversation", this.conversation(item)));
    return parts.join("\n\n");
  }

  private header(item: Item, previous: Marker | null): string {
    const lines = [
      `Repository: ${item.repo}`,
      `Kind: ${item.kind}`,
      `Number: ${item.number}`,
      `Title: ${item.title}`,
      `Author: ${item.author} (association with this repository: ${item.issue.author_association})`,
      `Opened: ${item.issue.created_at}`,
    ];
    if (previous) {
      lines.push(
        `monban checked this before and its verdict was \`${previous.verdict}\`. ` +
          `It has written ${previous.authorComments} comment(s) to the author so far; the limit is ${this.config.maxAuthorComments}. ` +
          "Those comments are in the conversation below.",
      );
    }
    return lines.join("\n");
  }

  /** Facts about the author that are counted, not judged. */
  private async authorFacts(item: Item): Promise<string> {
    const login = item.author;
    const count = async (query: string) => (await this.github.get("/search/issues", { q: `is:public ${query}`, per_page: 1 })).total_count;
    try {
      const user = await this.github.get(`/users/${login}`);
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const recent = await this.github.get("/search/issues", { q: `is:public author:${login} type:pr created:>=${since}`, per_page: 100 });
      const repos = [...new Set<string>(recent.items.map((pull: any) => pull.repository_url.split("/").slice(-2).join("/")))];
      const pullsHere = await count(`repo:${item.repo} author:${login} type:pr`);
      const mergedHere = await count(`repo:${item.repo} author:${login} type:pr is:merged`);
      const issuesHere = await count(`repo:${item.repo} author:${login} type:issue`);
      const sample = repos.length ? ` (${repos.slice(0, 15).join(", ")}${repos.length > 15 ? ", ..." : ""})` : "";

      return [
        `GitHub account created: ${user.created_at}`,
        `In this repository: ${pullsHere} pull request(s) opened, ${mergedHere} of them merged; ${issuesHere} issue(s) opened.`,
        `Across public GitHub repositories in the last 30 days: ${recent.total_count} pull request(s) opened.`,
        `Repositories among the newest ${recent.items.length} of those: ${repos.length} different one(s)${sample}.`,
      ].join("\n");
    } catch (error) {
      if (error instanceof GitHubError) return "(could not be collected)";
      throw error;
    }
  }

  private async linkedIssues(item: Item): Promise<string[]> {
    // Whatever the description points at, not only what it says it closes: the issue a change grew out of is often just mentioned.
    const mentioned = [...item.body.matchAll(REFERENCE)]
      .filter((match) => match[1] || match[2]!.toLowerCase() === item.repo.toLowerCase())
      .map((match) => Number(match[1] ?? match[3]));
    const numbers = [...new Set(mentioned)].filter((number) => number !== item.number).slice(0, 5);
    const sections: string[] = [];
    for (const number of numbers) {
      try {
        const linked = await this.github.get(`/repos/${item.repo}/issues/${number}`);
        // The talk on the issue matters as much as its text: it is where a maintainer says a change is wanted.
        const comments: any[] = await this.github.list(`/repos/${item.repo}/issues/${number}/comments`, {}, undefined, 1);
        const talk = comments
          .filter((comment) => comment.user?.type !== "Bot")
          .slice(0, 30)
          .map((comment) => `[${comment.user?.login}, ${comment.author_association}, ${comment.created_at}]\n${(comment.body ?? "").slice(0, 2000)}`);
        sections.push(section("referenced_issue", [
          `${linked.pull_request ? "Pull request" : "Issue"} #${number} "${linked.title}" opened by ${linked.user?.login} on ${linked.created_at}, now ${linked.state}`,
          (linked.body ?? "").slice(0, 8000),
          ...(talk.length ? ["Comments on it:", ...talk] : []),
        ].join("\n\n")));
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
      }
    }
    return sections;
  }

  private async changedFiles(item: Item): Promise<string> {
    const files = await this.github.list(`/repos/${item.repo}/pulls/${item.number}/files`);
    return files.map((file) => `${file.filename} (+${file.additions} -${file.deletions})`).join("\n");
  }

  private async diff(item: Item): Promise<string> {
    const text: string = await this.github.get(`/repos/${item.repo}/pulls/${item.number}`, {}, "application/vnd.github.diff");
    if (text.length <= DIFF_LIMIT) return text;

    return `${text.slice(0, DIFF_LIMIT)}\n\n[The diff is ${text.length} characters long and only the first ${DIFF_LIMIT} are shown.]`;
  }

  private conversation(item: Item): string {
    const speaker = (user: any) => {
      if (user?.login === this.botLogin) return "monban (an earlier first-pass check)";
      if (user?.type === "Bot") return `${user.login} (another bot)`;
      return `${user?.login} (${user?.login === item.author ? "the author" : "someone else"})`;
    };
    const entries = [
      ...item.comments.map((comment) => `[${comment.created_at}] ${speaker(comment.user)}:\n${String(comment.body ?? "").replace(MARKER_PATTERN, "").trim()}`),
      ...item.reviews.filter((review) => review.body).map((review) => `[${review.submitted_at}] ${speaker(review.user)} (review, ${review.state}):\n${review.body}`),
    ];
    return entries.length ? entries.join("\n\n---\n\n") : "(no comments yet)";
  }
}
