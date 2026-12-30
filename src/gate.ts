import type { Config } from "./config.ts";
import { isTrusted, type Item } from "./item.ts";
import { Marker } from "./marker.ts";

export interface Decision {
  check: boolean;
  reason: string;
  previous: Marker | null;
}

/** Decides, without any AI, whether an item needs a first-pass check right now. */
export class Gate {
  /**
   * `everyoneIsAStranger` is for the demo repository as the reviewer sees it: its sample submissions are
   * written by the owner, and would otherwise all be passed over as a maintainer's own.
   */
  constructor(private readonly config: Config, private readonly botLogin: string, private readonly everyoneIsAStranger = false) {}

  decide(item: Item): Decision {
    const standBack = this.standBackReason(item);
    if (standBack) return { check: false, reason: standBack, previous: null };

    const previous = Marker.latest(item.comments, this.botLogin);
    if (!previous) return { check: true, reason: "not checked yet", previous: null };
    if (previous.verdict === "ready") return { check: false, reason: "already handed to a maintainer", previous };

    const change = this.changeSince(previous, item);
    return change ? { check: true, reason: change, previous } : { check: false, reason: "nothing new since the last check", previous };
  }

  /** Checks that need nothing beyond the issue itself, so they can run before anything else is fetched. */
  standBackReasonFromIssue(item: Item): string | null {
    const { config } = this;
    if (item.authorIsBot) return "opened by a bot";
    if (item.authorIsTrusted && !this.everyoneIsAStranger) return "opened by a maintainer or collaborator";
    if (config.trustedAuthors.includes(item.author.toLowerCase())) return "author is in trusted_authors";
    if (item.labelNames.includes(config.label("skip"))) return "has the skip label";
    if (item.isDraft) return "draft pull request";
    if (item.assigneeLogins.length) return "someone is already assigned";
    return null;
  }

  private standBackReason(item: Item): string | null {
    const fromIssue = this.standBackReasonFromIssue(item);
    if (fromIssue) return fromIssue;

    if (this.everyoneIsAStranger) return null;
    const tookPart = [...item.comments, ...item.reviews].some((entry) => isTrusted(entry.author_association));
    return tookPart ? "a maintainer has already taken part" : null;
  }

  private changeSince(previous: Marker, item: Item): string | null {
    if (item.headSha && item.headSha !== previous.headSha) return "new commits were pushed";
    if (item.bodyDigest !== previous.bodyDigest) return "the description was edited";

    const replied = item.comments.some((comment) => comment.user?.type !== "Bot" && new Date(comment.created_at) > previous.at);
    return replied ? "someone replied" : null;
  }
}
