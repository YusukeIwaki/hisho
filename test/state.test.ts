import { expect, test } from "bun:test";
import { PostgresState } from "../src/state.ts";
import type { AuditEntry } from "../src/audit.ts";
import { SQL } from "bun";

// Never fall back to the application's DATABASE_URL.
const url = process.env.MONBAN_TEST_DATABASE_URL;
const postgresTest = test.skipIf(!url);

postgresTest("independent PostgreSQL clients share single-use keys and revocation", async () => {
  const [a, b] = await Promise.all([PostgresState.open(url!), PostgresState.open(url!)]);
  const expiry = Date.now() + 60_000;
  const key = `test:${crypto.randomUUID()}`;
  const actor = Date.now();
  const id = await a.grant(actor, "client", "Test", expiry);
  try {
    const results = await Promise.all([a.once(key, expiry), b.once(key, expiry)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await b.connections(actor)).toContainEqual({ id, name: "Test" });
    await b.revoke(id, actor + 1);
    expect(await a.active(id, actor)).toBe(true);
    expect(await b.active(id, actor + 1)).toBe(false);
    await b.revoke(id, actor);
    const reopened = await PostgresState.open(url!);
    try {
      expect(await reopened.active(id, actor)).toBe(false);
      expect(await reopened.once(key, expiry)).toBe(false);
      await reopened.release(key);
      expect(await a.once(key, expiry)).toBe(true);
    } finally {
      await reopened.close();
    }
  } finally {
    await a.release(key);
    await a.revoke(id, actor);
    await Promise.all([a.close(), b.close()]);
  }
});

postgresTest("concurrent refresh reuse revokes only the matching PostgreSQL grant", async () => {
  const [a, b] = await Promise.all([PostgresState.open(url!), PostgresState.open(url!)]);
  const expiry = Date.now() + 60_000;
  const actor = Date.now();
  const id = await a.grant(actor, "client", "Test", expiry);
  const other = await b.grant(actor, "other", "Test", expiry);
  try {
    expect(await b.rotate(id, "wrong", 0, expiry)).toBe(false);
    const results = await Promise.all([a.rotate(id, "client", 0, expiry), b.rotate(id, "client", 0, expiry)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await a.active(id, actor)).toBe(false);
    expect(await a.active(other, actor)).toBe(true);
    expect(await b.rotate(other, "other", 0, expiry)).toBe(true);
    expect(await a.rotate(other, "other", 1, expiry)).toBe(true);
  } finally {
    await a.revoke(id, actor);
    await a.revoke(other, actor);
    await Promise.all([a.close(), b.close()]);
  }
});

function verdict(actorId: number, at: Date): AuditEntry {
  return {
    at, actorId, actor: "user", repoId: 5_000_000_000, repo: "o/r", number: 1,
    kind: "issue", title: "起動しない", author: "author", verdict: "ready", reason: "It's clear.",
    actions: ['added label "ready"', "assigned user"], comment: "ok\nline 2",
    url: "https://example.test", dryRun: false,
  };
}

postgresTest("audit history survives reconnect, isolates users and orders ties consistently", async () => {
  const actor = Date.now();
  const older = verdict(actor, new Date(actor - 5000));
  const newer = { ...verdict(actor, new Date(actor)), actions: [], dryRun: true };
  const last = { ...newer, number: 2 };
  const db = new SQL(url!);
  try {
    const writer = await PostgresState.open(url!);
    try {
      for (const entry of [newer, older, last, { ...last, actorId: actor + 1 }]) {
        await writer.audit.record(entry);
      }
    } finally {
      await writer.close();
    }
    const reader = await PostgresState.open(url!);
    try {
      expect(await reader.audit.recent(actor)).toEqual([last, newer, older]);
      expect(await reader.audit.recent(actor, 1)).toEqual([last]);
      expect(await reader.audit.recent(actor + 1)).toEqual([{ ...last, actorId: actor + 1 }]);
    } finally {
      await reader.close();
    }
  } finally {
    await db`DELETE FROM monban_audit_log WHERE actor_id IN (${actor}, ${actor + 1})`;
    await db.close();
  }
});

postgresTest("expired audit entries are hidden before cleanup and deleted on startup", async () => {
  const actor = Date.now();
  const db = new SQL(url!);
  const state = await PostgresState.open(url!);
  try {
    const recent = verdict(actor, new Date(actor - 29 * 86_400_000));
    await state.audit.record(recent);
    await state.audit.record(verdict(actor, new Date(actor - 31 * 86_400_000)));
    const stored = async () => (await db`SELECT id FROM monban_audit_log WHERE actor_id = ${actor}`).length;
    expect(await stored()).toBe(2);
    expect(await state.audit.recent(actor)).toEqual([recent]);
    const next = await PostgresState.open(url!);
    await next.close();
    expect(await stored()).toBe(1);
    expect(await state.audit.recent(actor)).toEqual([recent]);
  } finally {
    await db`DELETE FROM monban_audit_log WHERE actor_id = ${actor}`;
    await db.close();
    await state.close();
  }
});
