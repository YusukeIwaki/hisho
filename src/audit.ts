import type { SQL } from "bun";
import type { VerdictName } from "./config.ts";

/** One thing monban did, and for whom. Written when a verdict is applied; never changed afterwards. */
export interface AuditEntry {
  at: Date;
  /** The GitHub account monban was acting for. */
  actor: string;
  actorId: number;
  repoId: number;
  repo: string;
  number: number;
  /** "issue" or "pull request". */
  kind: string;
  title: string;
  author: string;
  verdict: VerdictName;
  /** Why, in the agent's words. Never posted to GitHub. */
  reason: string;
  /** What was done on GitHub: "assigned x", "added label y", "posted a comment". */
  actions: string[];
  /** The comment as posted, without monban's footer. Empty when none was posted. */
  comment: string;
  url: string;
  /** True when nothing was written to GitHub. */
  dryRun: boolean;
}

/** Where monban writes down what it did, and reads it back for the person it did it for. */
export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
  /** The newest entries for one actor. Nobody is shown what was done for someone else. */
  recent(actorId: number, limit?: number): Promise<AuditEntry[]>;
}

type AuditRow = Omit<AuditEntry, "actorId" | "repoId" | "number" | "dryRun"> & {
  actor_id: string;
  repo_id: string;
  number: string;
  dry_run: boolean;
};

/** Uses the server's PostgreSQL pool. The visibility cutoff also applies between cleanup runs. */
export class PostgresAuditLog implements AuditLog {
  constructor(private readonly db: SQL) {}

  static async prepare(sql: SQL) {
    await sql`CREATE TABLE IF NOT EXISTS monban_audit_log (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      at timestamptz NOT NULL,
      actor_id bigint NOT NULL,
      actor text NOT NULL,
      repo_id bigint NOT NULL,
      repo text NOT NULL,
      number bigint NOT NULL,
      kind text NOT NULL,
      title text NOT NULL,
      author text NOT NULL,
      verdict text NOT NULL,
      reason text NOT NULL,
      actions jsonb NOT NULL CHECK (jsonb_typeof(actions) = 'array'),
      comment text NOT NULL,
      url text NOT NULL,
      dry_run boolean NOT NULL
    )`;
    await sql`CREATE INDEX IF NOT EXISTS monban_audit_recent ON monban_audit_log(actor_id, at DESC, id DESC)`;
    await sql`CREATE INDEX IF NOT EXISTS monban_audit_expiry ON monban_audit_log(at)`;
  }

  async record(entry: AuditEntry) {
    await this.db`INSERT INTO monban_audit_log
      (at, actor_id, actor, repo_id, repo, number, kind, title, author, verdict, reason, actions, comment, url, dry_run)
      VALUES (
        ${entry.at}, ${entry.actorId}, ${entry.actor}, ${entry.repoId}, ${entry.repo}, ${entry.number},
        ${entry.kind}, ${entry.title}, ${entry.author}, ${entry.verdict}, ${entry.reason},
        ${JSON.stringify(entry.actions)}::text::jsonb, ${entry.comment}, ${entry.url}, ${entry.dryRun}
      )`;
  }

  async recent(actorId: number, limit = 50): Promise<AuditEntry[]> {
    const rows = await this.db<AuditRow[]>`SELECT at, actor_id, actor, repo_id, repo, number, kind, title, author,
        verdict, reason, actions, comment, url, dry_run
      FROM monban_audit_log
      WHERE actor_id = ${actorId} AND at > now() - interval '720 hours'
      ORDER BY at DESC, id DESC LIMIT ${limit}`;
    return rows.map(row => ({
      at: row.at, actorId: Number(row.actor_id), actor: row.actor, repoId: Number(row.repo_id),
      repo: row.repo, number: Number(row.number), kind: row.kind, title: row.title,
      author: row.author, verdict: row.verdict, reason: row.reason, actions: row.actions,
      comment: row.comment, url: row.url, dryRun: row.dry_run,
    }));
  }

  async purgeExpired() {
    await this.db`DELETE FROM monban_audit_log WHERE at <= now() - interval '720 hours'`;
  }
}
