import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const VERDICTS = ["ready", "needs_author", "out_of_policy"] as const;
export type VerdictName = (typeof VERDICTS)[number];
type LabelName = VerdictName | "skip";

const ROOT = join(import.meta.dir, "..");

export class Config {
  constructor(
    private readonly data: Record<string, any>,
    private readonly root: string = ROOT,
  ) {}

  static load(root: string = ROOT): Config {
    return new Config(Bun.YAML.parse(readFileSync(join(root, "config.yml"), "utf8")) as Record<string, any>, root);
  }

  get maintainer(): string { return this.data.maintainer; }
  get dryRun(): boolean { return this.data.dry_run !== false; }
  get notify(): "assign" | "mention" | "both" { return this.data.notify ?? "assign"; }
  get maxAuthorComments(): number { return this.data.max_author_comments ?? 2; }
  get lookbackDays(): number { return this.data.lookback_days ?? 7; }
  get maxItemsPerRun(): number { return this.data.max_items_per_run ?? 10; }
  get trustedAuthors(): string[] { return (this.data.trusted_authors ?? []).map((login: string) => login.toLowerCase()); }
  get policyUrl(): string { return this.data.policy_url; }
  get oauthRedirectHosts(): string[] { return this.data.oauth_redirect_hosts ?? []; }
  get verdictLabels(): string[] { return VERDICTS.map((name) => this.label(name)); }

  label(name: LabelName): string { return this.data.labels[name]; }

  isMaintainer(login: string | undefined | null): boolean {
    return (login ?? "").toLowerCase() === this.maintainer.toLowerCase();
  }

  /** The policy applied to a repository: the general one plus the repository's own notes, if any. */
  policyFor(repo: string): string {
    const general = readFileSync(join(this.root, "AI_POLICY.md"), "utf8");
    const notes = join(this.root, "policies", `${repo.split("/").pop()}.md`);
    return existsSync(notes) ? `${general}\n\n${readFileSync(notes, "utf8")}` : general;
  }
}
