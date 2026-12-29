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
  constructor(private readonly config: Config) {}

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
      assignees: name === "ready" && config.notify !== "mention" ? [config.maintainer] : [],
      comment: speaks ? this.commentText(verdict, marker, written >= config.maxAuthorComments) : null,
      markerUpdate: !speaks && previous?.commentId && previous.commentBody
        ? { commentId: previous.commentId, body: marker.replaceIn(previous.commentBody) }
        : null,
    };
  }

  /**
   * The comment goes last. If anything before it fails, no marker has been
   * written and the item simply shows up as pending again.
   */
  async carryOut(github: GitHub, item: Item, plan: Plan): Promise<void> {
    const base = `/repos/${item.repo}/issues/${item.number}`;
    for (const label of plan.labelsToRemove) {
      try {
        await github.delete(`${base}/labels/${encodeURIComponent(label)}`);
      } catch (error) {
        if (!(error instanceof GitHubError && error.status === 404)) throw error; // someone already removed it
      }
    }
    if (plan.labelsToAdd.length) await github.post(`${base}/labels`, { labels: plan.labelsToAdd });
    if (plan.assignees.length) await github.post(`${base}/assignees`, { assignees: plan.assignees });
    if (plan.markerUpdate) await github.patch(`/repos/${item.repo}/issues/comments/${plan.markerUpdate.commentId}`, { body: plan.markerUpdate.body });
    if (plan.comment) await github.post(`${base}/comments`, { body: plan.comment });
  }

  private commentText(verdict: Verdict, marker: Marker, last: boolean): string {
    const { config } = this;
    const cc = config.notify === "assign" ? "" : ` cc @${config.maintainer}`;
    const body = marker.verdict === "ready"
      ? `**First-pass check: ready for the maintainer.**${cc}\n\n${defuse(verdict.noteForMaintainer)}`
      : defuse(verdict.messageToAuthor);

    const footer = [
      "I'm **hisho**, an automated assistant (an AI) doing a first-pass check for this repository. " +
        "I'm not the maintainer and this is not a decision. " +
        `What I check against: [AI policy](${config.policyUrl}).`,
    ];
    if (marker.verdict !== "ready") {
      footer.push(last
        ? "This is my last comment here. If you reply I will still read it, and hand this to the maintainer if it then meets the policy."
        : "Reply here in your own words and I'll read it.");
    }
    return [body, "---", `<sub>${footer.join(" ")}</sub>`, marker.toString()].join("\n\n");
  }
}
