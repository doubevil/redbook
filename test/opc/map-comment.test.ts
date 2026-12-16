import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { extractComments, mapComment } from "../../src/opc/collect/map-comment.js";

const page = JSON.parse(readFileSync(join(process.cwd(), "test/opc/fixtures/comments.json"), "utf8"));

describe("mapComment", () => {
  test("maps a comment and keeps a missing like count null", () => {
    const comments = extractComments(page);
    const priced = mapComment(comments[0]);
    const plain = mapComment(comments[1]);

    assert.equal(priced.ok, true);
    if (!priced.ok) return;
    assert.equal(priced.draft.commentId, "c-wan");
    assert.equal(priced.draft.content, "这个检测仪多少钱");
    assert.equal(priced.draft.likeCount, 12000);
    assert.equal(priced.draft.authorUserId, "u-ask");
    assert.equal(priced.draft.authorNickname, "问价的人");
    assert.equal(priced.draft.commentedAt, new Date(1700000000000).toISOString());

    assert.equal(plain.ok, true);
    if (!plain.ok) return;
    assert.equal(plain.draft.commentId, "c-plain");
    assert.equal(plain.draft.likeCount, null);
    assert.equal(plain.draft.commentedAt, "2024-01-02T03:04:05.000Z");
  });

  test("keeps a reply parent and does not treat a missing id as a comment", () => {
    const reply = mapComment(
      {
        id: "c-reply",
        content: "回复",
        sub_comment_count: 2,
        sub_comments: [{ id: "c-nested", content: "再回" }],
        target_comment: { id: "c-root" },
      },
      "c-fallback"
    );
    assert.equal(reply.ok, true);
    if (!reply.ok) return;
    assert.equal(reply.draft.parentCommentId, "c-root");
    assert.equal(reply.draft.subCommentCount, 2);
    assert.equal(reply.draft.subComments.length, 1);

    const mapped = mapComment({ content: "没有 id", like_count: "3" });
    assert.equal(mapped.ok, false);
    if (mapped.ok) return;
    assert.ok(mapped.missing.includes("comment_id"));
  });
});
