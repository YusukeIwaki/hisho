import type { Config } from "./config.ts";
import type { Item } from "./item.ts";
import { Marker } from "./marker.ts";

export interface Decision {
  check: boolean;
  reason: string;
  previous: Marker | null;
}

/** Decides, without any AI, whether an item needs a first-pass check right now. */
export class Gate {
  constructor(private readonly config: Config, private readonly botLogin: string) {}

  decide(item: Item): Decision {
    const standBack = this.standBackReason(item);
    if (standBack) return { check: false, reason: standBack, previous: null };

    const previous = Marker.latest(item.comments, this.botLogin);
    if (!previous) return { check: true, reason: "not checked yet", previous: null };
    if (previous.verdict === "ready") return { check: false, reason: "already handed to the maintainer", previous };

    const change = this.changeSince(previous, item);
    return change ? { check: true, reason: change, previous } : { check: false, reason: "nothing new since the last check", previous };
  }

  /** Checks that need nothing beyond the issue itself, so they can run before anything else is fetched. */
  standBackReasonFromIssue(item: Item): string | null {
    const { config } = this;
    if (config.isMaintainer(item.author)) return "opened by the maintainer";
    if (item.authorIsBot) return "opened by a bot";
    if (item.authorIsTrusted) return "opened by a collaborator";
    if (config.trustedAuthors.includes(item.author.toLowerCase())) return "author is in trusted_authors";
    if (item.labelNames.includes(config.label("skip"))) return "has the skip label";
    if (item.isDraft) return "draft pull request";
    if (item.assigneeLogins.some((login) => config.isMaintainer(login))) return "the maintainer is assigned";
    return null;
  }

  private standBackReason(item: Item): string | null {
    const fromIssue = this.standBackReasonFromIssue(item);
    if (fromIssue) return fromIssue;

    const tookPart = [...item.comments, ...item.reviews].some((entry) => this.config.isMaintainer(entry.user?.login));
    return tookPart ? "the maintainer has already taken part" : null;
  }

  private changeSince(previous: Marker, item: Item): string | null {
    if (item.headSha && item.headSha !== previous.headSha) return "new commits were pushed";
    if (item.bodyDigest !== previous.bodyDigest) return "the description was edited";

    const replied = item.comments.some((comment) => comment.user?.type !== "Bot" && new Date(comment.created_at) > previous.at);
    return replied ? "someone replied" : null;
  }
}
