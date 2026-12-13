import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Command } from "commander";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import {
  DIMENSIONS,
  DIMENSION_LABELS,
  adoptedScore,
  canMarkPromising,
  formatOpportunity,
  formatScoreSummary,
  objectiveAuthenticity,
  objectivePayment,
  type OpportunityView,
} from "../../src/opc/analysis/opportunity.js";
import { countDemandSignals } from "../../src/opc/analysis/stats.js";
import { contentHash } from "../../src/opc/collect/hash.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { registerOpcCommands } from "../../src/opc/register.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const SEEN = "2026-12-13T00:00:00.000Z";
const RAW = "{}";
const NOTE_BODY = "作者正文";

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("opportunity rules", () => {
  test("objective drafts stay at 2, and no commenter evidence stays unknown", () => {
    assert.equal(objectiveAuthenticity(0).score, null);
    assert.equal(objectivePayment(0).score, null);
    assert.equal(objectiveAuthenticity(1).score, 1);
    assert.equal(objectivePayment(1).score, 1);
    for (const count of [0, 1, 2, 3, 4, 10, 100]) {
      const authenticity = objectiveAuthenticity(count).score;
      const payment = objectivePayment(count).score;
      assert.notEqual(authenticity, 3);
      assert.notEqual(payment, 3);
      assert.ok(authenticity == null || authenticity <= 2);
      assert.ok(payment == null || payment <= 2);
    }
    assert.equal(objectiveAuthenticity(2).score, 2);
    assert.equal(objectiveAuthenticity(3).score, 2);
    assert.equal(objectivePayment(2).score, 2);
  });

  test("an empty objective row outranks a model score, and a current human score outranks both", () => {
    const ruled = adoptedScore([
      { id: 1, origin: "objective", score: null, rationale: "没有评论者证据", isCurrent: false },
      { id: 2, origin: "ai", score: 3, rationale: "模型", isCurrent: true },
    ]);
    assert.equal(ruled?.origin, "objective");
    assert.equal(ruled?.score, null);
    const human = adoptedScore([
      { id: 1, origin: "ai", score: 3, rationale: "模型", isCurrent: false },
      { id: 2, origin: "objective", score: 2, rationale: "规则", isCurrent: false },
      { id: 3, origin: "human", score: 1, rationale: "人工", isCurrent: true },
    ]);
    assert.equal(human?.origin, "human");
    assert.equal(human?.score, 1);
  });

  test("fewer than four known scores has no average, and null is not treated as zero", () => {
    assert.equal(formatScoreSummary([null, null, null, null, null, null, null, null]), "汇总: 材料不足");
    assert.equal(formatScoreSummary([1, 2, 3, null, null, null, null, null]), "汇总: 材料不足");
    assert.equal(formatScoreSummary([1, 2, 3, null, null, null, null, null]).includes("平均"), false);
    assert.equal(
      formatScoreSummary([3, 3, 3, 3, null, null, null, null]),
      "汇总: 3\n说明: 这是已填写维度的平均，不是市场预测"
    );
    assert.equal(
      formatScoreSummary([1, 2, 3, 0, null, null, null, null]),
      "汇总: 1.5\n说明: 这是已填写维度的平均，不是市场预测"
    );
    const text = formatOpportunity(sampleView([3, 3, 3, 3, null, null, null, null]));
    assert.match(text, /汇总: 3\n说明: 这是已填写维度的平均，不是市场预测/);
    assert.match(text, /status: researching/);
    assert.equal(canMarkPromising(null, 3), false);
    assert.equal(canMarkPromising(0, null), false);
    assert.equal(canMarkPromising(0, 0), true);
  });

  test("score and status are separate commands and do not read likes or call the platform", () => {
    const program = new Command();
    program.exitOverride();
    registerOpcCommands(program, {
      getClient: async () => {
        throw new Error("opportunity must not open a client");
      },
    });
    const opc = program.commands.find((command) => command.name() === "opc");
    assert.ok(opc);
    const names = opc.commands.map((command) => command.name());
    assert.ok(names.includes("opportunity"));
    assert.ok(names.includes("score"));
    assert.ok(names.includes("validate"));
    const opportunity = opc.commands.find((command) => command.name() === "opportunity");
    assert.deepEqual(
      opportunity?.commands.map((command) => command.name()).sort(),
      ["new", "show", "status"]
    );
    const score = opc.commands.find((command) => command.name() === "score");
    const status = opportunity?.commands.find((command) => command.name() === "status");
    assert.equal(score?.helpInformation().includes("--status"), false);
    assert.equal(status?.helpInformation().includes("--score"), false);
    assert.equal(status?.helpInformation().includes("--dimension"), false);
    const source = readFileSync(join(process.cwd(), "src/opc/analysis/opportunity.ts"), "utf8");
    assert.equal(source.includes("note_metrics"), false);
    assert.equal(source.includes("liked_count"), false);
    assert.equal(source.includes("DELETE"), false);
    assert.equal(source.includes("fetch("), false);
    assert.equal(source.includes("XhsClient"), false);
    assert.equal(source.includes("cookies"), false);
    assert.equal(source.includes("SET score"), false);
    assert.equal(source.includes("payment = 3"), false);
    assert.equal((source.match(/INSERT INTO opportunity_scores/g) ?? []).length, 1);
    assert.equal((source.match(/INSERT INTO validations/g) ?? []).length, 1);
    assert.equal((source.match(/UPDATE opportunities/g) ?? []).length, 1);
    assert.equal((source.match(/UPDATE opportunity_scores/g) ?? []).length, 1);
  });

  test("incomplete flags fail before a database is opened", async () => {
    const title = await invoke(["opc", "opportunity", "new", "--demand", "1"]);
    assert.equal(title.code, 1);
    assert.match(title.stderr, /--title is required/);
    const blank = await invoke(["opc", "opportunity", "new", "--demand", "1", "--title", "  "]);
    assert.equal(blank.code, 1);
    assert.match(blank.stderr, /--title must not be empty/);
    const createdPromising = await invoke(["opc", "opportunity", "new", "--demand", "1", "--title", "甲醛", "--status", "promising"]);
    assert.equal(createdPromising.code, 1);
    assert.match(createdPromising.stderr, /unknown option '--status'/);
    const partial = await invoke(["opc", "score", "1", "--dimension", "authenticity", "--score", "3"]);
    assert.equal(partial.code, 1);
    assert.match(partial.stderr, /--dimension, --score, and --rationale/);
    const low = await invoke(["opc", "score", "1", "--dimension", "likes", "--score", "3", "--rationale", "热度"]);
    assert.equal(low.code, 1);
    assert.match(low.stderr, /--dimension must be one of/);
    for (const dimension of DIMENSIONS) {
      const accepted = await invoke(["opc", "score", "1", "--dimension", dimension, "--score", "1"]);
      assert.match(accepted.stderr, /--rationale/, dimension);
      assert.equal(accepted.stderr.includes("must be one of"), false, dimension);
    }
    const viaScore = await invoke(["opc", "score", "1", "--status", "promising"]);
    assert.equal(viaScore.code, 1);
    assert.equal(viaScore.stdout, "");
    assert.match(viaScore.stderr, /unknown option '--status'/);
    const viaStatus = await invoke(["opc", "opportunity", "status", "1", "--status", "validating", "--score", "3"]);
    assert.equal(viaStatus.code, 1);
    assert.match(viaStatus.stderr, /unknown option '--score'/);
    const badStatus = await invoke(["opc", "opportunity", "status", "1", "--status", "hot"]);
    assert.equal(badStatus.code, 1);
    assert.match(badStatus.stderr, /--status must be/);
    const badKind = await invoke(["opc", "validate", "1", "--kind", "sale", "--summary", "成交"]);
    assert.equal(badKind.code, 1);
    assert.match(badKind.stderr, /--kind must be/);
    const transaction = await invoke(["opc", "validate", "1", "--kind", "transaction", "--outcome", "supports"]);
    assert.equal(transaction.code, 1);
    assert.match(transaction.stderr, /--summary is required/);
    assert.equal(title.stderr.includes("opportunity must not open a client"), false);
  });
});

describe("opportunity commands", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  test("no commenter evidence keeps authenticity unknown and the summary has no average", async () => {
    const conn = await openDatabase();
    try {
      await conn.query(
        `INSERT INTO demands (title, statement, domain, status, merged_into_id, created_at, updated_at)
         VALUES ('丢弃', NULL, NULL, 'dropped', NULL, ?, ?)`,
        [SEEN, SEEN]
      );
      const missing = await invoke(["opc", "opportunity", "new", "--demand", "99", "--title", "不存在"]);
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /Demand 99 was not found/);
      const dropped = await invoke(["opc", "opportunity", "new", "--demand", "1", "--title", "已丢弃"]);
      assert.equal(dropped.code, 1);
      assert.match(dropped.stderr, /not open/);

      const runId = await insertRun(conn);
      const authorId = await insertAuthorExtraction(conn, runId);
      const praiseId = await insertCommentExtraction(conn, runId, {
        noteId: "note-praise",
        commentId: "c-praise",
        content: "好看",
        problem: "好看",
        status: "not_a_demand",
        payment: null,
      });
      const suggestedId = await insertCommentExtraction(conn, runId, {
        noteId: "note-suggest",
        commentId: "c-suggest",
        content: "这个检测多少钱",
        problem: "想知道检测价格",
        status: "confirmed",
        payment: "seeking_paid",
      });
      const demandId = await linkDemand("甲醛", [authorId, praiseId]);
      await conn.query(
        `INSERT INTO demand_evidence (demand_id, extraction_id, linked_by, created_at) VALUES (?, ?, 'ai_suggested', ?)`,
        [demandId, suggestedId, SEEN]
      );
      const signals = await countDemandSignals(conn, demandId);
      assert.equal(signals.state, "open");
      if (signals.state !== "open") return;
      assert.equal(signals.commentEvidence, 0);
      assert.equal(signals.paymentComments, 0);
      const stats = await invoke(["opc", "stats"]);
      assert.equal(stats.code, 0, stats.stderr);
      assert.match(stats.stdout, /评论证据: 0/);

      const created = await invoke(["opc", "opportunity", "new", "--demand", String(demandId), "--title", "检测服务"]);
      assert.equal(created.code, 0, created.stderr);
      const opportunityId = createdId(created.stdout);
      const shown = await invoke(["opc", "opportunity", "show", String(opportunityId)]);
      assert.equal(shown.code, 0, shown.stderr);
      assert.match(shown.stdout, /authenticity 需求真实性\n采用: 空\n来源: objective/);
      assert.match(shown.stdout, /payment 付费信号\n采用: 空/);
      assert.match(shown.stdout, /delivery 交付可行性\n采用: 空/);
      assert.match(shown.stdout, /^汇总: 材料不足$/m);
      assert.equal(shown.stdout.includes("平均"), false);
      assert.equal(shown.stdout.includes("opportunity must not open a client"), false);

      const authenticity = await one(
        conn,
        `SELECT score, origin FROM opportunity_scores WHERE opportunity_id = ? AND dimension = 'authenticity' AND is_current = 1`,
        [opportunityId]
      );
      assert.equal(authenticity.score, null);
      assert.equal(authenticity.origin, "objective");
      const payment = await one(
        conn,
        `SELECT score FROM opportunity_scores WHERE opportunity_id = ? AND dimension = 'payment' AND is_current = 1`,
        [opportunityId]
      );
      assert.equal(payment.score, null);
      assert.equal(await count(conn, `SELECT COUNT(*) AS n FROM opportunity_scores WHERE score = 3`), 0);
    } finally {
      await conn.end();
    }
  });

  test("two paid comments cap the objective drafts at 2, and a transaction does not raise payment", async () => {
    const conn = await openDatabase();
    try {
      const runId = await insertRun(conn);
      const firstExtraction = await insertCommentExtraction(conn, runId, {
        noteId: "note-a",
        commentId: "c-a",
        content: "检测一次多少钱",
        problem: "想知道检测价格",
        status: "confirmed",
        payment: "seeking_paid",
      });
      const secondExtraction = await insertCommentExtraction(conn, runId, {
        noteId: "note-b",
        commentId: "c-b",
        content: "我已经付钱测过",
        problem: "做过付费检测",
        status: "unconfirmed",
        payment: "paid",
      });
      const kept = await linkDemand("价格", [firstExtraction]);
      const mergedAway = await linkDemand("复测", [secondExtraction]);
      const merged = await invoke(["opc", "demand", "merge", String(mergedAway), "--into", String(kept)]);
      assert.equal(merged.code, 0, merged.stderr);
      const blocked = await invoke(["opc", "opportunity", "new", "--demand", String(mergedAway), "--title", "被合并"]);
      assert.equal(blocked.code, 1);
      assert.match(blocked.stderr, /not open/);

      const signals = await countDemandSignals(conn, kept);
      assert.deepEqual(signals, { state: "open", commentEvidence: 2, paymentComments: 2 });
      const stats = await invoke(["opc", "stats"]);
      assert.equal(stats.code, 0, stats.stderr);
      assert.equal((stats.stdout.match(/评论证据: 2/g) ?? []).length, 1);

      const created = await invoke(["opc", "opportunity", "new", "--demand", String(kept), "--title", "上门检测"]);
      assert.equal(created.code, 0, created.stderr);
      const opportunityId = createdId(created.stdout);
      assert.match(created.stdout, /researching/);
      const before = await scoreTable(conn, opportunityId);
      assert.deepEqual(
        before.map((row) => ({ dimension: row.dimension, score: num(row.score), origin: row.origin })),
        [
          { dimension: "authenticity", score: 2, origin: "objective" },
          { dimension: "payment", score: 2, origin: "objective" },
        ]
      );
      assert.equal(before.some((row) => num(row.score) === 3), false);

      const noted = await invoke([
        "opc",
        "validate",
        String(opportunityId),
        "--kind",
        "transaction",
        "--summary",
        "对方付了检测费",
        "--outcome",
        "supports",
        "--happened-at",
        "2026-12-13T01:00:00.000Z",
      ]);
      assert.equal(noted.code, 0, noted.stderr);
      assert.match(noted.stdout, new RegExp(`validation \\d+ opportunity ${opportunityId} transaction`));
      assert.equal(noted.stdout.includes("采用"), false);
      const after = await scoreTable(conn, opportunityId);
      assert.deepEqual(after, before);
      const payment = after.find((row) => row.dimension === "payment");
      assert.equal(num(payment?.score), 2);
      assert.notEqual(num(payment?.score), 3);
      const validation = await one(conn, `SELECT kind, outcome, summary FROM validations WHERE opportunity_id = ?`, [opportunityId]);
      assert.equal(validation.kind, "transaction");
      assert.equal(validation.outcome, "supports");
      assert.equal(validation.summary, "对方付了检测费");

      const shown = await invoke(["opc", "opportunity", "show", String(opportunityId)]);
      assert.equal(shown.code, 0, shown.stderr);
      assert.match(shown.stdout, /authenticity 需求真实性\n采用: 2/);
      assert.match(shown.stdout, /payment 付费信号\n采用: 2/);
      assert.match(shown.stdout, /^汇总: 材料不足$/m);
      assert.equal(shown.stdout.includes("平均"), false);
      assert.match(shown.stdout, /kind: transaction/);
    } finally {
      await conn.end();
    }
  });

  test("a human score keeps the model row, and status does not fill scores or follow the score command", async () => {
    const conn = await openDatabase();
    try {
      await conn.query(
        `INSERT INTO demands (title, statement, domain, status, merged_into_id, created_at, updated_at)
         VALUES ('空需求', NULL, NULL, 'open', NULL, ?, ?)`,
        [SEEN, SEEN]
      );
      const created = await invoke(["opc", "opportunity", "new", "--demand", "1", "--title", "记事"]);
      assert.equal(created.code, 0, created.stderr);
      const opportunityId = createdId(created.stdout);
      const original = await one(conn, `SELECT status, updated_at FROM opportunities WHERE id = ?`, [opportunityId]);
      await conn.query(
        `INSERT INTO opportunity_scores
           (opportunity_id, dimension, score, rationale, origin, is_current, created_at)
         VALUES (?, 'intensity', 3, '模型草稿', 'ai', 1, ?)`,
        [opportunityId, SEEN]
      );

      const scored = await invoke([
        "opc",
        "score",
        String(opportunityId),
        "--dimension",
        "intensity",
        "--score",
        "1",
        "--rationale",
        "访谈后改成 1",
      ]);
      assert.equal(scored.code, 0, scored.stderr);
      assert.match(scored.stdout, /status: researching/);
      assert.match(scored.stdout, /intensity 需求强度\n采用: 1\n来源: human/);
      assert.match(scored.stdout, /历史: ai 3 模型草稿/);
      const intensity = await rows(
        conn,
        `SELECT origin, score, is_current FROM opportunity_scores WHERE opportunity_id = ? AND dimension = 'intensity' ORDER BY id`,
        [opportunityId]
      );
      assert.deepEqual(
        intensity.map((row) => ({ origin: row.origin, score: num(row.score), isCurrent: num(row.is_current) })),
        [
          { origin: "ai", score: 3, isCurrent: 0 },
          { origin: "human", score: 1, isCurrent: 1 },
        ]
      );
      const untouched = await one(conn, `SELECT status, updated_at FROM opportunities WHERE id = ?`, [opportunityId]);
      assert.equal(untouched.status, "researching");
      assert.equal(untouched.updated_at, original.updated_at);

      const throughScore = await invoke(["opc", "score", String(opportunityId), "--status", "promising"]);
      assert.equal(throughScore.code, 1);
      assert.match(throughScore.stderr, /unknown option '--status'/);
      assert.equal((await one(conn, `SELECT status FROM opportunities WHERE id = ?`, [opportunityId])).status, "researching");

      const beforeStatus = await scoreTable(conn, opportunityId);
      const promising = await invoke(["opc", "opportunity", "status", String(opportunityId), "--status", "promising"]);
      assert.equal(promising.code, 1);
      assert.match(promising.stderr, /delivery score and a viability score/);
      assert.equal(promising.stdout.includes("采用"), false);
      assert.deepEqual(await scoreTable(conn, opportunityId), beforeStatus);
      assert.equal((await one(conn, `SELECT status FROM opportunities WHERE id = ?`, [opportunityId])).status, "researching");

      const validating = await invoke(["opc", "opportunity", "status", String(opportunityId), "--status", "validating"]);
      assert.equal(validating.code, 0, validating.stderr);
      assert.match(validating.stdout, new RegExp(`opportunity ${opportunityId} status validating`));
      assert.equal(validating.stdout.includes("采用"), false);
      assert.deepEqual(await scoreTable(conn, opportunityId), beforeStatus);
      assert.equal((await one(conn, `SELECT status FROM opportunities WHERE id = ?`, [opportunityId])).status, "validating");

      const delivery = await invoke([
        "opc",
        "score",
        String(opportunityId),
        "--dimension",
        "delivery",
        "--score",
        "0",
        "--rationale",
        "先做一版检测清单",
      ]);
      assert.equal(delivery.code, 0, delivery.stderr);
      assert.match(delivery.stdout, /status: validating/);
      const viability = await invoke([
        "opc",
        "score",
        String(opportunityId),
        "--dimension",
        "viability",
        "--score",
        "0",
        "--rationale",
        "还不知道价格",
      ]);
      assert.equal(viability.code, 0, viability.stderr);
      assert.match(viability.stdout, /status: validating/);
      const scoredRows = await scoreTable(conn, opportunityId);
      assert.equal((await one(conn, `SELECT status FROM opportunities WHERE id = ?`, [opportunityId])).status, "validating");

      const marked = await invoke(["opc", "opportunity", "status", String(opportunityId), "--status", "promising"]);
      assert.equal(marked.code, 0, marked.stderr);
      assert.match(marked.stdout, /status promising/);
      assert.equal(marked.stdout.includes("采用"), false);
      assert.deepEqual(await scoreTable(conn, opportunityId), scoredRows);
      assert.equal((await one(conn, `SELECT status FROM opportunities WHERE id = ?`, [opportunityId])).status, "promising");
      const authenticity = await one(
        conn,
        `SELECT score FROM opportunity_scores WHERE opportunity_id = ? AND dimension = 'authenticity' AND is_current = 1`,
        [opportunityId]
      );
      assert.equal(authenticity.score, null);
    } finally {
      await conn.end();
    }
  });
});

function sampleView(scores: (number | null)[]): OpportunityView {
  return {
    id: 1,
    demandId: 1,
    title: "甲醛",
    status: "researching",
    summary: null,
    dimensions: DIMENSIONS.map((dimension, index) => ({
      dimension,
      label: DIMENSION_LABELS[dimension],
      adopted: {
        score: scores[index] ?? null,
        origin: scores[index] == null ? null : "human",
        rationale: scores[index] == null ? null : "填写",
      },
      objective: null,
      model: null,
      history: [],
    })),
    validations: [],
  };
}

function createdId(stdout: string): number {
  const id = Number(/^opportunity (\d+) /.exec(stdout)?.[1]);
  assert.ok(id > 0, stdout);
  return id;
}

async function linkDemand(title: string, extractionIds: number[]): Promise<number> {
  const result = await invoke(["opc", "demand", "link", "--title", title, ...extractionIds.flatMap((id) => ["--extraction", String(id)])]);
  assert.equal(result.code, 0, result.stderr);
  return createdDemandId(result.stdout);
}

function createdDemandId(stdout: string): number {
  const id = Number(/^demand (\d+) /.exec(stdout)?.[1]);
  assert.ok(id > 0, stdout);
  return id;
}

async function insertRun(conn: Connection): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO analysis_runs (kind, status, item_count, started_at) VALUES ('rule_signal', 'succeeded', 0, ?)`,
    [SEEN]
  );
  return result.insertId;
}

async function insertAuthorExtraction(conn: Connection, runId: number): Promise<number> {
  const noteHash = contentHash(["note-author", NOTE_BODY]);
  const [note] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, title, body, web_url, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', 'note-author', 'note-author', ?, 'https://www.xiaohongshu.com/explore/note-author', ?, ?, ?, ?)`,
    [NOTE_BODY, noteHash, RAW, SEEN, SEEN]
  );
  const [extraction] = await conn.query<ResultSetHeader>(
    `INSERT INTO extractions (
       run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
       problem, quote, status, origin, created_at
     ) VALUES (?, 'note', ?, NULL, 'author_voice', ?, '我想测甲醛', ?, 'confirmed', 'rule', ?)`,
    [runId, note.insertId, noteHash, NOTE_BODY, SEEN]
  );
  return extraction.insertId;
}

async function insertCommentExtraction(
  conn: Connection,
  runId: number,
  input: {
    noteId: string;
    commentId: string;
    content: string;
    problem: string | null;
    status: string;
    payment: string | null;
  }
): Promise<number> {
  const noteHash = contentHash([input.noteId, NOTE_BODY]);
  const commentHash = contentHash([input.content]);
  const [note] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, title, body, web_url, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      input.noteId,
      input.noteId,
      NOTE_BODY,
      `https://www.xiaohongshu.com/explore/${input.noteId}`,
      noteHash,
      RAW,
      SEEN,
      SEEN,
    ]
  );
  const [comment] = await conn.query<ResultSetHeader>(
    `INSERT INTO comments
       (platform, comment_id, note_id, content, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?)`,
    [input.commentId, note.insertId, input.content, commentHash, RAW, SEEN, SEEN]
  );
  const [extraction] = await conn.query<ResultSetHeader>(
    `INSERT INTO extractions (
       run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
       problem, quote, payment_signal, status, origin, created_at
     ) VALUES (?, 'comment', ?, ?, 'commenter', ?, ?, ?, ?, ?, 'rule', ?)`,
    [runId, note.insertId, comment.insertId, commentHash, input.problem, input.content, input.payment, input.status, SEEN]
  );
  return extraction.insertId;
}

async function scoreTable(conn: Connection, opportunityId: number): Promise<RowDataPacket[]> {
  return rows(
    conn,
    `SELECT dimension, score, origin, is_current, rationale FROM opportunity_scores WHERE opportunity_id = ? ORDER BY id`,
    [opportunityId]
  );
}

function num(value: unknown): number | null {
  if (value == null) return null;
  return Number(value);
}

async function count(conn: Connection, sql: string, params: unknown[] = []): Promise<number> {
  const row = await one(conn, sql, params);
  return Number(row.n);
}

async function one(conn: Connection, sql: string, params: unknown[] = []): Promise<RowDataPacket> {
  const found = await rows(conn, sql, params);
  const row = found[0];
  assert.ok(row, sql);
  return row;
}

async function rows(conn: Connection, sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
  const [found] = await conn.query<RowDataPacket[]>(sql, params);
  return found.map((row) => ({ ...row }));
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
        throw new Error("opportunity must not open a client");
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
