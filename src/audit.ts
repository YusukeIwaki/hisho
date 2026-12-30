import type { VerdictName } from "./config.ts";

/** One thing hisho did, and for whom. Written when a verdict is applied; never changed afterwards. */
export interface AuditEntry {
  at: Date;
  /** The GitHub account hisho was acting for. */
  actor: string;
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
  /** The comment as posted, without hisho's footer. Empty when none was posted. */
  comment: string;
  url: string;
  /** True when nothing was written to GitHub. */
  dryRun: boolean;
}

/** Where hisho writes down what it did, and reads it back for the person it did it for. */
export interface AuditLog {
  record(entry: AuditEntry): Promise<void>;
  /** The newest entries for one actor. Nobody is shown what was done for someone else. */
  recent(actor: string, limit?: number): Promise<AuditEntry[]>;
}

/** Keeps the log in memory: for tests, and for a server started without ClickHouse. Lost on restart. */
export class MemoryAuditLog implements AuditLog {
  private readonly entries: AuditEntry[] = [];

  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
    if (this.entries.length > 1000) this.entries.shift();
  }

  async recent(actor: string, limit = 50): Promise<AuditEntry[]> {
    return this.entries
      .filter((entry) => entry.actor.toLowerCase() === actor.toLowerCase())
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, limit);
  }
}

const TABLE = "hisho_audit_log";
/** Entries older than this are deleted by ClickHouse itself. */
const KEEP_DAYS = 30;
const TTL = `toDateTime(at) + INTERVAL ${KEEP_DAYS} DAY`;

/** The log in ClickHouse, over its HTTP interface. One row per verdict applied, kept for 30 days. */
export class ClickHouseAuditLog implements AuditLog {
  private ready?: Promise<void>;

  constructor(private readonly url: string, private readonly user: string, private readonly password: string) {}

  async record(entry: AuditEntry): Promise<void> {
    await this.prepare();
    const row = {
      at: entry.at.toISOString().replace("T", " ").replace("Z", ""),
      actor: entry.actor.toLowerCase(), repo: entry.repo, number: entry.number, kind: entry.kind,
      title: entry.title, author: entry.author, verdict: entry.verdict, reason: entry.reason,
      actions: entry.actions, comment: entry.comment, url: entry.url, dry_run: entry.dryRun,
    };
    await this.run(`INSERT INTO ${TABLE} FORMAT JSONEachRow`, {}, JSON.stringify(row));
  }

  async recent(actor: string, limit = 50): Promise<AuditEntry[]> {
    await this.prepare();
    // The actor travels as a query parameter, never inside the SQL text.
    const text = await this.run(
      `SELECT * FROM ${TABLE} WHERE actor = {actor:String} ORDER BY at DESC LIMIT {limit:UInt32} FORMAT JSONEachRow`,
      { actor: actor.toLowerCase(), limit: String(limit) },
    );
    return text.split("\n").filter(Boolean).map((line) => {
      const row = JSON.parse(line);
      return {
        at: new Date(`${String(row.at).replace(" ", "T")}Z`),
        actor: row.actor, repo: row.repo, number: Number(row.number), kind: row.kind, title: row.title, author: row.author,
        verdict: row.verdict, reason: row.reason, actions: row.actions ?? [], comment: row.comment, url: row.url, dryRun: Boolean(row.dry_run),
      };
    });
  }

  /**
   * Creates the table the first time it is needed, and sets how long rows are kept on a table
   * made before that was decided. A failure is retried on the next call.
   */
  private prepare(): Promise<void> {
    this.ready ??= this.run(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        at DateTime64(3, 'UTC'),
        actor LowCardinality(String),
        repo LowCardinality(String),
        number UInt32,
        kind LowCardinality(String),
        title String,
        author String,
        verdict LowCardinality(String),
        reason String,
        actions Array(String),
        comment String,
        url String,
        dry_run Bool
      ) ENGINE = MergeTree ORDER BY (actor, at) TTL ${TTL}`)
      .then(() => this.run(`ALTER TABLE ${TABLE} MODIFY TTL ${TTL}`))
      .then(() => undefined, (error) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
  }

  private async run(query: string, params: Record<string, string> = {}, body?: string): Promise<string> {
    const url = new URL(this.url);
    url.searchParams.set("query", query);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(`param_${name}`, value);
    const response = await connecting(() => fetch(url, {
      method: "POST",
      headers: { "X-ClickHouse-User": this.user, "X-ClickHouse-Key": this.password },
      body,
      signal: AbortSignal.timeout(10_000),
    }));
    const text = await response.text();
    if (!response.ok) throw new Error(`ClickHouse ${response.status}: ${text.slice(0, 300)}`);
    return text;
  }
}

/**
 * Tries again for a few seconds while the connection is refused. A service that has just woken
 * from sleep is not on the private network for its first seconds, so its first query would
 * otherwise fail. A refused connection sent nothing, so trying again cannot write a row twice.
 */
async function connecting(send: () => Promise<Response>): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (attempt >= 8 || (code !== "ECONNREFUSED" && code !== "ConnectionRefused")) throw error;
      await Bun.sleep(500);
    }
  }
}
