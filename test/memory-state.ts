import type { AuditEntry, AuditLog } from "../src/audit.ts";
import type { State } from "../src/state.ts";

/** Isolated test double for HTTP tests that run without a database. */
export class MemoryState implements State {
  private readonly used = new Map<string, number>();
  private readonly grants = new Map<string, {
    actor: number; client: string; name: string; generation: number; expires: number;
  }>();

  async once(key: string, expires: number) {
    if ((this.used.get(key) ?? 0) > Date.now()) return false;
    this.used.set(key, expires);
    return true;
  }

  async release(key: string) { this.used.delete(key); }

  async grant(actor: number, client: string, name: string, expires: number) {
    const id = crypto.randomUUID();
    this.grants.set(id, { actor, client, name, generation: 0, expires });
    return id;
  }

  async connections(actor: number) {
    return [...this.grants].filter(([, g]) => g.actor === actor && g.expires > Date.now())
      .map(([id, g]) => ({ id, name: g.name }));
  }

  async active(id: string, actor: number) {
    const g = this.grants.get(id);
    return g?.actor === actor && g.expires > Date.now();
  }

  async rotate(id: string, client: string, generation: number, expires: number) {
    const g = this.grants.get(id);
    if (!g || g.client !== client) return false;
    if (g.generation !== generation || g.expires <= Date.now()) {
      this.grants.delete(id);
      return false;
    }
    g.generation++;
    g.expires = expires;
    return true;
  }

  async revoke(id: string, actor: number) {
    if (this.grants.get(id)?.actor === actor) this.grants.delete(id);
  }
}

export class MemoryAuditLog implements AuditLog {
  private readonly entries: AuditEntry[] = [];

  async record(entry: AuditEntry): Promise<void> {
    this.entries.push(entry);
    if (this.entries.length > 1000) this.entries.shift();
  }

  async recent(actorId: number, limit = 50): Promise<AuditEntry[]> {
    return this.entries
      .filter((entry) => entry.actorId === actorId && entry.at.getTime() > Date.now() - 30 * 86_400_000)
      .sort((a, b) => b.at.getTime() - a.at.getTime())
      .slice(0, limit);
  }
}
