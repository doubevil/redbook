import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Command } from "commander";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { combineHeat, formatTrend, heatText, keywordTrendText, type Heat } from "../../src/opc/analysis/stats.js";
import { contentHash } from "../../src/opc/collect/hash.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { registerOpcCommands } from "../../src/opc/register.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const SEEN = "2026-12-13T00:00:00.000Z";
const PUBLISHED = "2024-06-01T00:00:00.000Z";
const SECRET_TOKEN = "secret-token-value";
const SECRET_A1 = "cookie-a1-sentinel";
const SECRET_SESSION = "cookie-session-sentinel";
const SECRET_RAW = JSON.stringify({ a1: SECRET_A1, web_session: SECRET_SESSION, xsec_token: SECRET_TOKEN });
const SECTION_HEADERS = new Set(["关键词", "笔记", "需求", "尚未归并", "汇总"]);

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("stats report shape", () => {
  test("one metric snapshot is not a direction, and a zero count stays zero", () => {
    assert.equal(heatText(null), "未知");
    assert.equal(heatText(0), "0");
    const one = heat(10, 1, 2, 3);
    assert.equal(formatTrend([one]), "样本不足");
    assert.equal(formatTrend([]), "样本不足");
    const trend = formatTrend([heat(10, null, 2, 0), heat(20, 1, 2, 0)]);
    assert.equal(trend, "点赞 10 → 20；收藏 未知 → 1；评论 2 → 2；分享 0 → 0");
    assert.equal(trend.includes("/"), false);
    assert.equal(trend.includes("%"), false);
    assert.equal(keywordTrendText([]), "样本不足");
    assert.equal(keywordTrendText(["样本不足", "样本不足"]), "样本不足");
    assert.equal(keywordTrendText(["样本不足", trend]), "见笔记");
  });

  test("a missing like makes the combined column unknown instead of a partial sum", () => {
    assert.deepEqual(combineHeat([]), heat(null, null, null, null));
    assert.equal(combineHeat([heat(1, 0, 2, 3), heat(4, 5, 6, 7)]).liked, 5);
    assert.equal(combineHeat([heat(0, 1, 1, 1), heat(2, 1, 1, 1)]).liked, 2);
    assert.equal(combineHeat([heat(0, 1, 1, 1), heat(null, 1, 1, 1)]).liked, null);
  });

  test("stats is registered as a read-only command with no client options", () => {
    const program = new Command();
    program.exitOverride();
    registerOpcCommands(program, {
      getClient: async () => {
        throw new Error("stats must not open a client");
      },
    });
    const opc = program.commands.find((command) => command.name() === "opc");
    const stats = opc?.commands.find((command) => command.name() === "stats");
    assert.ok(stats);
    const help = stats.helpInformation();
    assert.equal(help.includes("cookie"), false);
    assert.equal(help.includes("--sort"), false);
    const source = readFileSync(join(process.cwd(), "src/opc/analysis/stats.ts"), "utf8");
    assert.equal(source.includes("INSERT INTO"), false);
    assert.equal(source.includes("UPDATE "), false);
    assert.equal(source.includes("DELETE "), false);
    assert.equal(source.includes("fetch("), false);
    assert.equal(source.includes("node:http"), false);
    assert.equal(source.includes("XhsClient"), false);
    assert.equal(source.includes("xsec_token"), false);
  });
});

describe("stats command", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  test("an empty database prints the columns without inventing a rank", async () => {
    const result = await invoke(["opc", "stats"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(section(result.stdout, "关键词"), /排序: 评论者问题/);
    assert.match(section(result.stdout, "关键词"), /^无$/m);
    assert.match(section(result.stdout, "汇总"), /去重笔记数: 0/);
    assert.equal(result.stderr.includes("stats must not open a client"), false);
  });

  test("high likes sort after commenter questions, and one batch says the sample is too small", async () => {
    const conn = await openDatabase();
    try {
      const runId = await insertRun(conn);
      const batchId = await insertBatch(conn);
      const hotKeyword = await insertKeyword(conn, "好看");
      const priceKeyword = await insertKeyword(conn, "甲醛");
      const hotNote = await insertNote(conn, { noteId: "note-hot", publishedAt: null });
      const priceNote = await insertNote(conn, { noteId: "note-price", publishedAt: null });
      await insertSource(conn, hotNote, await insertTask(conn, batchId, hotKeyword), hotKeyword);
      await insertSource(conn, priceNote, await insertTask(conn, batchId, priceKeyword), priceKeyword);
      await insertMetrics(conn, hotNote, batchId, heat(98000, 1200, 40, 0), "2026-12-01T00:00:00.000Z");
      await insertMetrics(conn, priceNote, batchId, heat(null, null, null, null), "2026-12-01T00:00:00.000Z");
      await insertCommentExtraction(conn, runId, hotNote, {
        commentId: "c-praise-1",
        content: "好看",
        problem: "好看",
        status: "not_a_demand",
        payment: "seeking_paid",
      });
      await insertCommentExtraction(conn, runId, hotNote, {
        commentId: "c-praise-2",
        content: "哈哈太好看了",
        problem: "哈哈太好看了",
        status: "not_a_demand",
        payment: "seeking_paid",
      });
      const first = await insertCommentExtraction(conn, runId, priceNote, {
        commentId: "c-price-1",
        content: "这个检测仪多少钱",
        problem: "想知道价格",
        status: "unconfirmed",
        payment: "seeking_paid",
      });
      const second = await insertCommentExtraction(conn, runId, priceNote, {
        commentId: "c-price-2",
        content: "甲醛检测多少钱",
        problem: "想知道价格",
        status: "unconfirmed",
        payment: "seeking_paid",
      });

      const before = await tableCounts(conn);
      const result = await invoke(["opc", "stats"]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stderr.includes("stats must not open a client"), false);
      assert.deepEqual(await tableCounts(conn), before);
      for (const secret of [SECRET_TOKEN, SECRET_A1, SECRET_SESSION]) {
        assert.equal(result.stdout.includes(secret), false, secret);
      }

      const keywords = section(result.stdout, "关键词");
      assert.equal(keywords.split("\n").find((line) => line.startsWith("keyword: ")), "keyword: 甲醛");
      assert.equal(keywords.includes("→"), false);
      assert.equal(keywords.includes("斜率"), false);
      const price = keywordBlock(keywords, "甲醛");
      const hot = keywordBlock(keywords, "好看");
      assert.match(price, /评论者问题: 2/);
      assert.match(price, /作者自述: 0/);
      assert.match(price, /付费信号: 2/);
      assert.match(price, /热度点赞: 未知/);
      assert.match(price, /热度收藏: 未知/);
      assert.match(price, /热度评论: 未知/);
      assert.match(price, /热度分享: 未知/);
      assert.match(price, /趋势: 样本不足/);
      assert.match(hot, /评论者问题: 0/);
      assert.match(hot, /付费信号: 0/);
      assert.match(hot, /寻找未知: 0/);
      assert.match(hot, /热度点赞: 98000/);
      assert.match(hot, /热度收藏: 1200/);
      assert.match(hot, /热度评论: 40/);
      assert.match(hot, /热度分享: 0/);
      assert.equal(hot.split("\n").some((line) => line.startsWith("热度") && line.endsWith("未知")), false);
      assert.match(hot, /趋势: 样本不足/);

      const notes = section(result.stdout, "笔记");
      const priceNoteBlock = noteBlock(notes, "note-price");
      const hotNoteBlock = noteBlock(notes, "note-hot");
      assert.match(priceNoteBlock, /评论者问题: 2/);
      assert.match(priceNoteBlock, /评论者付费信号: 2/);
      assert.match(priceNoteBlock, /热度点赞: 未知/);
      assert.match(hotNoteBlock, /评论者问题: 0/);
      assert.match(hotNoteBlock, /已跳过评论: 2/);
      assert.match(hotNoteBlock, /热度评论: 40/);
      assert.equal(notes.indexOf("note_id: note-price") < notes.indexOf("note_id: note-hot"), true);

      assert.match(section(result.stdout, "需求"), /^无$/m);
      const unmerged = section(result.stdout, "尚未归并");
      assert.match(unmerged, /problem: 想知道价格/);
      assert.match(unmerged, new RegExp(`extractions: ${first.extractionId}, ${second.extractionId}`));
      const summary = section(result.stdout, "汇总");
      assert.match(summary, /评论者问题: 2/);
      assert.match(summary, /已跳过评论: 2/);
      assert.match(summary, /去重笔记数: 2/);
      assert.match(summary, /哈希已过期: 0/);
      assert.equal(result.stdout.includes("机会榜"), false);
    } finally {
      await conn.end();
    }
  });

  test("reviews, stale hashes, and two keywords keep heat out of the problem counts", async () => {
    const conn = await openDatabase();
    try {
      const runId = await insertRun(conn);
      const early = await insertBatch(conn);
      const late = await insertBatch(conn);
      const seenBatch = await insertBatch(conn);
      const firstKeyword = await insertKeyword(conn, "重叠甲");
      const secondKeyword = await insertKeyword(conn, "重叠乙");
      const noteHash = contentHash(["note-pub"]);
      const published = await insertNote(conn, { noteId: "note-pub", publishedAt: PUBLISHED, contentHash: noteHash });
      const seen = await insertNote(conn, { noteId: "note-seen", publishedAt: null });
      await insertSource(conn, published, await insertTask(conn, early, firstKeyword), firstKeyword);
      await insertSource(conn, published, await insertTask(conn, early, secondKeyword), secondKeyword);
      await insertMetrics(conn, published, early, heat(10, 1, 2, 3), "2026-12-01T00:00:00.000Z");
      await insertMetrics(conn, published, late, heat(20, 1, 4, 3), "2026-12-02T00:00:00.000Z");
      await insertMetrics(conn, seen, seenBatch, heat(5, 0, 0, 0), "2026-12-03T00:00:00.000Z");

      await insertCommentExtraction(conn, runId, published, {
        commentId: "c-yes",
        content: "这个多少钱",
        problem: "要价格",
        status: "unconfirmed",
        payment: "seeking_paid",
        seeking: "yes",
      });
      await insertCommentExtraction(conn, runId, published, {
        commentId: "c-no",
        content: "不想买",
        problem: "不想买",
        status: "unconfirmed",
        payment: "none",
        seeking: "no",
      });
      await insertCommentExtraction(conn, runId, published, {
        commentId: "c-unknown",
        content: "再看看",
        problem: "再看看",
        status: "unconfirmed",
      });
      const edited = await insertCommentExtraction(conn, runId, published, {
        commentId: "c-edit",
        content: "补一句",
        problem: null,
        status: "unconfirmed",
      });
      await insertReview(conn, edited.extractionId, "edit", JSON.stringify({ problem: "补上问题", status: "confirmed" }));
      await insertCommentExtraction(conn, runId, published, {
        commentId: "c-free",
        content: "有没有免费的",
        problem: "求免费",
        status: "unconfirmed",
        payment: "seeking_free",
        seeking: "yes",
      });
      await insertCommentExtraction(conn, runId, published, {
        commentId: "c-help",
        content: "怎么办",
        problem: null,
        status: "unconfirmed",
        seeking: "yes",
      });
      await insertAuthorExtraction(conn, runId, published, noteHash, {
        problem: "作者声称很多人问价格",
        payment: "paid",
      });
      const rejected = await insertCommentExtraction(conn, runId, published, {
        commentId: "c-reject",
        content: "被否定的价格",
        problem: "被否定",
        status: "unconfirmed",
        payment: "paid",
        seeking: "yes",
      });
      await insertReview(conn, rejected.extractionId, "reject", null);
      await insertCommentExtraction(conn, runId, published, {
        commentId: "c-stale",
        content: "原文已经改了",
        problem: "过期了",
        status: "unconfirmed",
        payment: "seeking_paid",
        contentHash: contentHash(["stale-body"]),
      });
      await insertCommentExtraction(conn, runId, published, {
        commentId: "c-skip",
        content: "好看",
        problem: "好看",
        status: "not_a_demand",
        payment: "seeking_paid",
      });

      const result = await invoke(["opc", "stats"]);
      assert.equal(result.code, 0, result.stderr);
      const keywords = section(result.stdout, "关键词");
      assert.equal(keywords.split("\n").find((line) => line.startsWith("keyword: ")), "keyword: 重叠甲");
      assert.equal(keywords.includes("→"), false);
      for (const name of ["重叠甲", "重叠乙"]) {
        const block = keywordBlock(keywords, name);
        assert.match(block, /评论者问题: 5/);
        assert.match(block, /作者自述: 1/);
        assert.match(block, /付费信号: 1/);
        assert.match(block, /主动寻找: 3/);
        assert.match(block, /寻找为否: 1/);
        assert.match(block, /寻找未知: 3/);
        assert.match(block, /笔记数: 1/);
        assert.match(block, /热度点赞: 20/);
        assert.match(block, /热度收藏: 1/);
        assert.match(block, /热度评论: 4/);
        assert.match(block, /热度分享: 3/);
        assert.match(block, /趋势: 见笔记/);
      }

      const notes = section(result.stdout, "笔记");
      const publishedBlock = noteBlock(notes, "note-pub");
      assert.match(publishedBlock, /时间: 2024-06-01T00:00:00.000Z/);
      assert.match(publishedBlock, /时间依据: published_at/);
      assert.equal(publishedBlock.includes("2026-12-01"), false);
      assert.equal(publishedBlock.includes("2026-12-13"), false);
      assert.match(publishedBlock, /评论者问题: 5/);
      assert.match(publishedBlock, /评论者付费信号: 1/);
      assert.match(publishedBlock, /已跳过评论: 1/);
      assert.match(publishedBlock, /哈希已过期: 1/);
      assert.match(publishedBlock, /趋势: 点赞 10 → 20；收藏 1 → 1；评论 2 → 4；分享 3 → 3/);
      assert.equal(publishedBlock.includes("样本不足"), false);
      assert.equal(publishedBlock.includes("斜率"), false);

      const seenBlock = noteBlock(notes, "note-seen");
      assert.match(seenBlock, /时间: 2026-12-13T00:00:00.000Z/);
      assert.match(seenBlock, /时间依据: first_seen_at/);
      assert.equal(seenBlock.includes("published_at"), false);
      assert.match(seenBlock, /评论者问题: 0/);
      assert.match(seenBlock, /热度点赞: 5/);
      assert.match(seenBlock, /热度收藏: 0/);
      assert.match(seenBlock, /趋势: 样本不足/);
      assert.equal(notes.indexOf("note_id: note-pub") < notes.indexOf("note_id: note-seen"), true);

      const summary = section(result.stdout, "汇总");
      assert.match(summary, /作者自述: 1/);
      assert.match(summary, /评论者问题: 5/);
      assert.match(summary, /主动寻找: 3/);
      assert.match(summary, /寻找为否: 1/);
      assert.match(summary, /寻找未知: 3/);
      assert.match(summary, /已跳过评论: 1/);
      assert.match(summary, /已拒绝抽取: 1/);
      assert.match(summary, /哈希已过期: 1/);
      assert.match(summary, /去重笔记数: 1/);
    } finally {
      await conn.end();
    }
  });

  test("merged demand evidence is counted once, on the demand that was kept", async () => {
    const conn = await openDatabase();
    try {
      const beforeEvidence = { evidence: 0 };
      const runId = await insertRun(conn);
      const firstNote = await insertNote(conn, { noteId: "note-d1", publishedAt: PUBLISHED });
      const secondNote = await insertNote(conn, { noteId: "note-d2", publishedAt: null });
      const thirdNote = await insertNote(conn, { noteId: "note-d3", publishedAt: null });
      const fourthNote = await insertNote(conn, { noteId: "note-d4", publishedAt: null });
      const kept = await insertDemand(conn, "保留", "open", null);
      const merged = await insertDemand(conn, "被合并", "merged", kept);
      const dropped = await insertDemand(conn, "已丢弃", "dropped", null);
      const linkedA = await insertCommentExtraction(conn, runId, firstNote, {
        commentId: "c1",
        content: "味道很大",
        problem: "已链接问题",
        status: "unconfirmed",
      });
      const linkedAgain = await insertExtraction(conn, runId, {
        notePk: firstNote,
        commentPk: linkedA.commentPk,
        contentHash: linkedA.contentHash,
        speakerRole: "commenter",
        problem: "已链接问题",
        status: "unconfirmed",
      });
      const linkedB = await insertCommentExtraction(conn, runId, secondNote, {
        commentId: "c2",
        content: "也是味道",
        problem: "已链接问题",
        status: "unconfirmed",
      });
      const fromMerge = await insertCommentExtraction(conn, runId, thirdNote, {
        commentId: "c3",
        content: "甲醛超标",
        problem: "从合并过来",
        status: "unconfirmed",
      });
      const suggested = await insertCommentExtraction(conn, runId, firstNote, {
        commentId: "c4",
        content: "建议看这条",
        problem: "建议配对",
        status: "unconfirmed",
      });
      const looseA = await insertCommentExtraction(conn, runId, secondNote, {
        commentId: "c5",
        content: "未归并甲",
        problem: "未归并问题",
        status: "unconfirmed",
      });
      const looseB = await insertCommentExtraction(conn, runId, thirdNote, {
        commentId: "c6",
        content: "未归并乙",
        problem: "未　归并问题",
        status: "unconfirmed",
      });
      const looseSuggest = await insertCommentExtraction(conn, runId, fourthNote, {
        commentId: "c7",
        content: "另一条建议",
        problem: "建议配对",
        status: "unconfirmed",
      });
      const droppedComment = await insertCommentExtraction(conn, runId, firstNote, {
        commentId: "c8",
        content: "丢掉的",
        problem: "已丢弃问题",
        status: "unconfirmed",
      });
      const droppedTwin = await insertCommentExtraction(conn, runId, secondNote, {
        commentId: "c9",
        content: "丢掉的另一条",
        problem: "已丢弃问题",
        status: "unconfirmed",
      });
      const author = await insertAuthorExtraction(conn, runId, firstNote, contentHash(["note-d1"]), { problem: "作者也提到" });
      await insertEvidence(conn, kept, linkedA.extractionId, "human");
      await insertEvidence(conn, kept, linkedAgain, "human");
      await insertEvidence(conn, kept, linkedB.extractionId, "human");
      await insertEvidence(conn, kept, author, "human");
      await insertEvidence(conn, merged, fromMerge.extractionId, "human");
      await insertEvidence(conn, kept, suggested.extractionId, "ai_suggested");
      await insertEvidence(conn, dropped, droppedComment.extractionId, "human");
      beforeEvidence.evidence = await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence");

      const result = await invoke(["opc", "stats"]);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"), beforeEvidence.evidence);
      const demandLines = result.stdout.split("\n").filter((line) => line.startsWith("demand: "));
      assert.deepEqual(demandLines, [`demand: ${kept}`]);
      const demand = section(result.stdout, "需求");
      assert.match(demand, new RegExp(`demand: ${kept}`));
      assert.match(demand, /title: 保留/);
      assert.match(demand, /评论证据: 3/);
      assert.equal(demand.includes("评论证据: 4"), false);
      assert.match(section(result.stdout, "汇总"), /两边都出现的需求: 1/);

      const unmerged = section(result.stdout, "尚未归并");
      assert.equal(unmerged.includes("已链接问题"), false);
      assert.equal(unmerged.includes("从合并过来"), false);
      const groups = unmerged.split("\n").filter((line) => line.startsWith("extractions: "));
      assert.ok(groups.some((line) => sameIds(line, [looseA.extractionId, looseB.extractionId])));
      assert.ok(groups.some((line) => sameIds(line, [suggested.extractionId, looseSuggest.extractionId])));
      assert.ok(groups.some((line) => sameIds(line, [droppedComment.extractionId, droppedTwin.extractionId])));
      assert.match(unmerged, /problem: 未归并问题/);
      for (const id of [linkedA.extractionId, linkedAgain, linkedB.extractionId, fromMerge.extractionId, author]) {
        assert.equal(
          groups.some((line) => idsOn(line).includes(id)),
          false,
          String(id)
        );
      }
    } finally {
      await conn.end();
    }
  });
});

function heat(liked: number | null, collected: number | null, commentCount: number | null, shares: number | null): Heat {
  return { liked, collected, commentCount, shares };
}

function section(text: string, header: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(header);
  assert.ok(start >= 0, header);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (SECTION_HEADERS.has(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

function keywordBlock(keywords: string, name: string): string {
  return headedBlock(keywords, `keyword: ${name}`, (line) => line.startsWith("keyword: "));
}

function noteBlock(notes: string, noteId: string): string {
  return headedBlock(notes, `note_id: ${noteId}`, (line) => line.startsWith("note_id: "));
}

function headedBlock(text: string, startLine: string, isNext: (line: string) => boolean): string {
  const lines = text.split("\n");
  const start = lines.indexOf(startLine);
  assert.ok(start >= 0, startLine);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (isNext(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function idsOn(line: string): number[] {
  return line.slice("extractions: ".length).split(", ").map(Number);
}

function sameIds(line: string, ids: number[]): boolean {
  const listed = idsOn(line).sort((a, b) => a - b);
  const expected = [...ids].sort((a, b) => a - b);
  return listed.length === expected.length && listed.every((id, index) => id === expected[index]);
}

async function insertRun(conn: Connection): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO analysis_runs (kind, status, item_count, started_at) VALUES ('rule_signal', 'succeeded', 0, ?)`,
    [SEEN]
  );
  return result.insertId;
}

async function insertKeyword(conn: Connection, text: string): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO keywords (\`text\`, created_at) VALUES (?, ?)`,
    [text, SEEN]
  );
  return result.insertId;
}

async function insertBatch(conn: Connection): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO collect_batches
       (status, pace_ms, max_notes, comment_pages, with_author, started_at, created_at)
     VALUES ('succeeded', 20000, 15, 1, 0, ?, ?)`,
    [SEEN, SEEN]
  );
  return result.insertId;
}

async function insertTask(conn: Connection, batchId: number, keywordId: number): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO collect_tasks (batch_id, kind, keyword_id, page_limit, status, created_at)
     VALUES (?, 'keyword_search', ?, 1, 'succeeded', ?)`,
    [batchId, keywordId, SEEN]
  );
  return result.insertId;
}

async function insertNote(
  conn: Connection,
  input: { noteId: string; publishedAt: string | null; contentHash?: string }
): Promise<number> {
  const hash = input.contentHash ?? contentHash([input.noteId]);
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, title, body, published_at, web_url, xsec_token, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [input.noteId, input.noteId, input.noteId, input.publishedAt, `https://www.xiaohongshu.com/explore/${input.noteId}`, SECRET_TOKEN, hash, SECRET_RAW, SEEN, SEEN]
  );
  return result.insertId;
}

async function insertMetrics(conn: Connection, notePk: number, batchId: number, counts: Heat, collectedAt: string): Promise<void> {
  await conn.query(
    `INSERT INTO note_metrics
       (note_id, batch_id, liked_count, collected_count, comment_count, share_count, collected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [notePk, batchId, counts.liked, counts.collected, counts.commentCount, counts.shares, collectedAt]
  );
}

async function insertSource(conn: Connection, notePk: number, taskId: number, keywordId: number): Promise<void> {
  await conn.query(
    `INSERT INTO note_sources (note_id, task_id, keyword_id, discovered_at) VALUES (?, ?, ?, ?)`,
    [notePk, taskId, keywordId, SEEN]
  );
}

async function insertCommentExtraction(
  conn: Connection,
  runId: number,
  notePk: number,
  input: {
    commentId: string;
    content: string;
    problem: string | null;
    status: string;
    payment?: string | null;
    seeking?: string | null;
    contentHash?: string;
  }
): Promise<{ extractionId: number; commentPk: number; contentHash: string }> {
  const storedHash = contentHash([input.content]);
  const extractionHash = input.contentHash ?? storedHash;
  const [comment] = await conn.query<ResultSetHeader>(
    `INSERT INTO comments
       (platform, comment_id, note_id, content, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?)`,
    [input.commentId, notePk, input.content, storedHash, SECRET_RAW, SEEN, SEEN]
  );
  const extractionId = await insertExtraction(conn, runId, {
    notePk,
    commentPk: comment.insertId,
    contentHash: extractionHash,
    speakerRole: "commenter",
    problem: input.problem,
    status: input.status,
    payment: input.payment ?? null,
    seeking: input.seeking ?? null,
  });
  return { extractionId, commentPk: comment.insertId, contentHash: storedHash };
}

async function insertAuthorExtraction(
  conn: Connection,
  runId: number,
  notePk: number,
  noteHash: string,
  input: { problem: string; payment?: string | null }
): Promise<number> {
  return insertExtraction(conn, runId, {
    notePk,
    commentPk: null,
    contentHash: noteHash,
    speakerRole: "author_voice",
    problem: input.problem,
    status: "unconfirmed",
    payment: input.payment ?? null,
    seeking: null,
  });
}

async function insertExtraction(
  conn: Connection,
  runId: number,
  input: {
    notePk: number;
    commentPk: number | null;
    contentHash: string;
    speakerRole: "author_voice" | "commenter";
    problem: string | null;
    status: string;
    payment?: string | null;
    seeking?: string | null;
  }
): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO extractions (
       run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
       problem, seeking_solution, payment_signal, quote, status, origin, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rule', ?)`,
    [
      runId,
      input.commentPk == null ? "note" : "comment",
      input.notePk,
      input.commentPk,
      input.speakerRole,
      input.contentHash,
      input.problem,
      input.seeking ?? null,
      input.payment ?? null,
      input.problem,
      input.status,
      SEEN,
    ]
  );
  return result.insertId;
}

async function insertReview(conn: Connection, extractionId: number, action: string, editedJson: string | null): Promise<void> {
  await conn.query(
    `INSERT INTO extraction_reviews (extraction_id, action, edited_json, note, created_at) VALUES (?, ?, ?, NULL, ?)`,
    [extractionId, action, editedJson, SEEN]
  );
}

async function insertDemand(conn: Connection, title: string, status: string, mergedInto: number | null): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO demands (title, status, merged_into_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    [title, status, mergedInto, SEEN, SEEN]
  );
  return result.insertId;
}

async function insertEvidence(conn: Connection, demandId: number, extractionId: number, linkedBy: string): Promise<void> {
  await conn.query(
    `INSERT INTO demand_evidence (demand_id, extraction_id, linked_by, created_at) VALUES (?, ?, ?, ?)`,
    [demandId, extractionId, linkedBy, SEEN]
  );
}

async function tableCounts(conn: Connection): Promise<Record<string, number>> {
  const tables = [
    "keywords",
    "notes",
    "comments",
    "extractions",
    "extraction_reviews",
    "demands",
    "demand_evidence",
    "note_metrics",
    "analysis_runs",
  ];
  const counts: Record<string, number> = {};
  for (const table of tables) counts[table] = await count(conn, `SELECT COUNT(*) AS n FROM ${table}`);
  return counts;
}

async function count(conn: Connection, sql: string): Promise<number> {
  const [rows] = await conn.query<RowDataPacket[]>(sql);
  return Number(rows[0]?.n);
}

async function invoke(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  let stdout = "";
  let stderr = "";
  const log = console.log;
  const error = console.error;
  const previousCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...parts: unknown[]) => {
    stdout += `${parts.map(String).join(" ")}\n`;
  };
  console.error = (...parts: unknown[]) => {
    stderr += `${parts.map(String).join(" ")}\n`;
  };
  try {
    const program = new Command();
    program.exitOverride();
    program.name("redbook");
    registerOpcCommands(program, {
      getClient: async () => {
        throw new Error("stats must not open a client");
      },
    });
    await program.parseAsync(args, { from: "user" });
  } catch (err) {
    stderr += err instanceof Error ? `${err.message}\n` : `${String(err)}\n`;
    if (process.exitCode === undefined) process.exitCode = 1;
  } finally {
    console.log = log;
    console.error = error;
  }
  const code = process.exitCode ?? 0;
  process.exitCode = previousCode ?? 0;
  return { stdout, stderr, code };
}
