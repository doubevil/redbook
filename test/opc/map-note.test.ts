import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { extractSearchCards, mapNote, unwrapNoteDetail } from "../../src/opc/collect/map-note.js";

const searchPage = JSON.parse(readFileSync(join(process.cwd(), "test/opc/fixtures/search-page.json"), "utf8"));
const noteDetail = JSON.parse(readFileSync(join(process.cwd(), "test/opc/fixtures/note-detail.json"), "utf8"));

describe("mapNote", () => {
  test("maps 1.2万 and leaves a missing like count null", () => {
    const cards = extractSearchCards(searchPage);
    const wan = mapNote(cards[0]);
    const missingId = mapNote(cards[1]);
    const noLike = mapNote(cards[2]);

    assert.equal(wan.ok, true);
    if (!wan.ok) return;
    assert.equal(wan.draft.noteId, "note-wan");
    assert.equal(wan.draft.title, "租房甲醛");
    assert.equal(wan.draft.body, "检测仪多少钱");
    assert.equal(wan.draft.likedCount, 12000);
    assert.equal(wan.draft.collectedCount, 30);
    assert.equal(wan.draft.commentCount, 8);
    assert.equal(wan.draft.shareCount, 1);
    assert.equal(wan.draft.authorUserId, "user-1");
    assert.equal(wan.draft.authorNickname, "小红");
    assert.equal(wan.draft.publishedAt, new Date(1700000000000).toISOString());
    assert.match(wan.draft.webUrl, /\/explore\/note-wan\?/);
    assert.match(wan.draft.webUrl, /xsec_token=token-wan/);

    assert.equal(missingId.ok, false);
    if (missingId.ok) return;
    assert.ok(missingId.missing.includes("note_id"));

    assert.equal(noLike.ok, true);
    if (!noLike.ok) return;
    assert.equal(noLike.draft.title, "没有点赞字段");
    assert.equal(noLike.draft.likedCount, null);
    assert.equal(noLike.draft.collectedCount, null);
    assert.equal(noLike.draft.commentCount, null);
    assert.equal(noLike.draft.shareCount, null);
  });

  test("maps 1.2亿, keeps a real zero, and drops an unparseable time", () => {
    const mapped = mapNote({
      noteId: "camel-1",
      displayTitle: "别名标题",
      description: "别名正文",
      interact_info: { likedCount: "1.2亿", collected_count: 0, comment_count: "" },
      time: "昨天",
    });
    assert.equal(mapped.ok, true);
    if (!mapped.ok) return;
    assert.equal(mapped.draft.noteId, "camel-1");
    assert.equal(mapped.draft.title, "别名标题");
    assert.equal(mapped.draft.body, "别名正文");
    assert.equal(mapped.draft.likedCount, 120_000_000);
    assert.equal(mapped.draft.collectedCount, 0);
    assert.equal(mapped.draft.commentCount, null);
    assert.equal(mapped.draft.publishedAt, null);
  });

  test("reads a note detail and a feed wrapper without turning a missing id into a note", () => {
    const detail = mapNote(unwrapNoteDetail({ items: [{ note_card: noteDetail }] }));
    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.draft.noteId, "note-detail-1");
    assert.equal(detail.draft.body, "入住前测了甲醛，数值超标。");
    assert.equal(detail.draft.authorUserId, "user-1");
    assert.equal(detail.draft.authorNickname, "小红");
    assert.equal(detail.draft.likedCount, 12000);
    assert.equal(detail.draft.publishedAt, null);

    const bare = mapNote(noteDetail);
    assert.equal(bare.ok, true);
    if (!bare.ok) return;
    assert.equal(bare.draft.shareCount, 2);
  });
});
