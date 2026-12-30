import { Config } from "../src/config.ts";
import { Item } from "../src/item.ts";
import { Marker } from "../src/marker.ts";
import type { VerdictName } from "../src/config.ts";

export const BOT = "monbanapp[bot]";
export const config = Config.load();

export function issue(overrides: Record<string, unknown> = {}) {
  return {
    number: 1, title: "Crash", body: "It crashes", html_url: "https://example.test/1", state: "open",
    user: { login: "someone", type: "User" }, author_association: "NONE",
    labels: [], assignees: [], created_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

export function item(parts: { issue?: any; comments?: any[]; reviews?: any[]; headSha?: string | null } = {}) {
  return new Item("o/r", parts.issue ?? issue(), parts.comments ?? [], parts.reviews ?? [], parts.headSha ?? null);
}

export function comment(login: string, body: string, at = "2026-12-10T00:00:00Z", type = "User", id = 10) {
  return { id, user: { login, type }, body, created_at: at };
}

/** A comment by someone who belongs to the repository. */
export function maintainerComment(body: string) {
  return { ...comment("a-maintainer", body), author_association: "OWNER" };
}

export function marker(verdict: VerdictName, of: Item, authorComments = 1, at = "2026-12-05T00:00:00Z") {
  return new Marker(verdict, authorComments, of.headSha, of.bodyDigest, new Date(at));
}

/** A comment by monban that carries the given marker. */
export function monbanComment(carried: Marker) {
  return comment(BOT, `Please tell me more.\n\n${carried}`, "2026-12-05T00:00:01Z", "Bot", 99);
}
