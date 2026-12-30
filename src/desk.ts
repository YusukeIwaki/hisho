import { createHash } from "node:crypto";
import { isReviewer, type User } from "./auth.ts";
import type { State } from "./state.ts";
import type { Signer } from "./signed.ts";
import type { AuditEntry, AuditLog } from "./audit.ts";
import { rulesFor, RULES_FILE } from "./briefing.ts";
import { VERDICTS, type Config, type VerdictName } from "./config.ts";
import { Dossier } from "./dossier.ts";
import { Gate } from "./gate.ts";
import { publicRepo, GitHubError, type GitHub } from "./github.ts";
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

interface Ticket { actor: number; snapshot: string; at: number }

function snapshot(item: Item, repoId: number, rules: string | null) {
  const entries = [...item.comments, ...item.reviews].map(c =>
    [c.id, c.user?.id, c.body, c.updated_at, c.state, c.author_association]);
  return createHash("sha256").update(JSON.stringify([
    repoId, item.repo.toLowerCase(), item.number, item.issue.id, item.author,
    item.title, item.body, item.headSha, entries, rules,
  ])).digest("hex");
}

const NOT_YOURS = "Not found. monban is not installed on that repository, you do not have write access to it, or the number does not exist there.";

/**
 * What the four MCP tools do. No AI in here: it finds work, describes it, and applies a verdict within fixed limits.
 * Every call is made for one signed-in GitHub user, and reaches only repositories that user can write to.
 */
export class Desk {
  constructor(
    private readonly config: Config,
    private readonly app: Installations,
    private readonly signer: Signer,
    private readonly state: State,
    private readonly audit: AuditLog,
  ) {}

  /** History is visible only while the same user still maintains that public repository. */
  async recent(user: User, limit = 50): Promise<AuditEntry[]> {
    const entries = await this.audit.recent(user.id, limit);
    const allowed = new Map<string, number>();
    for (const { repo } of entries) {
      if (allowed.has(repo)) continue;
      try {
        const github = await this.app.forRepo(repo);
        allowed.set(repo, await this.repositoryId(github, repo, user) ?? 0);
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        allowed.set(repo, 0);
      }
    }
    return entries.filter(e => e.actorId === user.id && e.repoId > 0 && allowed.get(e.repo) === e.repoId);
  }

  /** The same, as text for an agent. */
  async recentText(user: User): Promise<string> {
    const entries = await this.recent(user);
    if (!entries.length) return "monban has not done anything for you yet.";
    return entries.map((entry) => [
      `- ${entry.at.toISOString()} ${entry.repo} #${entry.number} (${entry.kind} by ${entry.author}): ${entry.verdict}${entry.dryRun ? " (dry run)" : ""}`,
      `  ${entry.title}`,
      `  why: ${entry.reason.replace(/\s+/g, " ")}`,
      `  did: ${entry.actions.join("; ")}`,
      ...(entry.comment ? [`  wrote: ${entry.comment.replace(/\s+/g, " ")}`] : []),
      `  ${entry.url}`,
    ].join("\n")).join("\n");
  }

  /** Never infer ownership from a path or retain positive permissions across requests. */
  private async repositoryId(github: GitHub, repo: string, user: User): Promise<number | null> {
    try {
      const metadata = await github.get(`/repos/${repo}`);
      if (!publicRepo(metadata, repo)) return null;
      // The reviewer is nobody on GitHub. They reach the demo repository and no other.
      if (isReviewer(user)) return repo.toLowerCase() === this.config.reviewerRepo?.toLowerCase() ? metadata.id : null;
      const result = await github.get(`/repos/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`);
      if (result.user?.id !== user.id || !["admin", "write"].includes(result.permission)) return null;
      return metadata.id;
    } catch (error) {
      if (error instanceof GitHubError && [403, 404].includes(error.status)) return null;
      throw error;
    }
  }

  /** Who a ready item is handed to. The reviewer has no GitHub account, so there it is the demo repository's owner. */
  private maintainerFor(user: User, repo: string): string {
    return isReviewer(user) ? repo.split("/")[0]! : user.login;
  }

  /** Open issues and pull requests that need a first-pass check now, on the repositories the user maintains. */
  async pending(user: User): Promise<string> {
    const gate = new Gate(this.config, await this.app.botLogin(), isReviewer(user));
    const since = new Date(Date.now() - this.config.lookbackDays * 86_400_000).toISOString();
    const waiting: string[] = [];

    for (const { repo, github } of await this.app.repositories()) {
      const repoId = await this.repositoryId(github, repo, user);
      if (!repoId) continue;
      const candidates: string[] = [];
      for (const issue of await github.list(`/repos/${repo}/issues`, { state: "open", since, sort: "updated" })) {
        if (gate.standBackReasonFromIssue(new Item(repo, issue))) continue;

        const item = await Item.fetch(github, repo, issue);
        const decision = gate.decide(item);
        if (decision.check) candidates.push(`- ${repo} #${item.number} (${item.kind} by ${item.author}): ${item.title} [${decision.reason}]`);
      }
      if (candidates.length && await this.repositoryId(github, repo, user) === repoId) waiting.push(...candidates);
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

  /** Everything known about one item, and the ticket a verdict on it has to carry. */
  async open(user: User, repo: string, number: number): Promise<string> {
    const { github, item, gate, botLogin, repoId } = await this.load(user, repo, number);
    const at = Date.now();
    const decision = gate.decide(item);
    if (!decision.check) throw new Refusal(`${item.ref} does not need a check: ${decision.reason}.`);

    const dossier = await new Dossier(github, this.config, botLogin).build(item, decision.previous);
    // Read from the default branch, so a pull request cannot rewrite the rules it is judged by.
    const rules = await github.file(repo, RULES_FILE);
    if (await this.repositoryId(github, repo, user) !== repoId) throw new Refusal(NOT_YOURS);
    const ticket = this.signer.sign("ticket", { actor: user.id, snapshot: snapshot(item, repoId, rules), at }, TICKET_LIFETIME_MS / 1000);
    return `Ticket: ${ticket}\n\n${dossier}`;
  }

  /** The policy and the repository's own rules, for one item the user could check. */
  async rules(user: User, repo: string, number: number): Promise<string> {
    const { github, item, repoId } = await this.load(user, repo, number);
    // Read from the default branch, so a pull request cannot rewrite the rules it is judged by.
    const rules = await github.file(item.repo, RULES_FILE);
    if (await this.repositoryId(github, item.repo, user) !== repoId) throw new Refusal(NOT_YOURS);
    return rulesFor(this.config, item.repo, rules);
  }

  /** Applies a verdict: labels, assignment and at most one comment, all under monban's name. */
  async submit(user: User, submission: Submission): Promise<string> {
    if (!VERDICTS.includes(submission.verdict)) throw new Refusal(`verdict must be one of ${VERDICTS.join(", ")}.`);
    const text = submission.verdict === "ready" ? submission.noteForMaintainer : submission.messageToAuthor;
    if (!text.trim()) {
      throw new Refusal(submission.verdict === "ready" ? "note_for_maintainer is required for ready." : "message_to_author is required for this verdict.");
    }

    if (!REPO_NAME.test(submission.repo) || submission.repo.length > 255) throw new Refusal("repo must look like owner/name.");
    const key = `item:${submission.repo.toLowerCase()}:${submission.number}`;
    if (!await this.state.once(key, Date.now() + TICKET_LIFETIME_MS)) throw new Refusal("A check is already running.");
    try {
      return await this.apply(user, submission);
    } finally {
      await this.state.release(key);
    }
  }

  private async apply(user: User, submission: Submission): Promise<string> {
    const { github, item, gate, repoId } = await this.load(user, submission.repo, submission.number);
    const decision = gate.decide(item);
    if (!decision.check) throw new Refusal(`Nothing was done: ${item.ref} no longer needs a check (${decision.reason}).`);

    const ticket = this.signer.verify<Ticket>("ticket", submission.ticket);
    if (!ticket || ticket.actor !== user.id || ticket.snapshot !== snapshot(item, repoId, await github.file(item.repo, RULES_FILE))) {
      throw new Refusal("Invalid ticket or the item changed. Call get_item again.");
    }
    if (await this.repositoryId(github, item.repo, user) !== repoId) throw new Refusal(NOT_YOURS);
    const reply = new Reply(this.config, this.maintainerFor(user, item.repo));
    const plan = reply.plan(item, submission, decision.previous, new Date(ticket.at));
    let assignmentFailed = false;
    if (!this.config.dryRun) {
      const version = `snapshot:${ticket.snapshot}`;
      if (!await this.state.once(version, Date.now() + TICKET_LIFETIME_MS)) throw new Refusal("Already submitted.");
      try {
        assignmentFailed = !await reply.carryOut(github, item, plan);
      } catch (error) {
        await this.state.release(version);
        throw error;
      }
    }
    if (assignmentFailed) plan.assignees = [];
    const warning = "Assignment failed. Assign yourself manually.";
    // GitHub has already been written to, so a log that cannot be reached must not turn this into a failure.
    await this.audit.record({
      at: new Date(), actor: user.login, actorId: user.id, repoId, repo: item.repo, number: item.number, kind: item.kind, title: item.title, author: item.author,
      verdict: plan.verdict, reason: submission.reason, actions: assignmentFailed ? [...steps(plan), warning] : steps(plan), url: item.url, dryRun: this.config.dryRun,
      comment: (plan.comment ?? "").replace(MARKER_PATTERN, "").split("\n---\n")[0]!.trim(),
    }).catch((error) => console.error(`audit log: ${item.ref} for ${user.id} was not recorded: ${error}`));
    return describe(item, plan, this.config.dryRun) + (assignmentFailed ? "\n" + warning : "");
  }

  private async load(user: User, repo: string, number: number) {
    if (!REPO_NAME.test(repo)) throw new Refusal("repo must look like owner/name.");
    const github = await this.app.forRepo(repo).catch((error) => {
      if (error instanceof GitHubError && error.status === 404) throw new Refusal(NOT_YOURS);
      throw error;
    });
    // The same answer as for a repository monban is not on, so nobody learns where it is installed.
    const repoId = await this.repositoryId(github, repo, user);
    if (!repoId) throw new Refusal(NOT_YOURS);
    const issue = await github.get(`/repos/${repo}/issues/${number}`);
    if (issue.state !== "open") throw new Refusal(`${repo}#${number} is closed.`);

    const botLogin = await this.app.botLogin();
    return { github, repoId, botLogin, gate: new Gate(this.config, botLogin, isReviewer(user)), item: await Item.fetch(github, repo, issue) };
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
    ? `Dry run: nothing was written. With dry_run off, monban would have done this on ${item.ref}:`
    : `Done on ${item.ref}:`;
  const comment = plan.comment ? `\n\n${plan.comment.replace(MARKER_PATTERN, "").trim()}` : "";
  return `${heading} ${steps(plan).join("; ")}.${comment}`;
}
