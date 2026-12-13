import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Command } from "commander";
import type { Connection, RowDataPacket } from "mysql2/promise";
import {
  HELP_PHRASES,
  NOT_A_DEMAND_PHRASES,
  PAID_PHRASES,
  RULE_PROMPT_VERSION,
  SEEKING_FREE_PHRASES,
  SEEKING_PAID_PHRASES,
} from "../../src/opc/analysis/lexicon.js";
import { classifyComment, classifyNote, type RuleHit } from "../../src/opc/analysis/rules.js";
import { contentHash } from "../../src/opc/collect/hash.js";
import { runRuleSignals } from "../../src/opc/db/analysis-repo.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { registerOpcCommands } from "../../src/opc/register.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const SEEN = "2026-12-13T00:00:00.000Z";
const SECRET_RAW = JSON.stringify({ a1: "cookie-a1", web_session: "cookie-session", xsec_token: "secret-token-value" });

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("rule lexicon", () => {
  test("includes the design phrases", () => {
    assert.equal(RULE_PROMPT_VERSION, "lexicon-1");
    for (const phrase of ["怎么办", "有没有", "求推荐", "求助", "踩坑"]) assert.ok(HELP_PHRASES.includes(phrase as never));
    for (const phrase of ["免费", "有没有教程", "求资源"]) assert.ok(SEEKING_FREE_PHRASES.includes(phrase as never));
    for (const phrase of ["多少钱", "贵吗", "哪里买", "求链接", "值得入吗"]) {
      assert.ok(SEEKING_PAID_PHRASES.includes(phrase as never));
    }
    for (const phrase of ["我买了", "报了班", "开了会员", "付费咨询"]) assert.ok(PAID_PHRASES.includes(phrase as never));
    for (const phrase of ["哈哈", "好看", "太好看了", "收藏了", "催更", "求赞", "打卡"]) {
      assert.ok(NOT_A_DEMAND_PHRASES.includes(phrase as never));
    }
  });

  test("哈哈太好看了 is not a demand and the quote is that sentence", () => {
    const hit = classifyComment("哈哈太好看了");
    assert.equal(hit.status, "not_a_demand");
    assert.equal(hit.speakerRole, "commenter");
    assert.equal(hit.paymentSignal, null);
    assert.equal(hit.seekingSolution, null);
    assert.equal(hit.quote, "哈哈太好看了");
  });

  test("这个检测仪多少钱 is an unconfirmed paid-seeking sentence", () => {
    const hit = classifyComment("这个检测仪多少钱");
    assert.equal(hit.status, "unconfirmed");
    assert.equal(hit.paymentSignal, "seeking_paid");
    assert.equal(hit.seekingSolution, null);
    assert.equal(hit.quote, "这个检测仪多少钱");
    assert.notEqual(hit.status, "confirmed");
  });

  test("a note that mentions price stays author voice", () => {
    const hit = classifyNote("入住一周", "这个检测仪多少钱");
    assert.equal(hit.speakerRole, "author_voice");
    assert.equal(hit.status, "unconfirmed");
    assert.equal(hit.paymentSignal, "seeking_paid");
    assert.equal(hit.quote, "这个检测仪多少钱");
  });

  test("praise plus a price in one sentence keeps the commercial signal", () => {
    const text = "哈哈太好看了，这个检测仪多少钱";
    const hit = classifyComment(text);
    assert.equal(hit.status, "unconfirmed");
    assert.equal(hit.paymentSignal, "seeking_paid");
    assert.equal(hit.quote, text);
  });

  test("a later price sentence is the quote, not the praise before it", () => {
    const hit = classifyComment("哈哈太好看了。这个检测仪多少钱");
    assert.equal(hit.status, "unconfirmed");
    assert.equal(hit.paymentSignal, "seeking_paid");
    assert.equal(hit.quote, "这个检测仪多少钱");
  });

  test("help, free, paid, and a bare question mark fill only the allowed fields", () => {
    const help = classifyComment("甲醛超标怎么办");
    assert.equal(help.status, "unconfirmed");
    assert.equal(help.seekingSolution, "yes");
    assert.equal(help.paymentSignal, null);

    const free = classifyComment("有没有教程");
    assert.equal(free.status, "unconfirmed");
    assert.equal(free.seekingSolution, "yes");
    assert.equal(free.paymentSignal, "seeking_free");

    const paid = classifyComment("我买了");
    assert.equal(paid.status, "unconfirmed");
    assert.equal(paid.paymentSignal, "paid");
    assert.equal(paid.seekingSolution, null);

    const question = classifyComment("这个能用？");
    assert.equal(question.status, "unconfirmed");
    assert.equal(question.paymentSignal, null);
    assert.equal(question.seekingSolution, null);
    assert.equal(question.quote, "这个能用？");

    const pricedQuestion = classifyComment("多少钱？");
    assert.equal(pricedQuestion.paymentSignal, "seeking_paid");
    assert.equal(pricedQuestion.status, "unconfirmed");
  });

  test("short praise, emoji, and check-ins are not demands", () => {
    for (const text of ["催更", "求赞", "打卡", "收藏了", "😂😂"]) {
      const hit = classifyComment(text);
      assert.equal(hit.status, "not_a_demand", text);
      assert.equal(hit.quote, text);
    }
  });

  test("a longer remark with no phrase stays unconfirmed and does not invent a problem", () => {
    const hit = classifyComment("租房后鼻子一直不舒服");
    assert.equal(hit.status, "unconfirmed");
    assert.equal(hit.paymentSignal, null);
    assert.equal(hit.seekingSolution, null);
    assert.equal(hit.quote, "租房后鼻子一直不舒服");
  });

  test("rules do not import a model provider or the viral-title lexicon", () => {
    const rules = readFileSync(join(process.cwd(), "src/opc/analysis/rules.ts"), "utf8");
    const lexicon = readFileSync(join(process.cwd(), "src/opc/analysis/lexicon.ts"), "utf8");
    assert.deepEqual(importSpecifiers(rules), ["./lexicon.js"]);
    assert.deepEqual(importSpecifiers(lexicon), []);
    for (const source of [rules, lexicon]) {
      assert.equal(source.includes("provider"), false);
      assert.equal(source.includes("analyze"), false);
      assert.equal(source.includes("node:http"), false);
      assert.equal(source.includes("fetch("), false);
    }
  });

  test("opc signals is registered without asking for a client", () => {
    const program = new Command();
    program.exitOverride();
    registerOpcCommands(program, {
      getClient: async () => {
        throw new Error("signals must not open a client");
      },
    });
    const opc = program.commands.find((command) => command.name() === "opc");
    const signals = opc?.commands.find((command) => command.name() === "signals");
    assert.ok(signals);
    assert.match(signals.description(), /offline demand rules/);
    const help = signals.helpInformation();
    assert.equal(help.includes("cookie"), false);
  });
});

describe("rule signals", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  test("labels comments and author voice, then skips the same text", async () => {
    const conn = await openDatabase();
    try {
      const notePk = await insertNote(conn, "note-price", null, "这个检测仪多少钱");
      await insertComment(conn, notePk, "c-praise", "哈哈太好看了");
      await insertComment(conn, notePk, "c-price", "哪里买");
      await insertComment(conn, notePk, "c-same", "哈哈太好看了");

      const first = await runRuleSignals(conn);
      assert.equal(first.status, "succeeded");
      assert.equal(first.inserted, 3);
      assert.equal(first.skipped, 1);
      assert.equal(first.rejected, 0);

      const note = await one(
        conn,
        `SELECT speaker_role, status, payment_signal, seeking_solution, quote, origin, confidence,
                persona, problem, severity_hint, solution_gap, comment_pk
         FROM extractions WHERE source_kind = 'note'`
      );
      assert.equal(note.speaker_role, "author_voice");
      assert.equal(note.status, "unconfirmed");
      assert.equal(note.payment_signal, "seeking_paid");
      assert.equal(note.seeking_solution, null);
      assert.equal(note.quote, "这个检测仪多少钱");
      assert.equal(note.origin, "rule");
      assert.equal(note.confidence, null);
      assert.equal(note.persona, null);
      assert.equal(note.problem, null);
      assert.equal(note.severity_hint, null);
      assert.equal(note.solution_gap, null);
      assert.equal(note.comment_pk, null);

      const praise = await one(
        conn,
        `SELECT status, quote, payment_signal, speaker_role FROM extractions WHERE quote = '哈哈太好看了'`
      );
      assert.equal(praise.status, "not_a_demand");
      assert.equal(praise.quote, "哈哈太好看了");
      assert.equal(praise.payment_signal, null);
      assert.equal(praise.speaker_role, "commenter");

      const price = await one(
        conn,
        `SELECT status, payment_signal, quote, speaker_role FROM extractions WHERE quote = '哪里买'`
      );
      assert.equal(price.status, "unconfirmed");
      assert.equal(price.payment_signal, "seeking_paid");
      assert.equal(price.quote, "哪里买");
      assert.equal(price.speaker_role, "commenter");

      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions"), 3);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM opportunity_scores"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demand_evidence"), 0);
      const leaked = await count(
        conn,
        `SELECT COUNT(*) AS n FROM extractions
         WHERE raw_result LIKE '%secret-token-value%'
            OR raw_result LIKE '%cookie-a1%'
            OR raw_result LIKE '%cookie-session%'
            OR quote LIKE '%secret-token-value%'`
      );
      assert.equal(leaked, 0);

      const run = await one(
        conn,
        `SELECT kind, provider, model, prompt_version, status, item_count FROM analysis_runs WHERE id = ?`,
        [first.runId]
      );
      assert.equal(run.kind, "rule_signal");
      assert.equal(run.provider, null);
      assert.equal(run.model, null);
      assert.equal(run.prompt_version, "lexicon-1");
      assert.equal(run.status, "succeeded");
      assert.equal(Number(run.item_count), 3);

      const second = await runRuleSignals(conn);
      assert.equal(second.status, "succeeded");
      assert.equal(second.inserted, 0);
      assert.equal(second.skipped, 4);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions"), 3);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM opportunity_scores"), 0);
    } finally {
      await conn.end();
    }
  });

  test("a changed comment is labeled again and the old row stays", async () => {
    const conn = await openDatabase();
    try {
      const notePk = await insertNote(conn, "note-edit", "标题", "正文没有信号但足够长");
      const commentPk = await insertComment(conn, notePk, "c-edit", "哈哈太好看了");
      const first = await runRuleSignals(conn);
      assert.equal(first.inserted, 2);

      const next = "这个检测仪多少钱";
      await conn.query(`UPDATE comments SET content = ?, content_hash = ? WHERE id = ?`, [
        next,
        contentHash([next]),
        commentPk,
      ]);
      const second = await runRuleSignals(conn);
      assert.equal(second.inserted, 1);
      assert.equal(second.skipped, 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE source_kind = 'comment'"), 2);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE quote = '哈哈太好看了'"), 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE quote = '这个检测仪多少钱'"), 1);
    } finally {
      await conn.end();
    }
  });

  test("a quote that is not in the source is not stored", async () => {
    const conn = await openDatabase();
    try {
      const notePk = await insertNote(conn, "note-bad", null, "这个检测仪多少钱");
      await insertComment(conn, notePk, "c-bad", "哈哈太好看了");
      const bad = (): RuleHit => ({
        speakerRole: "commenter",
        status: "unconfirmed",
        seekingSolution: null,
        paymentSignal: "seeking_paid",
        quote: "这句话不在评论里",
        intents: ["seeking_paid"],
      });
      const result = await runRuleSignals(conn, { classifyComment: bad });
      assert.equal(result.status, "partial");
      assert.equal(result.inserted, 1);
      assert.equal(result.rejected, 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE source_kind = 'comment'"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE speaker_role = 'author_voice'"), 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM opportunity_scores"), 0);
      const run = await one(conn, `SELECT status, error_message FROM analysis_runs WHERE id = ?`, [result.runId]);
      assert.equal(run.status, "partial");
      assert.match(String(run.error_message), /rejected 1/);
    } finally {
      await conn.end();
    }
  });

  test("confirmed is not stored and demands stay empty", async () => {
    const conn = await openDatabase();
    try {
      const notePk = await insertNote(conn, "note-confirm", null, "正文");
      await insertComment(conn, notePk, "c-confirm", "这个检测仪多少钱");
      const confirmed = (): RuleHit => ({
        speakerRole: "commenter",
        status: "confirmed" as "unconfirmed",
        seekingSolution: null,
        paymentSignal: "seeking_paid",
        quote: "这个检测仪多少钱",
        intents: ["seeking_paid"],
      });
      const result = await runRuleSignals(conn, {
        classifyNote: () => classifyNote("正文", "正文"),
        classifyComment: confirmed,
      });
      assert.equal(result.rejected, 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE status = 'confirmed'"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM demands"), 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM opportunity_scores"), 0);
    } finally {
      await conn.end();
    }
  });
});

function importSpecifiers(source: string): string[] {
  return [...source.matchAll(/^\s*import\s+(?:type\s+)?[\s\S]*?\sfrom\s+["']([^"']+)["']/gm)].map((match) => match[1]!);
}

async function insertNote(conn: Connection, noteId: string, title: string | null, body: string | null): Promise<number> {
  const [result] = await conn.query<import("mysql2/promise").ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, title, body, content_hash, xsec_token, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, 'secret-token-value', ?, ?, ?)`,
    [noteId, title, body, contentHash([title, body]), SECRET_RAW, SEEN, SEEN]
  );
  return result.insertId;
}

async function insertComment(conn: Connection, notePk: number, commentId: string, content: string): Promise<number> {
  const [result] = await conn.query<import("mysql2/promise").ResultSetHeader>(
    `INSERT INTO comments
       (platform, comment_id, note_id, content, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, ?, ?, ?, ?, ?, ?)`,
    [commentId, notePk, content, contentHash([content]), SECRET_RAW, SEEN, SEEN]
  );
  return result.insertId;
}

async function count(conn: Connection, sql: string): Promise<number> {
  const row = await one(conn, sql);
  return Number(row.n);
}

async function one(conn: Connection, sql: string, params: unknown[] = []): Promise<RowDataPacket> {
  const [rows] = await conn.query<RowDataPacket[]>(sql, params);
  const row = rows[0];
  assert.ok(row, sql);
  return row;
}
