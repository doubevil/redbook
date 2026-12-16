import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { checkSubmission } from "../../src/opc/ui/submit.js";

const TOKEN = "a".repeat(32);
const ORIGIN = "http://127.0.0.1:4173";

describe("search submission", () => {
  test("the parser does not touch the client or the database", () => {
    const source = readFileSync(join(process.cwd(), "src/opc/ui/submit.ts"), "utf8");
    assert.equal(source.includes("lib/client"), false);
    assert.equal(source.includes("INSERT"), false);
    assert.equal(source.includes("xsec_token"), false);
    assert.equal(source.includes("raw_json"), false);
  });

  test("one target with blank limits keeps the collector defaults", () => {
    const decision = checkSubmission({
      ...base(),
      body: form({ kind: "keyword_search", target: "甲醛", pages: "", max_notes: "", pace_ms: "" }),
    });
    assert.equal(decision.ok, true);
    if (!decision.ok) return;
    assert.equal(decision.request.kind, "keyword_search");
    assert.equal(decision.request.target, "甲醛");
    assert.equal(decision.request.comments, false);
    assert.equal("pageLimit" in decision.request, false);
    assert.equal("maxNotes" in decision.request, false);
    assert.equal("paceMs" in decision.request, false);
    assert.equal("commentPages" in decision.request, false);
  });

  test("comments without a page count leave that field unset", () => {
    const decision = checkSubmission({
      ...base(),
      body: form({ kind: "keyword_search", target: "甲醛", comments: "on" }),
    });
    assert.equal(decision.ok, true);
    if (!decision.ok) return;
    assert.equal(decision.request.comments, true);
    assert.equal("commentPages" in decision.request, false);
  });

  test("an empty target, two targets, and a negative page are rejected", () => {
    const empty = checkSubmission({ ...base(), body: form({ kind: "keyword_search", target: "  " }) });
    const both = checkSubmission({ ...base(), body: form({ keyword: "甲", topic: "乙" }) });
    const pages = checkSubmission({
      ...base(),
      body: form({ kind: "keyword_search", target: "甲醛", pages: "-1" }),
    });
    assert.equal(empty.ok, false);
    assert.equal(both.ok, false);
    assert.equal(pages.ok, false);
    if (!empty.ok) assert.equal(empty.status, 400);
    if (!both.ok) assert.match(both.message, /一个搜索目标/);
    if (!pages.ok) assert.match(pages.message, /页数/);
    const fast = checkSubmission({
      ...base(),
      body: form({ kind: "keyword_search", target: "甲醛", pace_ms: "0" }),
    });
    const wide = checkSubmission({
      ...base(),
      body: form({ kind: "keyword_search", target: "甲醛", pages: "4", max_notes: "15", pace_ms: "20000" }),
    });
    assert.equal(fast.ok, false);
    assert.equal(wide.ok, false);
    if (!fast.ok) assert.match(fast.message, /10000 到 120000/);
    if (!wide.ok) assert.match(wide.message, /1 到 3/);
    const steady = checkSubmission({
      ...base(),
      body: form({ kind: "keyword_search", target: "甲醛", pages: "1", max_notes: "15", pace_ms: "20000", comments: "on", comment_pages: "1" }),
    });
    assert.equal(steady.ok, true);
    if (steady.ok) {
      assert.equal(steady.request.pageLimit, 1);
      assert.equal(steady.request.maxNotes, 15);
      assert.equal(steady.request.paceMs, 20000);
      assert.equal(steady.request.commentPages, 1);
    }
  });

  test("a bad origin or token is rejected before the fields matter", () => {
    const origin = checkSubmission({
      ...base(),
      origin: "https://evil.example",
      body: form({ kind: "keyword_search", target: "甲醛" }),
    });
    const missing = checkSubmission({
      ...base(),
      origin: undefined,
      body: form({ kind: "keyword_search", target: "甲醛" }),
    });
    const token = checkSubmission({
      ...base(),
      body: form({ kind: "keyword_search", target: "甲醛" }, "b".repeat(32)),
    });
    const short = checkSubmission({
      ...base(),
      body: form({ kind: "keyword_search", target: "甲醛" }, "short"),
    });
    for (const decision of [origin, missing, token, short]) {
      assert.equal(decision.ok, false);
      if (!decision.ok) assert.equal(decision.status, 403);
    }
  });

  test("a charset on the form content type is still a form", () => {
    const decision = checkSubmission({
      ...base(),
      contentType: "application/x-www-form-urlencoded; charset=UTF-8",
      body: form({ kind: "topic_name", target: "甲醛" }),
    });
    assert.equal(decision.ok, true);
    if (decision.ok) assert.equal(decision.request.kind, "topic_name");
  });
});

function base(): { contentType: string; origin: string; expectedOrigin: string; expectedToken: string } {
  return {
    contentType: "application/x-www-form-urlencoded",
    origin: ORIGIN,
    expectedOrigin: ORIGIN,
    expectedToken: TOKEN,
  };
}

function form(fields: Record<string, string>, token = TOKEN): string {
  return new URLSearchParams({ ...fields, token }).toString();
}
