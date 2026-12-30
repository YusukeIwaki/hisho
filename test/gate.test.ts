import { describe, expect, test } from "bun:test";
import { Gate } from "../src/gate.ts";
import { Marker } from "../src/marker.ts";
import { BOT, comment, config, maintainerComment, monbanComment, issue, item, marker } from "./helpers.ts";

const gate = new Gate(config, BOT);

describe("when monban stands back", () => {
  test("a new item from a stranger is checked", () => {
    expect(gate.decide(item()).check).toBe(true);
  });

  test.each([
    ["the owner", issue({ author_association: "OWNER" })],
    ["a bot", issue({ user: { login: "dependabot[bot]", type: "Bot" } })],
    ["a collaborator", issue({ author_association: "COLLABORATOR" })],
  ])("an item opened by %s is left alone", (_who, opened) => {
    expect(gate.decide(item({ issue: opened })).check).toBe(false);
  });

  test.each([
    ["the skip label", issue({ labels: [{ name: "monban: skip" }] })],
    ["draft status", issue({ draft: true, pull_request: {} })],
    ["someone assigned", issue({ assignees: [{ login: "a-maintainer" }] })],
  ])("an item with %s is left alone", (_what, marked) => {
    expect(gate.decide(item({ issue: marked })).check).toBe(false);
  });

  test("once a maintainer has commented, monban stays out", () => {
    expect(gate.decide(item({ comments: [maintainerComment("Thanks, looking.")] })).check).toBe(false);
  });

  test("once a maintainer has reviewed, monban stays out", () => {
    expect(gate.decide(item({ reviews: [{ user: { login: "a-maintainer" }, author_association: "MEMBER", state: "COMMENTED" }] })).check).toBe(false);
  });

  test("a comment from another outsider does not count as a maintainer stepping in", () => {
    expect(gate.decide(item({ comments: [comment("passer-by", "Same here.")] })).check).toBe(true);
  });
});

describe("when monban looks again", () => {
  test("nothing new since the last check means no second check", () => {
    expect(gate.decide(item({ comments: [monbanComment(marker("needs_author", item()))] })).check).toBe(false);
  });

  test("a reply brings a second check", () => {
    const waiting = monbanComment(marker("needs_author", item()));
    expect(gate.decide(item({ comments: [waiting, comment("someone", "I hit this in my app.")] })).reason).toBe("someone replied");
  });

  test("a new commit brings a second check", () => {
    const waiting = monbanComment(marker("needs_author", item({ headSha: "aaa" })));
    expect(gate.decide(item({ headSha: "bbb", comments: [waiting] })).reason).toBe("new commits were pushed");
  });

  test("an edited description brings a second check", () => {
    const waiting = monbanComment(marker("needs_author", item()));
    const edited = item({ issue: issue({ body: "It crashes when I call click" }), comments: [waiting] });
    expect(gate.decide(edited).reason).toBe("the description was edited");
  });

  test("a comment from another bot does not bring a second check", () => {
    const waiting = monbanComment(marker("needs_author", item()));
    expect(gate.decide(item({ comments: [waiting, comment("vercel[bot]", "Deploying", undefined, "Bot")] })).check).toBe(false);
  });

  test("an item already handed over is never checked again", () => {
    const ready = monbanComment(marker("ready", item()));
    expect(gate.decide(item({ comments: [ready, comment("someone", "ping")] })).check).toBe(false);
  });
});

describe("the marker", () => {
  test("a marker in someone else's comment is ignored", () => {
    const forged = comment("someone", marker("ready", item()).toString());
    const decision = gate.decide(item({ comments: [forged] }));
    expect(decision.check).toBe(true);
    expect(decision.previous).toBeNull();
  });

  test("it survives being written and read back", () => {
    const original = marker("needs_author", item({ headSha: "abc" }), 2);
    const read = Marker.latest([monbanComment(original)], BOT)!;
    expect([read.verdict, read.authorComments, read.headSha, read.at.toISOString()]).toEqual(["needs_author", 2, "abc", original.at.toISOString()]);
    expect(read.commentId).toBe(99);
  });
});

test("a comment written while the app was called hisho still counts as checked", () => {
  const old = monbanComment(marker("needs_author", item()));
  old.body = old.body.replace("<!-- monban:v1", "<!-- hisho:v1");
  expect(old.body).toContain("<!-- hisho:v1");
  expect(Marker.latest([old], BOT)?.verdict).toBe("needs_author");
});
