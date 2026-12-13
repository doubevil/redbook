import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Command } from "commander";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import {
  clusterSystemPrompt,
  effectiveExtraction,
  formatIdenticalProblems,
  groupIdenticalProblems,
  normalizeProblem,
  parseClusterSuggestion,
  suggestClusters,
  tallyRetainedDemands,
} from "../../src/opc/analysis/cluster.js";
import type { ModelProvider } from "../../src/opc/analysis/provider.js";
import { contentHash } from "../../src/opc/collect/hash.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { registerOpcCommands } from "../../src/opc/register.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const SEEN = "2026-12-13T00:00:00.000Z";
const SECRET_TOKEN = "secret-token-value";
const SECRET_RAW = JSON.stringify({ a1: "cookie-a1", web_session: "cookie-session", xsec_token: SECRET_TOKEN });
const NOTE_BODY = "NOTE-BODY-SENTINEL";
const AI_KEYS = ["OPC_AI_BASE_URL", "OPC_AI_MODEL", "OPC_AI_API_KEY", "OPC_AI_PROMPT_VERSION"] as const;

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("problem grouping", () => {
  test("normalization removes whitespace and folds fullwidth characters", () => {
    assert.equal(normalizeProblem("  想　知道价格 "), "想知道价格");
    assert.equal(normalizeProblem("ＡＢＣ１２３"), "ABC123");
    assert.equal(normalizeProblem("甲　醛超标"), normalizeProblem("甲醛超标"));
  });

  test("only identical normalized problems of two or more extractions are listed", () => {
    const groups = groupIdenticalProblems([
      { id: 1, problem: "租房味道大", quote: null },
      { id: 2, problem: "甲醛超标", quote: null },
      { id: 4, problem: "甲　醛超标", quote: null },
      { id: 3, problem: "  ", quote: null },
    ]);
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.problem, "甲醛超标");
    assert.deepEqual(groups[0]!.extractionIds, [2, 4]);
    assert.equal(formatIdenticalProblems([]), "No identical problem sentences.");
  });

  test("a review overlays problem and status, and a later reject wins", () => {
    const base = { id: 1, status: "unconfirmed", problem: null, quote: "多少钱" };
    const edited = effectiveExtraction(base, [{ action: "edit", editedJson: JSON.stringify({ problem: "  想知道价格  ", status: "confirmed" }) }]);
    assert.equal(edited.status, "confirmed");
    assert.equal(edited.problem, "想知道价格");
    assert.equal(edited.quote, "多少钱");
    const rejected = effectiveExtraction(base, [
      { action: "confirm", editedJson: null },
      { action: "reject", editedJson: null },
    ]);
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.problem, null);
  });

  test("model JSON can name evidence and the parser still only returns groups", () => {
    const parsed = parseClusterSuggestion(
      JSON.stringify({
        groups: [{ extraction_ids: ["1", 2], statement: " 检测价格 ", demand_evidence: [{ extraction_id: 1 }] }],
        demands: [{ title: "should-not-insert" }],
        demand_evidence: [{ extraction_id: 1, linked_by: "ai_suggested" }],
      }),
      new Set([1, 2])
    );
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.deepEqual(parsed.value.suggestions, [{ extractionIds: [1, 2], statement: "检测价格" }]);
    assert.equal(parsed.value.rejected, 0);

    const unknown = parseClusterSuggestion(JSON.stringify({ groups: [{ extraction_ids: [1, 9], statement: null }] }), new Set([1, 2]));
    assert.equal(unknown.ok, true);
    if (!unknown.ok) return;
    assert.equal(unknown.value.suggestions.length, 0);
    assert.equal(unknown.value.rejected, 1);
    assert.equal(parseClusterSuggestion("not json", new Set([1])).ok, false);
  });

  test("the cluster prompt asks for suggestions and refuses a market score", () => {
    const prompt = clusterSystemPrompt();
    assert.match(prompt, /不要输出市场容量、收入预测或总分/);
    assert.match(prompt, /这只是建议/);
    assert.match(prompt, /cluster_suggestion/);
  });

  test("demand is registered without a browser client or a delete command", () => {
    const program = new Command();
    program.exitOverride();
    registerOpcCommands(program, {
      getClient: async () => {
        throw new Error("demand must not open a client");
      },
    });
    const opc = program.commands.find((command) => command.name() === "opc");
    const demand = opc?.commands.find((command) => command.name() === "demand");
    assert.ok(demand);
    assert.deepEqual(
      demand.commands.map((command) => command.name()).sort(),
      ["drop", "link", "merge", "show", "suggest"]
    );
    assert.equal(demand.helpInformation().includes("cookie"), false);
    for (const command of demand.commands) {
      assert.equal(command.helpInformation().includes("cookie"), false, command.name());
    }
    const source = readFileSync(join(process.cwd(), "src/opc/analysis/cluster.ts"), "utf8");
    assert.equal(source.includes("fetch("), false);
    assert.equal(source.includes("node:http"), false);
    assert.equal(source.includes("XhsClient"), false);
    assert.equal(source.includes("cookies"), false);
    assert.equal(source.includes("ai_suggested"), false);
    assert.equal(source.includes("DELETE"), false);
    assert.equal(/\bkeywords\b/.test(source), false);
    const inserts = source.match(/INSERT INTO demand_evidence[\s\S]*?'human'/g) ?? [];
    assert.equal(inserts.length, 1);
  });

  test("link and suggest reject incomplete flags before opening a database", async () => {
    const both = await invoke(["opc", "demand", "link", "--title", "价格", "--demand", "1", "--extraction", "1"]);
    assert.equal(both.code, 1);
    assert.match(both.stderr, /exactly one of --demand or --title/);
    const domain = await invoke(["opc", "demand", "link", "--demand", "1", "--domain", "居住", "--extraction", "1"]);
    assert.equal(domain.code, 1);
    assert.match(domain.stderr, /--statement and --domain/);
    const none = await invoke(["opc", "demand", "link", "--title", "价格"]);
    assert.equal(none.code, 1);
    assert.match(none.stderr, /at least one --extraction/);
    const show = await invoke(["opc", "demand", "show", "0"]);
    assert.equal(show.code, 1);
    assert.match(show.stderr, /positive integer/);
    const yes = await invoke(["opc", "demand", "suggest", "--yes"]);
    assert.equal(yes.code, 1);
    assert.match(yes.stderr, /--yes applies to --model/);
    assert.equal(both.stderr.includes("demand must not open a client"), false);
  });
});

describe("demand commands", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  test("identical problems are listed from reviews, and suggest writes nothing", async () => {
    const conn = await openDatabase();
    try {
      const runId = await insertRun(conn);
      const first = await insertCommentExtraction(conn, runId, {
        noteId: "note-a",
        commentId: "c-a",
        content: "这个检测仪多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-a",
        problem: null,
        status: "unconfirmed",
      });
      const second = await insertCommentExtraction(conn, runId, {
        noteId: "note-b",
        commentId: "c-b",
        content: "甲醛检测多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-b",
        problem: "甲　醛超标",
        status: "unconfirmed",
      });
      const praise = await insertCommentExtraction(conn, runId, {
        noteId: "note-c",
        commentId: "c-c",
        content: "哈哈太好看了",
        webUrl: "https://www.xiaohongshu.com/explore/note-c",
        problem: "甲醛超标",
        status: "not_a_demand",
      });
      const rejected = await insertCommentExtraction(conn, runId, {
        noteId: "note-d",
        commentId: "c-d",
        content: "也想知道甲醛",
        webUrl: "https://www.xiaohongshu.com/explore/note-d",
        problem: "甲醛超标",
        status: "unconfirmed",
      });
      await insertReview(conn, first.extractionId, "edit", JSON.stringify({ problem: "甲醛超标" }));
      await insertReview(conn, rejected.extractionId, "reject", null);
      const before = await snapshot(conn);

      const listed = await invoke(["opc", "demand", "suggest"]);
      assert.equal(listed.code, 0);
      assert.match(listed.stdout, /problem: 甲醛超标/);
      assert.match(listed.stdout, new RegExp(`extractions: ${first.extractionId}, ${second.extractionId}`));
      assert.equal(listed.stdout.includes(String(praise.extractionId)), false);
      assert.equal(listed.stdout.includes(String(rejected.extractionId)), false);
      assert.equal(listed.stderr.includes("demand must not open a client"), false);
      assert.deepEqual(await snapshot(conn), before);
    } finally {
      await conn.end();
    }
  });

  test("a model suggestion records a cluster run and does not insert demand evidence", async () => {
    const conn = await openDatabase();
    try {
      const idle: ModelProvider = {
        id: "fake",
        model: "phase5",
        async completeJson() {
          throw new Error("provider should not be called");
        },
      };
      const skipped = await suggestClusters(conn, idle);
      assert.equal(skipped.sent, false);
      assert.equal(skipped.runId, null);

      const runId = await insertRun(conn);
      const first = await insertCommentExtraction(conn, runId, {
        noteId: "note-a",
        commentId: "c-a",
        content: "这个检测仪多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-a",
        problem: "想知道价格",
        status: "unconfirmed",
      });
      const second = await insertCommentExtraction(conn, runId, {
        noteId: "note-b",
        commentId: "c-b",
        content: "甲醛检测多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-b",
        problem: "想知道价格",
        status: "confirmed",
      });
      const calls: string[] = [];
      const provider: ModelProvider = {
        id: "fake",
        model: "phase5",
        async completeJson(input) {
          calls.push(input.user);
          return JSON.stringify({
            groups: [{ extraction_ids: [first.extractionId, second.extractionId], statement: "检测价格" }],
            demand_evidence: [{ extraction_id: first.extractionId, linked_by: "ai_suggested" }],
            demands: [{ title: "should-not-insert" }],
          });
        },
      };
      const result = await suggestClusters(conn, provider, { promptVersion: "cluster-1" });
      assert.equal(result.sent, true);
      assert.equal(result.status, "succeeded");
      assert.equal(result.suggestions.length, 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.includes(NOTE_BODY), false);
      assert.equal(calls[0]!.includes(SECRET_TOKEN), false);
      assert.equal(calls[0]!.includes("cookie-a1"), false);
      assert.equal(calls[0]!.includes("web_session"), false);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"), 0);
      const run = await one(conn, `SELECT kind, status, item_count, prompt_version FROM analysis_runs WHERE id = ?`, [result.runId]);
      assert.equal(run.kind, "cluster_suggest");
      assert.equal(run.status, "succeeded");
      assert.equal(Number(run.item_count), 1);
      assert.equal(run.prompt_version, "cluster-1");

      const failing: ModelProvider = {
        id: "fake",
        model: "phase5",
        async completeJson() {
          throw new Error("Model request failed: HTTP 500.");
        },
      };
      const failed = await suggestClusters(conn, failing);
      assert.equal(failed.status, "partial");
      assert.equal(failed.suggestions.length, 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"), 0);
    } finally {
      await conn.end();
    }
  });

  test("opc demand suggest --model --yes prints pairs and leaves evidence empty", async () => {
    const conn = await openDatabase();
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      const runId = await insertRun(conn);
      const first = await insertCommentExtraction(conn, runId, {
        noteId: "note-a",
        commentId: "c-a",
        content: "这个检测仪多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-a",
        problem: "想知道价格",
        status: "unconfirmed",
      });
      const second = await insertCommentExtraction(conn, runId, {
        noteId: "note-b",
        commentId: "c-b",
        content: "甲醛检测多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-b",
        problem: "想知道价格",
        status: "unconfirmed",
      });
      server = await startServer(
        JSON.stringify({
          groups: [{ extraction_ids: [first.extractionId, second.extractionId], statement: "检测价格" }],
          demand_evidence: [{ extraction_id: first.extractionId, linked_by: "ai_suggested" }],
        })
      );
      const missing = await withAiEnv({}, () => invoke(["opc", "demand", "suggest", "--model", "--yes"]));
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /OPC_AI_BASE_URL is not set/);
      assert.equal(server.requests.length, 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"), 0);

      const planned = await withAiEnv({ OPC_AI_BASE_URL: server.origin, OPC_AI_MODEL: "phase5" }, () =>
        invoke(["opc", "demand", "suggest", "--model"])
      );
      assert.equal(planned.code, 0);
      assert.match(planned.stdout, /只请求配对建议/);
      assert.match(planned.stdout, /没有 --yes，尚未发送/);
      assert.equal(server.requests.length, 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM analysis_runs WHERE kind = 'cluster_suggest'"), 0);

      const sent = await withAiEnv({ OPC_AI_BASE_URL: server.origin, OPC_AI_MODEL: "phase5" }, () =>
        invoke(["opc", "demand", "suggest", "--model", "--yes"])
      );
      assert.equal(sent.code, 0, sent.stderr);
      assert.match(sent.stdout, /linked=0/);
      assert.match(sent.stdout, new RegExp(`extractions: ${first.extractionId}, ${second.extractionId}`));
      assert.equal(server.requests.length, 1);
      const body = server.requests[0]!.body;
      assert.equal(body.includes(NOTE_BODY), false);
      assert.equal(body.includes(SECRET_TOKEN), false);
      assert.equal(body.includes("cookie-a1"), false);
      assert.equal(body.includes("web_session"), false);
      assert.equal(body.includes("xsec_token"), false);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM analysis_runs WHERE kind = 'cluster_suggest'"), 1);
    } finally {
      await server?.close();
      await conn.end();
    }
  });

  test("linking comments on two notes prints both quotes and both web urls", async () => {
    const conn = await openDatabase();
    try {
      const runId = await insertRun(conn);
      const first = await insertCommentExtraction(conn, runId, {
        noteId: "note-a",
        commentId: "c-price-a",
        content: "这个检测仪多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-a",
        problem: "租房味道大",
        status: "unconfirmed",
      });
      const second = await insertCommentExtraction(conn, runId, {
        noteId: "note-b",
        commentId: "c-price-b",
        content: "甲醛检测多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-b",
        problem: "甲醛超标",
        status: "confirmed",
      });
      await conn.query(
        `INSERT INTO keywords (\`text\`, created_at) VALUES ('租房 甲醛', ?)`,
        [SEEN]
      );

      const missing = await invoke(["opc", "demand", "link", "--title", "检测仪价格", "--extraction", "999999"]);
      assert.equal(missing.code, 1);
      assert.match(missing.stderr, /Extraction 999999 was not found/);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);

      const linked = await invoke([
        "opc",
        "demand",
        "link",
        "--title",
        "检测仪价格",
        "--statement",
        "想知道甲醛检测仪多少钱",
        "--extraction",
        String(second.extractionId),
        "--extraction",
        String(first.extractionId),
      ]);
      assert.equal(linked.code, 0, linked.stderr);
      assert.match(linked.stdout, /linked=2/);
      const demandId = Number(/^demand (\d+) /.exec(linked.stdout)?.[1]);
      const shown = await invoke(["opc", "demand", "show", String(demandId)]);
      assert.equal(shown.code, 0, shown.stderr);
      assert.match(shown.stdout, /^title: 检测仪价格$/m);
      assert.match(shown.stdout, /^statement: 想知道甲醛检测仪多少钱$/m);
      assert.match(shown.stdout, /^domain: $/m);
      assert.match(shown.stdout, /quote: 这个检测仪多少钱/);
      assert.match(shown.stdout, /quote: 甲醛检测多少钱/);
      assert.match(shown.stdout, /web_url: https:\/\/www\.xiaohongshu\.com\/explore\/note-a/);
      assert.match(shown.stdout, /web_url: https:\/\/www\.xiaohongshu\.com\/explore\/note-b/);
      assert.match(shown.stdout, /note_id: note-a/);
      assert.match(shown.stdout, /note_id: note-b/);
      assert.match(shown.stdout, /comment_id: c-price-a/);
      assert.match(shown.stdout, /comment_id: c-price-b/);
      assert.match(shown.stdout, /linked_by: human/);
      const stored = await one(conn, `SELECT domain, status FROM demands WHERE id = ?`, [demandId]);
      assert.equal(stored.domain, null);
      assert.equal(stored.status, "open");

      const again = await invoke([
        "opc",
        "demand",
        "link",
        "--demand",
        String(demandId),
        "--extraction",
        String(first.extractionId),
      ]);
      assert.equal(again.code, 1);
      assert.match(again.stderr, /already linked/);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"), 2);
    } finally {
      await conn.end();
    }
  });

  test("merging keeps one demand id, and a dropped row stays in the table", async () => {
    const conn = await openDatabase();
    try {
      const runId = await insertRun(conn);
      const first = await insertCommentExtraction(conn, runId, {
        noteId: "note-a",
        commentId: "c-price-a",
        content: "这个检测仪多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-a",
        problem: "租房味道大",
        status: "unconfirmed",
      });
      const second = await insertCommentExtraction(conn, runId, {
        noteId: "note-b",
        commentId: "c-price-b",
        content: "甲醛检测多少钱",
        webUrl: "https://www.xiaohongshu.com/explore/note-b",
        problem: "甲醛超标",
        status: "unconfirmed",
      });
      const third = await insertCommentExtraction(conn, runId, {
        noteId: "note-c",
        commentId: "c-price-c",
        content: "有没有别的仪器",
        webUrl: "https://www.xiaohongshu.com/explore/note-c",
        problem: "换一台",
        status: "unconfirmed",
      });
      const kept = await link(conn, "味道", first.extractionId);
      const merged = await link(conn, "甲醛", second.extractionId);
      const evidenceBefore = await rows(
        conn,
        `SELECT demand_id, extraction_id, linked_by FROM demand_evidence ORDER BY id`
      );

      const mergedOut = await invoke(["opc", "demand", "merge", String(merged), "--into", String(kept)]);
      assert.equal(mergedOut.code, 0, mergedOut.stderr);
      assert.match(mergedOut.stdout, new RegExp(`demand ${merged} merged into ${kept}`));
      assert.match(mergedOut.stdout, new RegExp(`retained ${kept} evidence=2`));
      assert.equal(mergedOut.stdout.includes(`retained ${merged}`), false);
      assert.deepEqual(
        await rows(conn, `SELECT demand_id, extraction_id, linked_by FROM demand_evidence ORDER BY id`),
        evidenceBefore
      );
      const tally = await tallyRetainedDemands(conn);
      assert.deepEqual(tally, [{ demandId: kept, evidenceCount: 2 }]);
      const shown = await invoke(["opc", "demand", "show", String(kept)]);
      assert.match(shown.stdout, /quote: 这个检测仪多少钱/);
      assert.match(shown.stdout, /quote: 甲醛检测多少钱/);
      assert.match(shown.stdout, /web_url: https:\/\/www\.xiaohongshu\.com\/explore\/note-a/);
      assert.match(shown.stdout, /web_url: https:\/\/www\.xiaohongshu\.com\/explore\/note-b/);
      const source = await one(conn, `SELECT status, merged_into_id FROM demands WHERE id = ?`, [merged]);
      assert.equal(source.status, "merged");
      assert.equal(Number(source.merged_into_id), kept);

      await conn.query(
        `INSERT INTO demand_evidence (demand_id, extraction_id, linked_by, created_at) VALUES (?, ?, 'ai_suggested', ?)`,
        [kept, third.extractionId, SEEN]
      );
      const afterSuggestion = await tallyRetainedDemands(conn);
      assert.deepEqual(afterSuggestion, [{ demandId: kept, evidenceCount: 2 }]);

      const self = await invoke(["opc", "demand", "merge", String(kept), "--into", String(kept)]);
      assert.equal(self.code, 1);
      assert.match(self.stderr, /cannot be merged into itself/);

      const dropped = await invoke(["opc", "demand", "drop", String(kept)]);
      assert.equal(dropped.code, 0, dropped.stderr);
      assert.match(dropped.stdout, new RegExp(`demand ${kept} dropped`));
      const row = await one(conn, `SELECT status FROM demands WHERE id = ?`, [kept]);
      assert.equal(row.status, "dropped");
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 2);
      assert.deepEqual(await tallyRetainedDemands(conn), []);
      const again = await invoke(["opc", "demand", "drop", String(kept)]);
      assert.equal(again.code, 1);
      assert.match(again.stderr, /already dropped/);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands WHERE id = ?", [kept]), 1);
    } finally {
      await conn.end();
    }
  });
});

async function link(conn: Connection, title: string, extractionId: number): Promise<number> {
  const result = await invoke(["opc", "demand", "link", "--title", title, "--extraction", String(extractionId)]);
  assert.equal(result.code, 0, result.stderr);
  return Number(/^demand (\d+) /.exec(result.stdout)?.[1]);
}

async function insertRun(conn: Connection): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO analysis_runs (kind, status, item_count, started_at) VALUES ('rule_signal', 'succeeded', 0, ?)`,
    [SEEN]
  );
  return result.insertId;
}

async function insertCommentExtraction(
  conn: Connection,
  runId: number,
  input: {
    noteId: string;
    commentId: string;
    content: string;
    webUrl: string;
    problem: string | null;
    status: string;
  }
): Promise<{ extractionId: number }> {
  const [note] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, title, body, web_url, xsec_token, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [input.noteId, input.noteId, NOTE_BODY, input.webUrl, SECRET_TOKEN, contentHash([input.noteId, NOTE_BODY]), SECRET_RAW, SEEN, SEEN]
  );
  const [comment] = await conn.query<ResultSetHeader>(
    `INSERT INTO comments
       (platform, comment_id, note_id, content, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?)`,
    [input.commentId, note.insertId, input.content, contentHash([input.content]), SECRET_RAW, SEEN, SEEN]
  );
  const [extraction] = await conn.query<ResultSetHeader>(
    `INSERT INTO extractions (
       run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
       problem, quote, status, origin, created_at
     ) VALUES (?, 'comment', ?, ?, 'commenter', ?, ?, ?, ?, 'ai', ?)`,
    [runId, note.insertId, comment.insertId, contentHash([input.content]), input.problem, input.content, input.status, SEEN]
  );
  return { extractionId: extraction.insertId };
}

async function insertReview(conn: Connection, extractionId: number, action: string, editedJson: string | null): Promise<void> {
  await conn.query(
    `INSERT INTO extraction_reviews (extraction_id, action, edited_json, note, created_at) VALUES (?, ?, ?, NULL, ?)`,
    [extractionId, action, editedJson, SEEN]
  );
}

async function snapshot(conn: Connection): Promise<unknown> {
  return {
    runs: await count(conn, "SELECT COUNT(*) AS n FROM analysis_runs"),
    demands: await count(conn, "SELECT COUNT(*) AS n FROM demands"),
    evidence: await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"),
  };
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

async function withAiEnv<T>(values: Partial<Record<(typeof AI_KEYS)[number], string>>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map(AI_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of AI_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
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
        throw new Error("demand must not open a client");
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

interface Captured {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startServer(content: string): Promise<{ origin: string; requests: Captured[]; close: () => Promise<void> }> {
  const requests: Captured[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    requests.push({
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    });
    const raw = JSON.stringify({ choices: [{ message: { content } }] });
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      connection: "close",
      "content-length": Buffer.byteLength(raw),
    });
    res.end(raw);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
