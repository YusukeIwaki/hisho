import { MemoryAuditLog, type AuditEntry, type AuditLog } from "./audit.ts";
import { briefingFor, RULES_FILE } from "./briefing.ts";
import { VERDICTS, type Config, type VerdictName } from "./config.ts";
import { Dossier } from "./dossier.ts";
import { Gate } from "./gate.ts";
import { GitHubError, type GitHub } from "./github.ts";
import { Item } from "./item.ts";
import { MARKER_PATTERN } from "./marker.ts";
import { Reply, type Plan } from "./reply.ts";

/** The part of the GitHub App that the desk relies on. */
export interface Installations {
  botLogin(): Promise<string>;
  repositories(): Promise<{ repo: string; github: GitHub }[]>;
  forRepo(repo: string): Promise<GitHub>;
}

export interface Submission {
  repo: string;
  number: number;
  ticket: string;
  verdict: VerdictName;
  reason: string;
  messageToAuthor: string;
  noteForMaintainer: string;
}

/** A request that cannot be carried out, with a reason the agent can act on. */
export class Refusal extends Error {}

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;
const TICKET_LIFETIME_MS = 6 * 3_600_000;

const ACCESS_CACHE_MS = 5 * 60_000;
const NOT_YOURS = "Not found. hisho is not installed on that repository, you do not have write access to it, or the number does not exist there.";

/**
 * What the three MCP tools do. No AI in here: it finds work, describes it, and applies a verdict within fixed limits.
 * Every call is made for one signed-in GitHub user, and reaches only repositories that user can write to.
 */
export class Desk {
  private readonly access = new Map<string, { allowed: boolean; until: number }>();

  constructor(
    private readonly config: Config,
    private readonly app: Installations,
    private readonly audit: AuditLog = new MemoryAuditLog(),
  ) {}

  /** What hisho did for this user, newest first. Read from the audit log, not from GitHub. */
  recent(user: string, limit = 50): Promise<AuditEntry[]> {
    return this.audit.recent(user, limit);
  }

  /** The same, as text for an agent. */
  async recentText(user: string): Promise<string> {
    const entries = await this.recent(user);
    if (!entries.length) return "hisho has not done anything for you yet.";
    return entries.map((entry) => [
      `- ${entry.at.toISOString()} ${entry.repo} #${entry.number} (${entry.kind} by ${entry.author}): ${entry.verdict}${entry.dryRun ? " (dry run)" : ""}`,
      `  ${entry.title}`,
      `  why: ${entry.reason.replace(/\s+/g, " ")}`,
      `  did: ${entry.actions.join("; ")}`,
      ...(entry.comment ? [`  wrote: ${entry.comment.replace(/\s+/g, " ")}`] : []),
      `  ${entry.url}`,
    ].join("\n")).join("\n");
  }

  /** Whether the user maintains the repository: its owner, or anyone GitHub lets write to it. */
  private async maintains(github: GitHub, repo: string, user: string): Promise<boolean> {
    if (repo.split("/")[0]!.toLowerCase() === user.toLowerCase()) return true;

    const key = `${user.toLowerCase()} ${repo.toLowerCase()}`;
    const cached = this.access.get(key);
    if (cached && cached.until > Date.now()) return cached.allowed;

    let allowed = false;
    try {
      const { permission } = await github.get(`/repos/${repo}/collaborators/${encodeURIComponent(user)}/permission`);
      allowed = permission === "admin" || permission === "write";
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 404)) throw error;
    }
    this.access.set(key, { allowed, until: Date.now() + ACCESS_CACHE_MS });
    return allowed;
  }

  /** Open issues and pull requests that need a first-pass check now, on the repositories the user maintains. */
  async pending(user: string): Promise<string> {
    const gate = new Gate(this.config, await this.app.botLogin());
    const since = new Date(Date.now() - this.config.lookbackDays * 86_400_000).toISOString();
    const waiting: string[] = [];

    for (const { repo, github } of await this.app.repositories()) {
      if (!await this.maintains(github, repo, user)) continue;
      for (const issue of await github.list(`/repos/${repo}/issues`, { state: "open", since, sort: "updated" })) {
        if (gate.standBackReasonFromIssue(new Item(repo, issue))) continue;

        const item = await Item.fetch(github, repo, issue);
        const decision = gate.decide(item);
        if (decision.check) waiting.push(`- ${repo} #${item.number} (${item.kind} by ${item.author}): ${item.title} [${decision.reason}]`);
      }
    }

    if (!waiting.length) return "Nothing needs a first-pass check.";
    const shown = waiting.slice(0, this.config.maxItemsPerRun);
    const rest = waiting.length - shown.length;
    return [
      `${shown.length} item(s) need a first-pass check. Call get_item for each.`,
      ...shown,
      ...(rest > 0 ? [`${rest} more will be listed after these are done.`] : []),
    ].join("\n");
  }

  /** Instructions, policy and everything known about one item. */
  async open(user: string, repo: string, number: number): Promise<string> {
    const { github, item, gate, botLogin } = await this.load(user, repo, number);
    const ticket = new Date().toISOString();
    const decision = gate.decide(item);
    if (!decision.check) throw new Refusal(`${item.ref} does not need a check: ${decision.reason}.`);

    const dossier = await new Dossier(github, this.config, botLogin).build(item, decision.previous);
    // Read from the default branch, so a pull request cannot rewrite the rules it is judged by.
    const rules = await github.file(repo, RULES_FILE);
    return briefingFor(this.config, user, item, rules, dossier, ticket);
  }

  /** Applies a verdict: labels, assignment and at most one comment, all under hisho's name. */
  async submit(user: string, submission: Submission): Promise<string> {
    if (!VERDICTS.includes(submission.verdict)) throw new Refusal(`verdict must be one of ${VERDICTS.join(", ")}.`);
    const checkedAt = new Date(submission.ticket);
    const age = Date.now() - checkedAt.getTime();
    if (Number.isNaN(age) || age < 0 || age > TICKET_LIFETIME_MS) {
      throw new Refusal("The ticket is missing or too old. Call get_item again and decide from what it returns.");
    }
    const text = submission.verdict === "ready" ? submission.noteForMaintainer : submission.messageToAuthor;
    if (!text.trim()) {
      throw new Refusal(submission.verdict === "ready" ? "note_for_maintainer is required for ready." : "message_to_author is required for this verdict.");
    }

    const { github, item, gate } = await this.load(user, submission.repo, submission.number);
    const decision = gate.decide(item);
    if (!decision.check) throw new Refusal(`Nothing was done: ${item.ref} no longer needs a check (${decision.reason}).`);

    const reply = new Reply(this.config, user);
    const plan = reply.plan(item, submission, decision.previous, checkedAt);
    if (!this.config.dryRun) await reply.carryOut(github, item, plan);
    console.log(`${item.ref} for ${user}: ${plan.verdict}${this.config.dryRun ? " (dry run)" : ""} - ${submission.reason}`);
    // GitHub has already been written to, so a log that cannot be reached must not turn this into a failure.
    await this.audit.record({
      at: new Date(), actor: user, repo: item.repo, number: item.number, kind: item.kind, title: item.title, author: item.author,
      verdict: plan.verdict, reason: submission.reason, actions: steps(plan), url: item.url, dryRun: this.config.dryRun,
      comment: (plan.comment ?? "").replace(MARKER_PATTERN, "").split("\n---\n")[0]!.trim(),
    }).catch((error) => console.error(`audit log: ${item.ref} for ${user} was not recorded: ${error}`));
    return describe(item, plan, this.config.dryRun);
  }

  private async load(user: string, repo: string, number: number) {
    if (!REPO_NAME.test(repo)) throw new Refusal("repo must look like owner/name.");
    const github = await this.app.forRepo(repo).catch((error) => {
      if (error instanceof GitHubError && error.status === 404) throw new Refusal(NOT_YOURS);
      throw error;
    });
    // The same answer as for a repository hisho is not on, so nobody learns where it is installed.
    if (!await this.maintains(github, repo, user)) throw new Refusal(NOT_YOURS);
    const issue = await github.get(`/repos/${repo}/issues/${number}`);
    if (issue.state !== "open") throw new Refusal(`${repo}#${number} is closed.`);

    const botLogin = await this.app.botLogin();
    return { github, botLogin, gate: new Gate(this.config, botLogin), item: await Item.fetch(github, repo, issue) };
  }
}

/** What a plan does on GitHub, one phrase per action. */
function steps(plan: Plan): string[] {
  return [
    ...(plan.assignees.length ? [`assigned ${plan.assignees.join(", ")}`] : []),
    ...(plan.labelsToAdd.length ? [`added label "${plan.labelsToAdd.join('", "')}"`] : []),
    ...(plan.labelsToRemove.length ? [`removed label "${plan.labelsToRemove.join('", "')}"`] : []),
    plan.comment ? "posted a comment" : "posted no comment (the limit for this item is reached)",
  ];
}

function describe(item: Item, plan: Plan, dryRun: boolean): string {
  const heading = dryRun
    ? `Dry run: nothing was written. With dry_run off, hisho would have done this on ${item.ref}:`
    : `Done on ${item.ref}:`;
  const comment = plan.comment ? `\n\n${plan.comment.replace(MARKER_PATTERN, "").trim()}` : "";
  return `${heading} ${steps(plan).join("; ")}.${comment}`;
}
