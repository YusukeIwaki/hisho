import { PostgresAuditLog } from "./audit.ts";
import { SQL } from "bun";

export interface State {
  once(key: string, expires: number): Promise<boolean>;
  release(key: string): Promise<void>;
  grant(actor: number, client: string, name: string, expires: number): Promise<string>;
  connections(actor: number): Promise<{ id: string; name: string }[]>;
  active(id: string, actor: number): Promise<boolean>;
  rotate(id: string, client: string, generation: number, expires: number): Promise<boolean>;
  revoke(id: string, actor: number): Promise<void>;
}

/** Shared by all replicas. Stores connection metadata and deduplication keys, never bearer tokens. */
export class PostgresState implements State {
  readonly audit: PostgresAuditLog;

  private constructor(private readonly db: SQL) {
    this.audit = new PostgresAuditLog(db);
  }

  static async open(url: string): Promise<PostgresState> {
    if (!["postgres:", "postgresql:"].includes(new URL(url).protocol)) {
      throw new Error("DATABASE_URL must point to PostgreSQL.");
    }
    const db = new SQL(url);
    try {
      await db.begin(async sql => {
        // Serialize schema creation when several replicas start together.
        await sql`SELECT pg_advisory_xact_lock(hashtext('monban_state_schema'))`;
        await sql`CREATE TABLE IF NOT EXISTS monban_grants (
          id uuid PRIMARY KEY, actor bigint NOT NULL, client text NOT NULL,
          name text NOT NULL, generation integer NOT NULL, expires timestamptz NOT NULL
        )`;
        await sql`CREATE INDEX IF NOT EXISTS monban_grants_actor ON monban_grants(actor)`;
        await sql`CREATE INDEX IF NOT EXISTS monban_grants_expiry ON monban_grants(expires)`;
        await sql`CREATE TABLE IF NOT EXISTS monban_used (
          key text PRIMARY KEY, expires timestamptz NOT NULL
        )`;
        await sql`CREATE INDEX IF NOT EXISTS monban_used_expiry ON monban_used(expires)`;
        await PostgresAuditLog.prepare(sql);
      });
      const state = new PostgresState(db);
      await state.audit.purgeExpired();
      return state;
    } catch (error) {
      await db.close();
      throw error;
    }
  }

  async close() { await this.db.close(); }

  async once(key: string, expires: number) {
    await this.db`DELETE FROM monban_used WHERE expires <= now()`;
    const rows = await this.db`INSERT INTO monban_used (key, expires) VALUES (${key}, ${new Date(expires)})
      ON CONFLICT (key) DO NOTHING RETURNING key`;
    return rows.length === 1;
  }

  async release(key: string) {
    await this.db`DELETE FROM monban_used WHERE key = ${key}`;
  }

  async grant(actor: number, client: string, name: string, expires: number) {
    await this.db`DELETE FROM monban_grants WHERE expires <= now()`;
    const id = crypto.randomUUID();
    await this.db`INSERT INTO monban_grants (id, actor, client, name, generation, expires)
      VALUES (${id}, ${actor}, ${client}, ${name}, 0, ${new Date(expires)})`;
    return id;
  }

  async connections(actor: number) {
    return await this.db<{ id: string; name: string }[]>`SELECT id, name FROM monban_grants
      WHERE actor = ${actor} AND expires > now() ORDER BY id`;
  }

  async active(id: string, actor: number) {
    const rows = await this.db`SELECT 1 FROM monban_grants WHERE id = ${id} AND actor = ${actor} AND expires > now()`;
    return rows.length === 1;
  }

  async rotate(id: string, client: string, generation: number, expires: number) {
    return this.db.begin(async sql => {
      const rows = await sql`UPDATE monban_grants SET generation = generation + 1, expires = ${new Date(expires)}
        WHERE id = ${id} AND client = ${client} AND generation = ${generation} AND expires > now() RETURNING id`;
      if (rows.length) return true;
      // A reused refresh token invalidates the entire connection.
      await sql`DELETE FROM monban_grants WHERE id = ${id} AND client = ${client}`;
      return false;
    });
  }

  async revoke(id: string, actor: number) {
    await this.db`DELETE FROM monban_grants WHERE id = ${id} AND actor = ${actor}`;
  }
}
