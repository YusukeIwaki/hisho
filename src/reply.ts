import type { Config, VerdictName } from "./config.ts";
import { GitHubError, type GitHub } from "./github.ts";
import type { Item } from "./item.ts";
import { Marker } from "./marker.ts";

export interface Verdict {
  verdict: VerdictName;
  reason: string;
  messageToAuthor: string;
  noteForMaintainer: string;
}

export interface Plan {
  verdict: VerdictName;
  labelsToAdd: string[];
  labelsToRemove: string[];
  assignees: string[];
  comment: string | null;
  /** Out of comments: the new state is recorded in the last comment without posting another. */
  markerUpdate: { commentId: number; body: string } | null;
}

/** Text written by the agent is posted in public, so it gets no mentions and no hidden markup. */
export function defuse(text: string): string {
  return text.replace(/<!--[\s\S]*?(-->|$)/g, "").replace(/@(?=\w)/g, "@\u200B").trim().slice(0, 4000);
}

/** Turns a verdict into labels, an assignment and at most one comment. */
export class Reply {
  /** `maintainer` is the person monban is working for on this item: the one a ready item is handed to. */
  constructor(private readonly config: Config, private readonly maintainer: string) {}

  plan(item: Item, verdict: Verdict, previous: Marker | null, checkedAt: Date): Plan {
    const { config } = this;
    const name = verdict.verdict;
    const label = config.label(name);
    let written = previous?.authorComments ?? 0;
    const speaks = name === "ready" || written < config.maxAuthorComments;
    if (speaks && name !== "ready") written += 1;
    const marker = new Marker(name, written, item.headSha, item.bodyDigest, checkedAt);

    return {
      verdict: name,
      labelsToAdd: item.labelNames.includes(label) ? [] : [label],
      labelsToRemove: item.labelNames.filter((existing) => existing !== label && config.verdictLabels.includes(existing)),
      assignees: name === "ready" && config.notify !== "mention" ? [this.maintainer] : [],
      comment: speaks ? this.commentText(verdict, marker, written >= config.maxAuthorComments) : null,
      markerUpdate: !speaks && previous?.commentId && previous.commentBody
        ? { commentId: previous.commentId, body: marker.replaceIn(previous.commentBody) }
        : null,
    };
  }

  /** Record the verdict before assigning, so a failed comment leaves the item pending. */
  async carryOut(github: GitHub, item: Item, plan: Plan): Promise<boolean> {
    const base = `/repos/${item.repo}/issues/${item.number}`;
    for (const label of plan.labelsToRemove) {
      try {
        await github.delete(`${base}/labels/${encodeURIComponent(label)}`);
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error; // someone already removed it
      }
    }
    if (plan.labelsToAdd.length) await github.post(`${base}/labels`, { labels: plan.labelsToAdd });
    if (plan.markerUpdate) await github.patch(`/repos/${item.repo}/issues/comments/${plan.markerUpdate.commentId}`, { body: plan.markerUpdate.body });
    if (plan.comment) await github.post(`${base}/comments`, { body: plan.comment });
    if (plan.assignees.length) {
      try {
        await github.post(`${base}/assignees`, { assignees: plan.assignees });
      } catch {
        return false;
      }
    }
    return true;
  }

  private commentText(verdict: Verdict, marker: Marker, last: boolean): string {
    const { config } = this;
    const cc = config.notify === "assign" ? "" : ` cc @${this.maintainer}`;
    const body = marker.verdict === "ready"
      ? `Ready for review.${cc} ${defuse(verdict.noteForMaintainer)}`
      : defuse(verdict.messageToAuthor);

    // Kept to one line: the comment should read like a short note, but never like the maintainer wrote it.
    const footer = [`monban, an AI assistant doing the first check here, not the maintainer · [policy](${config.policyUrl})`];
    if (marker.verdict !== "ready" && last) footer.push("· last comment from me, replies are still read");
    return [body, "---", `<sub>${footer.join(" ")}</sub>`, marker.toString()].join("\n\n");
  }
}
