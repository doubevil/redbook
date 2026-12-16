import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import {
  decideMergeSuggestion,
  mergeCandidates,
  planCandidateDrafts,
  promoteCandidate,
  reconcileCandidates,
  type SourceExtraction,
} from "../../src/opc/analysis/candidates.js";
import { suggestClusters } from "../../src/opc/analysis/cluster.js";
import type { ModelProvider } from "../../src/opc/analysis/provider.js";
import { createOpportunity } from "../../src/opc/analysis/opportunity.js";
import { contentHash } from "../../src/opc/collect/hash.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { initDatabase } from "../../src/opc/db/migrate.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const SEEN = "2026-12-15T00:00:00.000Z";

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("candidate planning", () => {
  test("a rule inquiry stays a candidate when the model says it is not a demand", () => {
    const drafts = planCandidateDrafts([
      source({ id: 1, origin: "rule", status: "unconfirmed", signals: [{ kind: "purchase_intent", detail: "inquiry", quote: "怎么收费" }] }),
      source({ id: 2, origin: "ai", status: "not_a_demand", problem: "定制怎么收费" }),
    ]);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.strength, "clear");
    assert.equal(drafts[0]!.problem, null);
    assert.equal(drafts[0]!.aiProblem, "定制怎么收费");
    assert.equal(drafts[0]!.aiDemandJudgment, "not_a_demand");
    assert.equal(drafts[0]!.ruleJudgment, "unconfirmed");
    assert.deepEqual(drafts[0]!.ruleIds, [1]);
    assert.deepEqual(drafts[0]!.aiIds, [2]);
  });

  test("a model problem with no rule hit is a candidate and not an open demand", () => {
    const drafts = planCandidateDrafts([
      source({ id: 3, origin: "rule", status: "not_a_demand" }),
      source({ id: 4, origin: "ai", status: "unconfirmed", problem: "想要记事并打钩", confidence: "medium" }),
    ]);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.strength, "possible");
    assert.equal(drafts[0]!.problem, "想要记事并打钩");
    assert.equal(drafts[0]!.evidenceRole, "commenter");
  });

  test("a model denial that still wrote a problem is a weak candidate", () => {
    const drafts = planCandidateDrafts([
      source({ id: 5, origin: "rule", status: "unconfirmed", commentPk: 10 }),
      source({ id: 6, origin: "ai", status: "not_a_demand", problem: "领英注册困难", commentPk: 10 }),
    ]);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0]!.strength, "weak");
    assert.equal(drafts[0]!.problem, null);
    assert.equal(drafts[0]!.aiProblem, "领英注册困难");
  });

  test("author text, comments, and replies stay different roles", () => {
    const drafts = planCandidateDrafts([
      source({ id: 6, origin: "rule", sourceKind: "note", commentPk: null, signals: [{ kind: "help", detail: null, quote: "请教" }] }),
      source({ id: 7, origin: "ai", status: "unconfirmed", problem: "记事", commentPk: 2 }),
      source({ id: 8, origin: "ai", status: "unconfirmed", problem: "订单导入", commentPk: 3, reply: true }),
    ]);
    assert.deepEqual(
      drafts.map((draft) => draft.evidenceRole).sort(),
      ["author_voice", "commenter", "reply"]
    );
  });

  test("two different tool requests are not folded into one draft", () => {
    const drafts = planCandidateDrafts([
      source({ id: 9, origin: "ai", status: "unconfirmed", problem: "记事并打钩", commentPk: 8 }),
      source({ id: 10, origin: "ai", status: "unconfirmed", problem: "订单识别导入表格", commentPk: 9 }),
    ]);
    assert.equal(drafts.length, 2);
  });
});

describe("candidate harvest", { concurrency: 1 }, () => {
  before(async () => {
    await resetTestDatabase();
  });

  test("one piece of evidence can become an open demand only after a person confirms", async () => {
    const conn = await openDatabase();
    try {
      const runId = await insertRun(conn, "ai_extract");
      const row = await insertExtraction(conn, runId, {
        origin: "ai",
        noteId: "note-one",
        commentId: "c-one",
        content: "我想要一个记事情的，完成了就打钩",
        status: "unconfirmed",
        problem: "想要记事并标记完成",
      });
      const first = await reconcileCandidates(conn, () => SEEN);
      const second = await reconcileCandidates(conn, () => SEEN);
      assert.equal(first.candidates, 1);
      assert.equal(second.candidates, 0);
      assert.equal(await count(conn, "demands"), 0);
      const kept = await one(conn, "SELECT problem, status, raw_result FROM extractions WHERE id = ?", [row.extractionId]);
      assert.equal(kept.problem, "想要记事并标记完成");
      assert.equal(kept.status, "unconfirmed");

      const candidateId = Number((await one(conn, "SELECT id FROM demand_candidates")).id);
      const promoted = await promoteCandidate(conn, { candidateId, title: "完成状态", problem: "想要记事并标记完成", now: () => SEEN });
      assert.equal(await count(conn, "demands"), 1);
      const demand = await one(conn, "SELECT status, research_status, problem FROM demands WHERE id = ?", [promoted.demandId]);
      assert.equal(demand.status, "open");
      assert.equal(demand.research_status, "pending");
      assert.equal(demand.problem, "想要记事并标记完成");
      assert.equal(await count(conn, "demand_evidence"), 1);
      const opportunityId = await createOpportunity(conn, { demandId: promoted.demandId, title: "记事", now: () => SEEN });
      const opportunity = await one(conn, "SELECT status, demand_id FROM opportunities WHERE id = ?", [opportunityId]);
      assert.equal(opportunity.status, "researching");
      assert.equal(Number(opportunity.demand_id), promoted.demandId);
      const still = await one(conn, "SELECT status, research_status FROM demands WHERE id = ?", [promoted.demandId]);
      assert.equal(still.status, "open");
      assert.equal(still.research_status, "pending");
    } finally {
      await conn.end();
    }
  });

  test("different wording can be merged by hand and a model suggestion cannot merge by itself", async () => {
    const conn = await openDatabase();
    try {
      const runId = await insertRun(conn, "ai_extract");
      const checklist = await insertExtraction(conn, runId, {
        origin: "ai",
        noteId: "note-check",
        commentId: "c-check",
        content: "我想要一个记事情的，完成了就打钩",
        status: "unconfirmed",
        problem: "记事并打钩",
      });
      const orders = await insertExtraction(conn, runId, {
        origin: "ai",
        noteId: "note-order",
        commentId: "c-order",
        content: "我想要一个订单来了，识别信息，导入成excel",
        status: "unconfirmed",
        problem: "订单识别导入表格",
      });
      await reconcileCandidates(conn, () => SEEN);
      assert.equal(await count(conn, "demands"), 1);

      const provider: ModelProvider = {
        id: "fake",
        model: "phase5",
        async completeJson() {
          return JSON.stringify({
            groups: [
              {
                extraction_ids: [checklist.extractionId, orders.extractionId],
                statement: "都想要一个工具",
                similarities: "都提到想要一个工具",
                disagreements: "一个是完成状态，一个是订单导入",
                reason: "都在找软件",
                not_merge_reason: "问题本质不同",
                confidence: "low",
              },
            ],
            separations: [
              {
                extraction_ids: [checklist.extractionId, orders.extractionId],
                statement: null,
                disagreements: "记事和订单导入不是同一个问题",
                not_merge_reason: "问题本质不同",
              },
            ],
          });
        },
      };
      const suggested = await suggestClusters(conn, provider);
      assert.equal(suggested.suggestions.length, 1);
      assert.equal(await count(conn, "demands"), 1);
      assert.equal(await count(conn, "demand_evidence"), 1);
      assert.equal(await count(conn, "merge_suggestions"), 2);

      const separate = await one(conn, "SELECT id FROM merge_suggestions WHERE recommendation = 'separate' ORDER BY id DESC LIMIT 1");
      const keptApart = await decideMergeSuggestion(conn, { suggestionId: Number(separate.id), decision: "accept", now: () => SEEN });
      assert.equal(keptApart.demandId, null);
      assert.equal(await count(conn, "demands"), 1);

      const ids = (await rows(conn, "SELECT id FROM demand_candidates WHERE review_status = 'pending' ORDER BY id")).map((row) => Number(row.id));
      assert.equal(ids.length >= 2, true);
      const merged = await mergeCandidates(conn, {
        candidateIds: ids.slice(0, 2),
        title: "两条不同表达",
        problem: "人工确认后的共同问题",
        now: () => SEEN,
      });
      const evidence = await count(conn, "demand_evidence WHERE demand_id = " + merged.demandId);
      assert.equal(evidence, 2);
      const quotes = await rows(conn, "SELECT e.quote FROM demand_evidence de JOIN extractions e ON e.id = de.extraction_id WHERE de.demand_id = ? ORDER BY e.id", [
        merged.demandId,
      ]);
      assert.equal(quotes.length, 2);
      assert.notEqual(quotes[0]!.quote, quotes[1]!.quote);

      const checklistDemand = await promoteCandidate(conn, {
        candidateId: ids[0]!,
        title: "不应成功",
        problem: "已经合并",
        now: () => SEEN,
      }).catch((err: unknown) => err);
      assert.match(checklistDemand instanceof Error ? checklistDemand.message : "", /已经建成/);
    } finally {
      await conn.end();
    }
  });

  test("a version 2 database keeps historical rows and still has no automatic demands", async () => {
    const conn = await openDatabase();
    try {
      await conn.query("DROP TABLE IF EXISTS merge_suggestion_members");
      await conn.query("DROP TABLE IF EXISTS merge_suggestions");
      await conn.query("DROP TABLE IF EXISTS candidate_extractions");
      await conn.query("DROP TABLE IF EXISTS demand_candidates");
      await conn.query("DROP TABLE IF EXISTS demand_signals");
      await conn.query("DROP TABLE IF EXISTS data_migrations");
      for (const column of ["target_user", "scenario", "problem", "desired_outcome", "current_solution", "solution_gap", "research_status", "last_researched_at"]) {
        await conn.query(`ALTER TABLE demands DROP COLUMN \`${column}\``);
      }
      await conn.query("DELETE FROM schema_migrations");
      await conn.query("INSERT INTO schema_migrations (version, applied_at) VALUES (2, ?)", [SEEN]);
    } finally {
      await conn.end();
    }

    const upgraded = await initDatabase();
    assert.equal(upgraded.version, 3);
    assert.equal(upgraded.applied, true);
    const check = await openDatabase();
    try {
      const sample = await one(check, "SELECT id, problem, status FROM extractions WHERE origin = 'ai' AND status = 'unconfirmed' ORDER BY id LIMIT 1");
      assert.equal(sample.problem, "想要记事并标记完成");
      assert.equal(await count(check, "demands"), 2);
      const backup = await count(check, "extractions_backup_v3");
      assert.equal(backup > 0, true);
      const again = await initDatabase();
      assert.equal(again.applied, false);
      assert.equal(await count(check, "demand_candidates WHERE strength IN ('clear', 'possible')") >= 1, true);
      const weak = await count(check, "demand_candidates WHERE strength = 'weak'");
      assert.equal(weak, 0);
      const unchanged = await one(check, "SELECT problem, status FROM extractions WHERE id = ?", [sample.id]);
      assert.equal(unchanged.problem, sample.problem);
      assert.equal(unchanged.status, sample.status);
    } finally {
      await check.end();
    }
  });
});

function source(input: Partial<SourceExtraction> & { id: number }): SourceExtraction {
  return {
    id: input.id,
    origin: input.origin ?? "ai",
    status: input.status ?? "unconfirmed",
    sourceKind: input.sourceKind ?? "comment",
    notePk: input.notePk ?? 1,
    commentPk: input.commentPk === undefined ? 1 : input.commentPk,
    reply: input.reply ?? false,
    problem: input.problem ?? null,
    persona: input.persona ?? null,
    scene: input.scene ?? null,
    desiredOutcome: input.desiredOutcome ?? null,
    currentSolution: input.currentSolution ?? null,
    solutionGap: input.solutionGap ?? null,
    confidence: input.confidence ?? null,
    paymentSignal: input.paymentSignal ?? null,
    quote: input.quote ?? null,
    signals: input.signals ?? [],
  };
}

async function insertRun(conn: Connection, kind: string): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO analysis_runs (kind, status, item_count, started_at) VALUES (?, 'succeeded', 0, ?)`,
    [kind, SEEN]
  );
  return result.insertId;
}

async function insertExtraction(
  conn: Connection,
  runId: number,
  input: {
    origin: "ai" | "rule";
    noteId: string;
    commentId: string;
    content: string;
    status: string;
    problem: string | null;
    raw?: string | null;
  }
): Promise<{ extractionId: number; commentPk: number }> {
  const [note] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes (platform, note_id, title, body, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, '正文', ?, '{}', ?, ?)`,
    [input.noteId, input.noteId, contentHash([input.noteId]), SEEN, SEEN]
  );
  const [comment] = await conn.query<ResultSetHeader>(
    `INSERT INTO comments (platform, comment_id, note_id, content, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, '{}', ?, ?)`,
    [input.commentId, note.insertId, input.content, contentHash([input.content]), SEEN, SEEN]
  );
  const [extraction] = await conn.query<ResultSetHeader>(
    `INSERT INTO extractions (
       run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
       problem, quote, status, origin, raw_result, created_at
     ) VALUES (?, 'comment', ?, ?, 'commenter', ?, ?, ?, ?, ?, ?, ?)`,
    [runId, note.insertId, comment.insertId, contentHash([input.content]), input.problem, input.content, input.status, input.origin, input.raw ?? null, SEEN]
  );
  return { extractionId: extraction.insertId, commentPk: comment.insertId };
}

async function count(conn: Connection, table: string): Promise<number> {
  const [rows] = await conn.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.n ?? 0);
}

async function one(conn: Connection, sql: string, params: unknown[] = []): Promise<RowDataPacket> {
  const found = await rows(conn, sql, params);
  assert.ok(found[0], sql);
  return found[0]!;
}

async function rows(conn: Connection, sql: string, params: unknown[] = []): Promise<RowDataPacket[]> {
  const [found] = await conn.query<RowDataPacket[]>(sql, params);
  return found;
}
