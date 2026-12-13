import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Command } from "commander";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import {
  DEFAULT_ANALYZE_LIMIT,
  EXTRACTION_SCHEMA_NAME,
  formatPlan,
  normalizeReviewEdit,
  parseModelExtraction,
  planAiExtract,
  runAiExtract,
  systemPrompt,
  userPrompt,
} from "../../src/opc/analysis/extract.js";
import { RULE_PROMPT_VERSION } from "../../src/opc/analysis/lexicon.js";
import type { ModelProvider } from "../../src/opc/analysis/provider.js";
import { contentHash } from "../../src/opc/collect/hash.js";
import { runRuleSignals } from "../../src/opc/db/analysis-repo.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { registerOpcCommands } from "../../src/opc/register.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const SEEN = "2026-12-13T00:00:00.000Z";
const SECRET_TOKEN = "secret-token-value";
const SECRET_RAW = JSON.stringify({ a1: "cookie-a1", web_session: "cookie-session", xsec_token: SECRET_TOKEN });
const AI_KEYS = ["OPC_AI_BASE_URL", "OPC_AI_MODEL", "OPC_AI_API_KEY", "OPC_AI_PROMPT_VERSION"] as const;
const LEAKS = [
  "a1",
  "web_session",
  "xsec_token",
  "cookie-a1",
  "cookie-session",
  SECRET_TOKEN,
  "note-SHOULD-NOT-LEAK",
  "作者正文不应出现在评论请求里",
  "哈哈太好看了",
];

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("model output", () => {
  test("the system prompt forbids a market score and requires a verbatim quote", () => {
    const prompt = systemPrompt();
    assert.match(prompt, /不要输出市场容量、收入预测或总分/);
    assert.match(prompt, /quote 必须从输入正文逐字复制/);
    assert.match(prompt, /author_voice/);
    assert.match(prompt, /commenter/);
    assert.match(prompt, new RegExp(EXTRACTION_SCHEMA_NAME));
  });

  test("empty strings become null and a verbatim quote is accepted", () => {
    const parsed = parseModelExtraction(modelJson("这个检测仪多少钱"), commentSource());
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.equal(parsed.value.persona, null);
    assert.equal(parsed.value.problem, null);
    assert.equal(parsed.value.frequencyHint, null);
    assert.equal(parsed.value.seekingSolution, "no");
    assert.equal(parsed.value.paymentSignal, "seeking_paid");
    assert.equal(parsed.value.quote, "这个检测仪多少钱");
    assert.equal(parsed.value.status, "unconfirmed");
    assert.equal(parsed.value.speakerRole, "commenter");
  });

  test("a quote outside the source, a confirmed status, and the wrong speaker are refused", () => {
    assert.equal(parseModelExtraction(modelJson("这句话没有出现"), commentSource()).ok, false);
    assert.equal(parseModelExtraction(modelJson("这个检测仪多少钱", { status: "confirmed" }), commentSource()).ok, false);
    assert.equal(parseModelExtraction(modelJson("这个检测仪多少钱", { speaker_role: "author_voice" }), commentSource()).ok, false);
    assert.equal(parseModelExtraction("not json", commentSource()).ok, false);
  });

  test("a json fence is accepted", () => {
    const parsed = parseModelExtraction(`\`\`\`json\n${modelJson("这个检测仪多少钱")}\n\`\`\``, commentSource());
    assert.equal(parsed.ok, true);
  });

  test("a review edit keeps known fields and refuses an invented quote", () => {
    const source = commentSource();
    const ok = normalizeReviewEdit({ problem: "  想知道价格  ", status: "confirmed" }, source);
    assert.equal(ok.ok, true);
    if (ok.ok) assert.deepEqual(JSON.parse(ok.value.json), { problem: "想知道价格", status: "confirmed" });
    assert.equal(normalizeReviewEdit({ market_size: 3 }, source).ok, false);
    assert.equal(normalizeReviewEdit({ quote: "不在原文" }, source).ok, false);
    assert.equal(normalizeReviewEdit({ speaker_role: "author_voice" }, source).ok, false);
    assert.equal(normalizeReviewEdit({}, source).ok, false);
  });

  test("the plan names the URL and does not invent a price for a local endpoint", () => {
    const local = formatPlan({ baseUrl: "http://127.0.0.1:11434/v1", local: true, items: 2, charCount: 40, skipped: 0 });
    assert.match(local, /将向 http:\/\/127\.0\.0\.1:11434\/v1 发送 2 段文本（40 字）/);
    assert.match(local, /本次使用本机接口，不估算费用/);
    assert.match(local, /没有 --yes，尚未发送/);
    const remote = formatPlan({ baseUrl: "https://api.example.com/v1", local: false, items: 2, charCount: 40, skipped: 1 });
    assert.match(remote, /将向 https:\/\/api\.example\.com\/v1 发送 2 段文本/);
    assert.equal(remote.includes("不估算费用"), false);
    assert.match(remote, /已跳过 1 条/);
  });

  test("analyze and review are registered without a browser client", () => {
    const program = new Command();
    program.exitOverride();
    registerOpcCommands(program, {
      getClient: async () => {
        throw new Error("analyze must not open a client");
      },
    });
    const opc = program.commands.find((command) => command.name() === "opc");
    const analyze = opc?.commands.find((command) => command.name() === "analyze");
    const review = opc?.commands.find((command) => command.name() === "review");
    assert.ok(analyze);
    assert.ok(review);
    assert.match(analyze.helpInformation(), /Default 20/);
    assert.match(analyze.helpInformation(), /--yes/);
    assert.equal(analyze.helpInformation().includes("cookie"), false);
    assert.equal(review.helpInformation().includes("cookie"), false);
    assert.equal(DEFAULT_ANALYZE_LIMIT, 20);
  });

  test("extract does not fetch, and collect does not call a model", () => {
    const extract = readFileSync(join(process.cwd(), "src/opc/analysis/extract.ts"), "utf8");
    const provider = readFileSync(join(process.cwd(), "src/opc/analysis/provider.ts"), "utf8");
    const collector = readFileSync(join(process.cwd(), "src/opc/collect/collector.ts"), "utf8");
    const rules = readFileSync(join(process.cwd(), "src/opc/analysis/rules.ts"), "utf8");
    assert.equal(extract.includes("fetch("), false);
    assert.equal(extract.includes("node:http"), false);
    assert.equal(extract.includes("XhsClient"), false);
    assert.equal(provider.includes("XhsClient"), false);
    assert.equal(provider.includes("cookies"), false);
    assert.equal(collector.includes("OPC_AI"), false);
    assert.equal(collector.includes("completeJson"), false);
    assert.equal(rules.includes("provider"), false);
    assert.equal(rules.includes("fetch("), false);
  });
});

describe("ai extract", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  test("missing OPC_AI_BASE_URL exits non-zero and leaves the database unchanged", async () => {
    const conn = await openDatabase();
    try {
      await seedPriceComment(conn);
      await runRuleSignals(conn);
      const before = await snapshot(conn);
      const result = await withAiEnv({ OPC_AI_API_KEY: "sk-phase4-secret" }, () => invoke(["opc", "analyze"]));
      assert.equal(result.code, 1);
      assert.match(result.stderr, /OPC_AI_BASE_URL is not set/);
      assert.equal(result.stderr.includes("sk-phase4-secret"), false);
      assert.equal(result.stderr.includes("must not open a client"), false);
      assert.deepEqual(await snapshot(conn), before);
    } finally {
      await conn.end();
    }
  });

  test("missing OPC_AI_MODEL exits non-zero and leaves the database unchanged", async () => {
    const conn = await openDatabase();
    try {
      await seedPriceComment(conn);
      await runRuleSignals(conn);
      const before = await snapshot(conn);
      const result = await withAiEnv({ OPC_AI_BASE_URL: "http://127.0.0.1:9/v1" }, () => invoke(["opc", "analyze", "--yes"]));
      assert.equal(result.code, 1);
      assert.match(result.stderr, /OPC_AI_MODEL is not set/);
      assert.deepEqual(await snapshot(conn), before);
    } finally {
      await conn.end();
    }
  });

  test("without --yes the plan is printed and no request is sent", async () => {
    const conn = await openDatabase();
    const server = await startServer(modelJson("这句话没有出现"));
    try {
      await seedPriceComment(conn);
      await runRuleSignals(conn);
      const before = await snapshot(conn);
      const result = await withAiEnv({ OPC_AI_BASE_URL: server.origin, OPC_AI_MODEL: "phase4-model" }, () =>
        invoke(["opc", "analyze"])
      );
      assert.equal(result.code, 0);
      assert.match(result.stdout, new RegExp(`将向 ${escapeRegExp(server.origin)} 发送 1 段文本`));
      assert.match(result.stdout, /本次使用本机接口，不估算费用/);
      assert.match(result.stdout, /没有 --yes，尚未发送/);
      assert.equal(server.requests.length, 0);
      assert.deepEqual(await snapshot(conn), before);
    } finally {
      await server.close();
      await conn.end();
    }
  });

  test("the default limit is 20 texts", async () => {
    const conn = await openDatabase();
    const server = await startServer("{}");
    try {
      const notePk = await insertNote(conn, "note-limit", null, "正文");
      for (let i = 1; i <= 21; i += 1) await insertComment(conn, notePk, `c-${i}`, `仪器${i}多少钱`);
      await runRuleSignals(conn);
      const result = await withAiEnv({ OPC_AI_BASE_URL: server.origin, OPC_AI_MODEL: "phase4-model" }, () =>
        invoke(["opc", "analyze"])
      );
      assert.equal(result.code, 0);
      assert.match(result.stdout, /发送 20 段文本/);
      assert.equal(server.requests.length, 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM analysis_runs WHERE kind = 'ai_extract'"), 0);
    } finally {
      await server.close();
      await conn.end();
    }
  });

  test("a quote that is not in the source is not stored and the run is partial", async () => {
    const conn = await openDatabase();
    const server = await startServer(modelJson("这句话没有出现"));
    try {
      await seedPriceComment(conn);
      await runRuleSignals(conn);
      const result = await withAiEnv(
        { OPC_AI_BASE_URL: server.origin, OPC_AI_MODEL: "phase4-model", OPC_AI_API_KEY: "sk-phase4-secret" },
        () => invoke(["opc", "analyze", "--yes"])
      );
      assert.equal(result.code, 0);
      assert.match(result.stdout, /partial/);
      assert.match(result.stdout, /inserted=0/);
      assert.match(result.stdout, /rejected=1/);
      assert.equal(server.requests.length, 1);
      const request = server.requests[0]!;
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      assert.equal(request.headers.authorization, "Bearer sk-phase4-secret");
      assert.match(request.body, /这个检测仪多少钱/);
      assert.match(request.body, /笔记标题/);
      for (const secret of LEAKS) assert.equal(request.body.includes(secret), false, secret);
      assert.equal(request.body.includes("sk-phase4-secret"), false);

      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE origin = 'ai'"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM opportunity_scores"), 0);
      const run = await one(
        conn,
        `SELECT kind, provider, model, status, error_message, input_note FROM analysis_runs WHERE kind = 'ai_extract'`
      );
      assert.equal(run.kind, "ai_extract");
      assert.equal(run.provider, "openai-compatible");
      assert.equal(run.model, "phase4-model");
      assert.equal(run.status, "partial");
      assert.match(String(run.error_message), /quote is not a contiguous substring/);
      assert.equal(String(run.input_note).includes("sk-phase4-secret"), false);
      assert.equal(String(run.error_message).includes("sk-phase4-secret"), false);
      const note = await one(conn, `SELECT body, xsec_token FROM notes WHERE note_id = 'note-SHOULD-NOT-LEAK'`);
      assert.equal(note.body, "作者正文不应出现在评论请求里");
      assert.equal(note.xsec_token, SECRET_TOKEN);
    } finally {
      await server.close();
      await conn.end();
    }
  });

  test("unconfirmed comments are sent, praise and unnamed notes are not", async () => {
    const conn = await openDatabase();
    try {
      await seedPriceComment(conn);
      const beforeRules = await planAiExtract(conn, { noteIds: [], limit: 20, model: "m", promptVersion: "extract-1" });
      assert.equal(beforeRules.items.length, 0);

      await runRuleSignals(conn);
      const plan = await planAiExtract(conn, { noteIds: [], limit: 20, model: "m", promptVersion: "extract-1" });
      assert.equal(plan.items.length, 1);
      assert.equal(plan.items[0]!.text, "这个检测仪多少钱");
      assert.equal(plan.items[0]!.speakerRole, "commenter");
      const prompt = userPrompt(plan.items[0]!);
      assert.match(prompt, /speaker_role: commenter/);
      assert.match(prompt, /note_title: 笔记标题/);
      for (const secret of LEAKS) assert.equal(prompt.includes(secret), false, secret);

      const named = await planAiExtract(conn, {
        noteIds: ["note-SHOULD-NOT-LEAK"],
        limit: 20,
        model: "m",
        promptVersion: "extract-1",
      });
      assert.equal(named.items[0]!.speakerRole, "author_voice");
      assert.match(named.items[0]!.text, /作者正文不应出现在评论请求里/);
      assert.equal(named.items[1]!.text, "这个检测仪多少钱");
      const authorPrompt = userPrompt(named.items[0]!);
      for (const secret of ["a1", "web_session", "xsec_token", "cookie-a1", "cookie-session", SECRET_TOKEN, "哈哈太好看了"]) {
        assert.equal(authorPrompt.includes(secret), false, secret);
      }
    } finally {
      await conn.end();
    }
  });

  test("a valid extraction stores the model text and does not write demands", async () => {
    const conn = await openDatabase();
    try {
      await seedPriceComment(conn);
      await runRuleSignals(conn);
      const raw = modelJson("这个检测仪多少钱");
      const provider = fakeProvider("phase4-model", () => raw);
      const result = await runAiExtract(conn, provider, { noteIds: [], limit: 20, promptVersion: "extract-1" });
      assert.equal(result.status, "succeeded");
      assert.equal(result.inserted, 1);
      assert.equal(result.rejected, 0);
      assert.equal(provider.calls.length, 1);
      assert.equal(provider.calls[0]!.schemaName, EXTRACTION_SCHEMA_NAME);
      for (const secret of LEAKS) {
        assert.equal(provider.calls[0]!.user.includes(secret), false, secret);
        assert.equal(provider.calls[0]!.system.includes(secret), false, secret);
      }

      const row = await one(
        conn,
        `SELECT speaker_role, quote, status, origin, problem, persona, seeking_solution, payment_signal,
                confidence, frequency_hint, raw_result
         FROM extractions WHERE origin = 'ai'`
      );
      assert.equal(row.speaker_role, "commenter");
      assert.equal(row.quote, "这个检测仪多少钱");
      assert.equal(row.status, "unconfirmed");
      assert.equal(row.origin, "ai");
      assert.equal(row.problem, null);
      assert.equal(row.persona, null);
      assert.equal(row.seeking_solution, "no");
      assert.equal(row.payment_signal, "seeking_paid");
      assert.equal(row.confidence, "medium");
      assert.equal(row.frequency_hint, null);
      assert.equal(row.raw_result, raw);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM opportunity_scores"), 0);

      const run = await one(
        conn,
        `SELECT kind, provider, model, prompt_version, status, input_note FROM analysis_runs WHERE id = ?`,
        [result.runId]
      );
      assert.equal(run.kind, "ai_extract");
      assert.equal(run.provider, "fake");
      assert.equal(run.model, "phase4-model");
      assert.equal(run.prompt_version, "extract-1");
      assert.equal(run.status, "succeeded");
      assert.equal(String(run.input_note).includes(SECRET_TOKEN), false);
    } finally {
      await conn.end();
    }
  });

  test("confirmed model output is not stored", async () => {
    const conn = await openDatabase();
    try {
      await seedPriceComment(conn);
      await runRuleSignals(conn);
      const result = await runAiExtract(conn, fakeProvider("m", () => modelJson("这个检测仪多少钱", { status: "confirmed" })), {
        noteIds: [],
        limit: 20,
        promptVersion: "extract-1",
      });
      assert.equal(result.status, "partial");
      assert.equal(result.inserted, 0);
      assert.equal(result.rejected, 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE origin = 'ai'"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE status = 'confirmed'"), 0);
    } finally {
      await conn.end();
    }
  });

  test("the same text is analyzed again only when the model or prompt version changes", async () => {
    const conn = await openDatabase();
    try {
      await seedPriceComment(conn);
      await runRuleSignals(conn);
      const raw = modelJson("这个检测仪多少钱");
      const firstProvider = fakeProvider("m1", () => raw);
      const first = await runAiExtract(conn, firstProvider, {
        noteIds: [],
        limit: 20,
        promptVersion: RULE_PROMPT_VERSION,
      });
      assert.equal(first.status, "succeeded");
      assert.equal(first.inserted, 1);
      assert.equal(firstProvider.calls.length, 1);

      const second = await runAiExtract(conn, firstProvider, {
        noteIds: [],
        limit: 20,
        promptVersion: RULE_PROMPT_VERSION,
      });
      assert.equal(second.inserted, 0);
      assert.equal(second.skipped, 1);
      assert.equal(second.status, "succeeded");
      assert.equal(firstProvider.calls.length, 1);

      const third = await runAiExtract(conn, firstProvider, { noteIds: [], limit: 20, promptVersion: "extract-2" });
      assert.equal(third.inserted, 1);
      assert.equal(firstProvider.calls.length, 2);

      const other = fakeProvider("m2", () => raw);
      const fourth = await runAiExtract(conn, other, { noteIds: [], limit: 20, promptVersion: "extract-2" });
      assert.equal(fourth.inserted, 1);
      assert.equal(other.calls.length, 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE origin = 'ai'"), 3);
      const stored = await rows(conn, `SELECT raw_result FROM extractions WHERE origin = 'ai' ORDER BY id`);
      assert.equal(stored.length, 3);
      assert.equal(stored[0]!.raw_result, raw);
      assert.equal(stored[2]!.raw_result, raw);
    } finally {
      await conn.end();
    }
  });

  test("limit stops the model calls, and a later run continues", async () => {
    const conn = await openDatabase();
    try {
      const notePk = await insertNote(conn, "note-batch", null, "正文");
      await insertComment(conn, notePk, "c1", "仪器一多少钱");
      await insertComment(conn, notePk, "c2", "仪器二多少钱");
      await insertComment(conn, notePk, "c3", "仪器三多少钱");
      await runRuleSignals(conn);
      const provider = fakeProvider("m", replyFromPrompt);
      const first = await runAiExtract(conn, provider, { noteIds: [], limit: 2, promptVersion: "extract-1" });
      assert.equal(first.inserted, 2);
      assert.equal(provider.calls.length, 2);
      const second = await runAiExtract(conn, provider, { noteIds: [], limit: 20, promptVersion: "extract-1" });
      assert.equal(second.inserted, 1);
      assert.equal(provider.calls.length, 3);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE origin = 'ai'"), 3);
    } finally {
      await conn.end();
    }
  });

  test("two named notes with the same text call the model once", async () => {
    const conn = await openDatabase();
    try {
      const body = "同样的正文足够长";
      await insertNote(conn, "note-a", "同样的标题", body);
      await insertNote(conn, "note-b", "同样的标题", body);
      const provider = fakeProvider("m", () =>
        JSON.stringify({ speaker_role: "author_voice", quote: body, status: "unconfirmed" })
      );
      const result = await runAiExtract(conn, provider, {
        noteIds: ["note-a", "note-b"],
        limit: 20,
        promptVersion: "extract-1",
      });
      assert.equal(result.inserted, 1);
      assert.equal(result.skipped, 1);
      assert.equal(provider.calls.length, 1);
      for (const secret of ["a1", "web_session", "xsec_token", SECRET_TOKEN]) {
        assert.equal(provider.calls[0]!.user.includes(secret), false, secret);
      }
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE origin = 'ai'"), 1);
    } finally {
      await conn.end();
    }
  });

  test("an unknown note id does not start a run or call the model", async () => {
    const conn = await openDatabase();
    try {
      const provider = fakeProvider("m", () => modelJson("这个检测仪多少钱"));
      await assert.rejects(
        () => runAiExtract(conn, provider, { noteIds: ["missing-note"], limit: 20, promptVersion: "extract-1" }),
        /Unknown note id: missing-note/
      );
      assert.equal(provider.calls.length, 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM analysis_runs"), 0);
    } finally {
      await conn.end();
    }
  });

  test("opc review appends a review and the original raw result stays", async () => {
    const conn = await openDatabase();
    try {
      await seedPriceComment(conn);
      await runRuleSignals(conn);
      const raw = modelJson("这个检测仪多少钱");
      await runAiExtract(conn, fakeProvider("m", () => raw), { noteIds: [], limit: 20, promptVersion: "extract-1" });
      const row = await one(conn, `SELECT id, raw_result, quote, problem, status FROM extractions WHERE origin = 'ai'`);
      const id = String(row.id);

      const unknown = await invoke(["opc", "review", id, "--edit", JSON.stringify({ market_size: 3 })]);
      assert.equal(unknown.code, 1);
      assert.match(unknown.stderr, /not an allowed field/);
      const invented = await invoke(["opc", "review", id, "--edit", JSON.stringify({ quote: "不在原文" })]);
      assert.equal(invented.code, 1);
      assert.match(invented.stderr, /contiguous substring/);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extraction_reviews"), 0);

      const edited = await invoke([
        "opc",
        "review",
        id,
        "--edit",
        JSON.stringify({ problem: "想知道检测仪价格", status: "confirmed" }),
        "--note",
        "人工改正",
      ]);
      assert.equal(edited.code, 0);
      assert.match(edited.stdout, /edit/);
      const confirmed = await invoke(["opc", "review", id, "--confirm"]);
      assert.equal(confirmed.code, 0);

      const still = await one(conn, `SELECT raw_result, quote, problem, status FROM extractions WHERE id = ?`, [row.id]);
      assert.equal(still.raw_result, raw);
      assert.equal(still.quote, "这个检测仪多少钱");
      assert.equal(still.problem, null);
      assert.equal(still.status, "unconfirmed");

      const reviews = await rows(
        conn,
        `SELECT action, edited_json, note FROM extraction_reviews WHERE extraction_id = ? ORDER BY id`,
        [row.id]
      );
      assert.equal(reviews.length, 2);
      assert.equal(reviews[0]!.action, "edit");
      assert.deepEqual(JSON.parse(String(reviews[0]!.edited_json)), { problem: "想知道检测仪价格", status: "confirmed" });
      assert.equal(reviews[0]!.note, "人工改正");
      assert.equal(reviews[1]!.action, "confirm");
      assert.equal(reviews[1]!.edited_json, null);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
    } finally {
      await conn.end();
    }
  });

  test("review rejects a missing action, bad json, and a non-positive id before writing", async () => {
    const conn = await openDatabase();
    try {
      const both = await invoke(["opc", "review", "1", "--confirm", "--reject"]);
      assert.equal(both.code, 1);
      assert.match(both.stderr, /exactly one/);
      const badJson = await invoke(["opc", "review", "1", "--edit", "not-json"]);
      assert.equal(badJson.code, 1);
      assert.match(badJson.stderr, /JSON object/);
      const zero = await invoke(["opc", "review", "0", "--confirm"]);
      assert.equal(zero.code, 1);
      assert.match(zero.stderr, /positive integer/);
      const limit = await invoke(["opc", "analyze", "--limit", "0"]);
      assert.equal(limit.code, 1);
      assert.match(limit.stderr, /--limit/);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extraction_reviews"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM analysis_runs"), 0);
    } finally {
      await conn.end();
    }
  });
});

function commentSource(): { speakerRole: "commenter"; quoteParts: Array<string | null> } {
  return { speakerRole: "commenter", quoteParts: ["这个检测仪多少钱"] };
}

function modelJson(quote: string, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    speaker_role: "commenter",
    persona: "",
    problem: "",
    scene: null,
    desired_outcome: null,
    frequency_hint: "",
    severity_hint: null,
    current_solution: null,
    solution_gap: null,
    seeking_solution: "no",
    payment_signal: "seeking_paid",
    quote,
    status: "unconfirmed",
    confidence: "medium",
    market_size: "should be ignored",
    ...overrides,
  });
}

function replyFromPrompt(user: string): string {
  const role = user.includes("speaker_role: author_voice") ? "author_voice" : "commenter";
  const text = user.slice(user.lastIndexOf("text:\n") + "text:\n".length);
  const quote = text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : text;
  return JSON.stringify({ speaker_role: role, quote, status: "unconfirmed", problem: "", payment_signal: "seeking_paid" });
}

function fakeProvider(model: string, reply: (user: string) => string): ModelProvider & { calls: Array<{ system: string; user: string; schemaName: string }> } {
  const calls: Array<{ system: string; user: string; schemaName: string }> = [];
  return {
    id: "fake",
    model,
    calls,
    async completeJson(input) {
      calls.push(input);
      return reply(input.user);
    },
  };
}

async function seedPriceComment(conn: Connection): Promise<void> {
  const notePk = await insertNote(conn, "note-SHOULD-NOT-LEAK", "笔记标题", "作者正文不应出现在评论请求里");
  await insertComment(conn, notePk, "c-praise", "哈哈太好看了");
  await insertComment(conn, notePk, "c-price", "这个检测仪多少钱");
}

async function insertNote(conn: Connection, noteId: string, title: string | null, body: string | null): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, title, body, content_hash, xsec_token, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [noteId, title, body, contentHash([title, body]), SECRET_TOKEN, SECRET_RAW, SEEN, SEEN]
  );
  return result.insertId;
}

async function insertComment(conn: Connection, notePk: number, commentId: string, content: string): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO comments
       (platform, comment_id, note_id, content, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?)`,
    [commentId, notePk, content, contentHash([content]), SECRET_RAW, SEEN, SEEN]
  );
  return result.insertId;
}

async function snapshot(conn: Connection): Promise<unknown> {
  return {
    runs: await count(conn, "SELECT COUNT(*) AS n FROM analysis_runs"),
    extractions: await count(conn, "SELECT COUNT(*) AS n FROM extractions"),
    reviews: await count(conn, "SELECT COUNT(*) AS n FROM extraction_reviews"),
    demands: await count(conn, "SELECT COUNT(*) AS n FROM demands"),
    scores: await count(conn, "SELECT COUNT(*) AS n FROM opportunity_scores"),
    evidence: await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"),
    notes: await rows(conn, "SELECT id, note_id, title, body, xsec_token FROM notes ORDER BY id"),
    comments: await rows(conn, "SELECT id, comment_id, content FROM comments ORDER BY id"),
    labels: await rows(conn, "SELECT id, origin, quote, raw_result, status, problem FROM extractions ORDER BY id"),
  };
}

async function count(conn: Connection, sql: string): Promise<number> {
  const row = await one(conn, sql);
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
        throw new Error("analyze must not open a client");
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
