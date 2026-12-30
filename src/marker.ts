import type { VerdictName } from "./config.ts";

/** Comments written while the app was still called hisho carry the old name, and are still read. */
export const MARKER_PATTERN = /<!-- (?:monban|hisho):v1 (\{.*?\}) -->/gs;

/**
 * monban keeps no database. What it decided about an issue or pull request is
 * written as a hidden HTML comment at the end of its own comment there.
 */
export class Marker {
  constructor(
    readonly verdict: VerdictName,
    readonly authorComments: number,
    readonly headSha: string | null,
    readonly bodyDigest: string,
    readonly at: Date,
    readonly commentId?: number,
    readonly commentBody?: string,
  ) {}

  /**
   * The newest marker among the comments that monban itself wrote.
   * Markers in anyone else's comment are ignored, so they cannot be forged.
   */
  static latest(comments: any[], botLogin: string): Marker | null {
    for (const comment of [...comments].reverse()) {
      if (comment.user?.login !== botLogin) continue;

      const json = [...String(comment.body ?? "").matchAll(MARKER_PATTERN)].pop()?.[1];
      if (!json) continue;
      try {
        const data = JSON.parse(json);
        const at = new Date(data.at);
        if (Number.isNaN(at.getTime())) continue;
        return new Marker(data.verdict, Number(data.author_comments) || 0, data.head ?? null, data.body, at, comment.id, comment.body);
      } catch {
        continue;
      }
    }
    return null;
  }

  toString(): string {
    const data = { verdict: this.verdict, author_comments: this.authorComments, head: this.headSha, body: this.bodyDigest, at: this.at.toISOString() };
    return `<!-- monban:v1 ${JSON.stringify(data)} -->`;
  }

  /** The body of an existing comment with this marker in place of its old one. */
  replaceIn(body: string): string {
    return body.replace(new RegExp(MARKER_PATTERN.source, "s"), () => this.toString());
  }
}
