import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Command } from "commander";
import type { Connection, RowDataPacket } from "mysql2/promise";
import {
  FAILURE_PHRASES,
  HELP_PHRASES,
  NOT_A_DEMAND_PHRASES,
  PAIN_PHRASES,
  PAYMENT_PHRASES,
  PURCHASE_INQUIRY_PHRASES,
  PURCHASE_INTENT_PHRASES,
  RULE_PROMPT_VERSION,
  SEEKING_FREE_PHRASES,
  SOLUTION_SEARCH_PHRASES,
} from "../../src/opc/analysis/lexicon.js";
import { classifyComment, classifyNote, type RuleHit, type SignalKind } from "../../src/opc/analysis/rules.js";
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
  test("includes the design phrases and records the rule version", () => {
    assert.equal(RULE_PROMPT_VERSION, "lexicon-2");
    for (const phrase of ["怎么办", "求助", "有没有办法"]) assert.ok(HELP_PHRASES.includes(phrase as never));
    assert.equal(HELP_PHRASES.includes("有没有" as never), false);
    assert.equal(HELP_PHRASES.includes("踩坑" as never), false);
    for (const phrase of ["有没有教程", "求资源", "有没有免费"]) assert.ok(SEEKING_FREE_PHRASES.includes(phrase as never));
    assert.equal(SEEKING_FREE_PHRASES.includes("免费" as never), false);
    for (const phrase of ["多少钱", "贵吗"]) assert.ok(PURCHASE_INQUIRY_PHRASES.includes(phrase as never));
    for (const phrase of ["哪里买", "求链接", "值得入吗", "想买"]) {
      assert.ok(PURCHASE_INTENT_PHRASES.includes(phrase as never));
    }
    for (const phrase of ["我买了", "报了班", "开了会员", "付费咨询"]) assert.ok(PAYMENT_PHRASES.includes(phrase as never));
    for (const phrase of ["不舒服", "好痛", "超标", "踩坑"]) assert.ok(PAIN_PHRASES.includes(phrase as never));
    for (const phrase of ["没效果", "不好用", "解决不了"]) assert.ok(FAILURE_PHRASES.includes(phrase as never));
    for (const phrase of ["求推荐", "平替"]) assert.ok(SOLUTION_SEARCH_PHRASES.includes(phrase as never));
    for (const phrase of ["哈哈", "好看", "太好看了", "收藏了", "催更", "求赞", "打卡"]) {
      assert.ok(NOT_A_DEMAND_PHRASES.includes(phrase as never));
    }
  });

  test("纯粹夸奖 is not a demand, and a second praise sentence stays in the record", () => {
    const hit = only(classifyComment("哈哈太好看了"));
    assert.equal(hit.status, "not_a_demand");
    assert.equal(hit.nonDemand, "emotion");
    assert.equal(hit.speakerRole, "commenter");
    assert.equal(hit.paymentSignal, null);
    assert.equal(hit.seekingSolution, null);
    assert.deepEqual(hit.signals, []);
    assert.equal(hit.quote, "哈哈太好看了");

    const both = only(classifyComment("好好看。太棒了"));
    assert.equal(both.status, "not_a_demand");
    assert.equal(both.quote, "好好看。太棒了");
    assert.deepEqual(
      both.covered.map((clause) => clause.text),
      ["好好看。", "太棒了"]
    );
  });

  test("普通提问 stays unconfirmed and does not invent a signal kind", () => {
    const hit = only(classifyComment("这个能用？"));
    assert.equal(hit.status, "unconfirmed");
    assert.equal(hit.question, true);
    assert.deepEqual(hit.signals, []);
    assert.equal(hit.paymentSignal, null);
    assert.equal(hit.seekingSolution, null);
    assert.equal(hit.nonDemand, null);
    assert.equal(hit.quote, "这个能用？");
    assert.notEqual(hit.status, "confirmed");
  });

  test("明确求助 keeps pain and help as separate clues on the same sentence", () => {
    const text = "甲醛超标怎么办";
    const hits = classifyComment(text);
    assert.deepEqual(kinds(hits), ["pain", "help"]);
    assert.equal(hits[0]!.paymentSignal, null);
    assert.equal(hits[0]!.seekingSolution, null);
    assert.equal(hits[1]!.seekingSolution, "yes");
    assert.equal(hits[1]!.paymentSignal, null);
    assert.equal(hits[0]!.quote, text);
    assert.equal(hits[1]!.quote, text);
    assert.equal(text.slice(hits[0]!.signals[0]!.phraseStart, hits[0]!.signals[0]!.phraseEnd), "超标");
    assert.equal(text.slice(hits[1]!.signals[0]!.phraseStart, hits[1]!.signals[0]!.phraseEnd), "怎么办");
    assert.equal(hits[0]!.signals[0]!.contextBefore, null);
    for (const hit of hits) assert.equal(hit.status, "unconfirmed");
  });

  test("具体痛点 is pain and does not invent payment or a help request", () => {
    const hit = only(classifyComment("租房后鼻子一直不舒服"));
    assert.equal(hit.status, "unconfirmed");
    assert.equal(hit.signals[0]!.kind, "pain");
    assert.equal(hit.paymentSignal, null);
    assert.equal(hit.seekingSolution, null);
    assert.equal(hit.quote, "租房后鼻子一直不舒服");
  });

  test("实际付费、购买意向、询价和寻找免费资源 stay apart", () => {
    const paid = only(classifyComment("我买了净化器"));
    assert.equal(paid.signals[0]!.kind, "payment");
    assert.equal(paid.signals[0]!.detail, null);
    assert.equal(paid.paymentSignal, "paid");
    assert.equal(paid.seekingSolution, null);
    assert.equal(paid.status, "unconfirmed");

    const intent = only(classifyComment("想买一台检测仪"));
    assert.equal(intent.signals[0]!.kind, "purchase_intent");
    assert.equal(intent.signals[0]!.detail, "intent");
    assert.equal(intent.paymentSignal, "seeking_paid");
    assert.notEqual(intent.paymentSignal, "paid");

    const inquiry = only(classifyComment("这个检测仪多少钱"));
    assert.equal(inquiry.signals[0]!.kind, "purchase_intent");
    assert.equal(inquiry.signals[0]!.detail, "inquiry");
    assert.equal(inquiry.paymentSignal, "seeking_paid");
    assert.equal(inquiry.quote, "这个检测仪多少钱");
    assert.equal("这个检测仪多少钱".slice(inquiry.signals[0]!.phraseStart, inquiry.signals[0]!.phraseEnd), "多少钱");

    const pricedQuestion = only(classifyComment("多少钱？"));
    assert.equal(pricedQuestion.signals[0]!.detail, "inquiry");
    assert.equal(pricedQuestion.question, true);
    assert.equal(pricedQuestion.paymentSignal, "seeking_paid");

    const free = classifyComment("有没有免费的教程");
    assert.deepEqual(kinds(free), ["solution_search", "seeking_free"]);
    assert.equal(free.find((hit) => hit.signals[0]!.kind === "seeking_free")!.paymentSignal, "seeking_free");
    assert.equal(free.find((hit) => hit.signals[0]!.kind === "solution_search")!.seekingSolution, "yes");
    for (const hit of free) {
      assert.notEqual(hit.paymentSignal, "paid");
      assert.notEqual(hit.paymentSignal, "seeking_paid");
      assert.equal(hit.status, "unconfirmed");
    }

    const tutorial = classifyComment("有没有教程");
    assert.deepEqual(kinds(tutorial), ["solution_search", "seeking_free"]);
  });

  test("购买后效果不佳 keeps the payment and the failure on their own sentences", () => {
    const text = "我买了这个，用了两周还是没效果";
    const hits = classifyComment(text);
    assert.deepEqual(kinds(hits), ["payment", "failure"]);
    assert.deepEqual(
      hits.map((hit) => hit.quote),
      ["我买了这个", "用了两周还是没效果"]
    );
    assert.equal(hits[0]!.paymentSignal, "paid");
    assert.equal(hits[1]!.paymentSignal, null);
    assert.equal(hits[0]!.signals[0]!.contextAfter, "用了两周还是没效果");
    assert.equal(hits[1]!.signals[0]!.contextBefore, "我买了这个");
    assert.equal(hits[0]!.quote.includes("没效果"), false);
    assert.equal(text.slice(hits[1]!.signals[0]!.phraseStart, hits[1]!.signals[0]!.phraseEnd), "没效果");
    for (const hit of hits) assert.equal(hit.status, "unconfirmed");
  });

  test("多个需求信号 in one comment each keep their clause and not the whole comment", () => {
    const text = "我买了净化器，还是没效果，求推荐";
    const hits = classifyComment(text);
    assert.deepEqual(kinds(hits), ["payment", "failure", "solution_search"]);
    assert.deepEqual(
      hits.map((hit) => hit.quote),
      ["我买了净化器", "还是没效果", "求推荐"]
    );
    assert.equal(hits[2]!.seekingSolution, "yes");
    assert.equal(hits[0]!.signals[0]!.contextAfter, "还是没效果");
    assert.equal(hits[1]!.signals[0]!.contextBefore, "我买了净化器");
    assert.equal(hits[1]!.signals[0]!.contextAfter, "求推荐");
    assert.deepEqual(
      hits[1]!.also.map((item) => item.kind),
      ["payment", "solution_search"]
    );
    for (const hit of hits) {
      assert.equal(hit.status, "unconfirmed");
      assert.equal(hit.quote.includes("，"), false);
    }
  });

  test("相邻句子是上下文，夸奖句不会变成证据", () => {
    const text = "收藏了。鼻子不舒服。有没有平替";
    const hits = classifyComment(text);
    assert.deepEqual(kinds(hits), ["pain", "solution_search"]);
    assert.equal(hits[0]!.quote, "鼻子不舒服。");
    assert.equal(hits[0]!.signals[0]!.contextBefore, "收藏了。");
    assert.equal(hits[0]!.signals[0]!.contextAfter, "有没有平替");
    assert.equal(hits[0]!.quote.includes("收藏了"), false);
    assert.equal(hits[1]!.quote, "有没有平替");
    assert.equal(hits[1]!.signals[0]!.contextBefore, "鼻子不舒服。");
    assert.equal(hits[1]!.signals[0]!.contextAfter, null);
    assert.equal(text.slice(hits[0]!.signals[0]!.start, hits[0]!.signals[0]!.end), hits[0]!.quote);
    assert.equal(text.slice(hits[0]!.signals[0]!.phraseStart, hits[0]!.signals[0]!.phraseEnd), "不舒服");
  });

  test("短句痛点不会因为字数被丢掉，短夸奖和含糊短句分开", () => {
    const pain = only(classifyComment("好痛"));
    assert.equal(pain.status, "unconfirmed");
    assert.equal(pain.signals[0]!.kind, "pain");
    assert.equal(pain.quote, "好痛");

    for (const text of ["催更", "求赞", "打卡", "收藏了", "😂😂"]) {
      const hit = only(classifyComment(text));
      assert.equal(hit.status, "not_a_demand", text);
      assert.equal(hit.nonDemand, "emotion", text);
      assert.equal(hit.quote, text);
    }

    const vague = only(classifyComment("可以"));
    assert.equal(vague.status, "unconfirmed");
    assert.deepEqual(vague.signals, []);
    assert.equal(vague.nonDemand, null);
  });

  test("作者正文和评论者表达同一句需求时，信号相同、角色不同", () => {
    const text = "入住后鼻子一直不舒服";
    const author = classifyNote("租房日记", text);
    const commenter = classifyComment(text);
    assert.deepEqual(kinds(author), ["pain"]);
    assert.deepEqual(kinds(commenter), ["pain"]);
    assert.equal(author[0]!.speakerRole, "author_voice");
    assert.equal(commenter[0]!.speakerRole, "commenter");
    assert.equal(author[0]!.quote, text);
    assert.equal(author[0]!.signals[0]!.part, "body");
    assert.equal(author[0]!.signals[0]!.contextBefore, "租房日记");
    assert.equal(author[0]!.quote.includes("租房日记"), false);
    assert.equal(commenter[0]!.signals[0]!.contextBefore, null);
    assert.equal(author[0]!.status, "unconfirmed");
    assert.notEqual(author[0]!.status, "confirmed");
  });

  test("a note that mentions price stays author voice and inquiry, not a completed payment", () => {
    const hit = only(classifyNote("入住一周", "这个检测仪多少钱"));
    assert.equal(hit.speakerRole, "author_voice");
    assert.equal(hit.status, "unconfirmed");
    assert.equal(hit.signals[0]!.kind, "purchase_intent");
    assert.equal(hit.signals[0]!.detail, "inquiry");
    assert.equal(hit.signals[0]!.part, "body");
    assert.equal(hit.paymentSignal, "seeking_paid");
    assert.equal(hit.quote, "这个检测仪多少钱");
    assert.equal(hit.signals[0]!.contextBefore, "入住一周");
  });

  test("praise in the same comment stays context and is not the quote", () => {
    const comma = only(classifyComment("哈哈太好看了，这个检测仪多少钱"));
    assert.equal(comma.status, "unconfirmed");
    assert.equal(comma.paymentSignal, "seeking_paid");
    assert.equal(comma.signals[0]!.detail, "inquiry");
    assert.equal(comma.quote, "这个检测仪多少钱");
    assert.equal(comma.signals[0]!.contextBefore, "哈哈太好看了");
    assert.equal(comma.quote.includes("哈哈"), false);

    const period = only(classifyComment("哈哈太好看了。这个检测仪多少钱"));
    assert.equal(period.quote, "这个检测仪多少钱");
    assert.equal(period.signals[0]!.contextBefore, "哈哈太好看了。");
  });

  test("用户解决方案、正向反馈和已经缓解的痛点不是新的需求信号", () => {
    const shared = only(classifyComment("可以试试开窗通风"));
    assert.equal(shared.status, "not_a_demand");
    assert.equal(shared.nonDemand, "solution_share");
    assert.deepEqual(shared.signals, []);

    const feedback = only(classifyComment("用了一周挺好用"));
    assert.equal(feedback.status, "not_a_demand");
    assert.equal(feedback.nonDemand, "positive_feedback");

    const relieved = only(classifyComment("头疼解决了"));
    assert.equal(relieved.status, "not_a_demand");
    assert.equal(relieved.nonDemand, "positive_feedback");
    assert.deepEqual(relieved.signals, []);

    const asking = only(classifyComment("好用吗"));
    assert.equal(asking.status, "unconfirmed");
    assert.equal(asking.question, true);
    assert.deepEqual(asking.signals, []);
  });

  test("negation and offer wording are not forced into a demand kind", () => {
    for (const text of ["不想买", "不头疼", "我买了吗", "去除异味", "没多少钱"]) {
      const hit = only(classifyComment(text));
      assert.equal(hit.signals.length, 0, text);
      assert.notEqual(hit.paymentSignal, "paid", text);
      assert.notEqual(hit.status, "confirmed", text);
    }
    const where = only(classifyComment("哪里买了"));
    assert.deepEqual(kinds([where]), ["purchase_intent"]);
    assert.equal(where.signals[0]!.detail, "intent");
    assert.equal(where.paymentSignal, "seeking_paid");
  });

  test("classifying the same text twice returns the same clues", () => {
    const text = "我买了净化器，还是没效果，求推荐";
    assert.deepEqual(classifyComment(text), classifyComment(text));
    assert.deepEqual(classifyNote("租房日记", "入住后鼻子一直不舒服"), classifyNote("租房日记", "入住后鼻子一直不舒服"));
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
        `SELECT status, payment_signal, quote, speaker_role, problem, raw_result FROM extractions WHERE quote = '哪里买'`
      );
      assert.equal(price.status, "unconfirmed");
      assert.equal(price.payment_signal, "seeking_paid");
      assert.equal(price.quote, "哪里买");
      assert.equal(price.speaker_role, "commenter");
      assert.equal(price.problem, null);
      const priceRaw = JSON.parse(String(price.raw_result)) as { lexicon: string; signals: Array<{ kind: string; detail: string }> };
      assert.equal(priceRaw.lexicon, "lexicon-2");
      assert.equal(priceRaw.signals[0]!.kind, "purchase_intent");
      assert.equal(priceRaw.signals[0]!.detail, "intent");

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
      assert.equal(run.prompt_version, RULE_PROMPT_VERSION);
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
      const bad = (): RuleHit[] => [
        emptyHit({
          status: "unconfirmed",
          paymentSignal: "seeking_paid",
          quote: "这句话不在评论里",
          intents: ["purchase_intent"],
        }),
      ];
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
      const confirmed = (): RuleHit[] => [
        emptyHit({
          status: "confirmed" as "unconfirmed",
          paymentSignal: "seeking_paid",
          quote: "这个检测仪多少钱",
          intents: ["purchase_intent"],
        }),
      ];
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

  test("一条评论里的多个信号会分别入库，再分析同版规则不会重复", async () => {
    const conn = await openDatabase();
    try {
      const text = "我买了净化器，还是没效果，求推荐";
      await insertComment(conn, await insertNote(conn, "note-multi", null, "哈哈太好看了"), "c-multi", text);
      const first = await runRuleSignals(conn);
      assert.equal(first.status, "succeeded");
      assert.equal(first.inserted, 4);
      assert.equal(first.rejected, 0);

      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT quote, status, payment_signal, seeking_solution, problem, speaker_role, raw_result
         FROM extractions WHERE source_kind = 'comment' ORDER BY id`
      );
      assert.deepEqual(
        rows.map((row) => row.quote),
        ["我买了净化器", "还是没效果", "求推荐"]
      );
      assert.deepEqual(
        rows.map((row) => JSON.parse(String(row.raw_result)).signals[0].kind),
        ["payment", "failure", "solution_search"]
      );
      assert.equal(rows[0]!.payment_signal, "paid");
      assert.equal(rows[1]!.payment_signal, null);
      assert.equal(rows[2]!.seeking_solution, "yes");
      assert.equal(JSON.parse(String(rows[1]!.raw_result)).signals[0].contextBefore, "我买了净化器");
      assert.equal(JSON.parse(String(rows[1]!.raw_result)).signals[0].contextAfter, "求推荐");
      for (const row of rows) {
        assert.equal(row.status, "unconfirmed");
        assert.equal(row.problem, null);
        assert.equal(row.speaker_role, "commenter");
      }
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE status = 'confirmed'"), 0);
      const keptWhy = first.report.items.flatMap((item) => item.clues.map((clue) => clue.phrase));
      assert.ok(keptWhy.includes("我买了"));
      assert.ok(keptWhy.includes("没效果"));
      assert.ok(keptWhy.includes("求推荐"));

      const second = await runRuleSignals(conn);
      assert.equal(second.inserted, 0);
      assert.equal(second.skipped, 2);
      const again = second.report.items.flatMap((item) => item.clues.map((clue) => clue.phrase));
      assert.ok(again.includes("求推荐"));
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions"), 4);
    } finally {
      await conn.end();
    }
  });

  test("a newer rule version keeps the old row and does not delete its review", async () => {
    const conn = await openDatabase();
    try {
      const notePk = await insertNote(conn, "note-v1", null, "哈哈太好看了");
      const commentPk = await insertComment(conn, notePk, "c-v1", "好痛");
      const [run] = await conn.query<import("mysql2/promise").ResultSetHeader>(
        `INSERT INTO analysis_runs
           (kind, provider, model, prompt_version, status, item_count, input_note, error_message, started_at, finished_at)
         VALUES ('rule_signal', NULL, NULL, 'lexicon-1', 'succeeded', 1, NULL, NULL, ?, ?)`,
        [SEEN, SEEN]
      );
      const [old] = await conn.query<import("mysql2/promise").ResultSetHeader>(
        `INSERT INTO extractions (
           run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
           quote, status, origin, raw_result, created_at
         ) VALUES (?, 'comment', ?, ?, 'commenter', ?, '好痛', 'unconfirmed', 'rule', ?, ?)`,
        [run.insertId, notePk, commentPk, contentHash(["好痛"]), JSON.stringify({ lexicon: "lexicon-1" }), SEEN]
      );
      await conn.query(
        `INSERT INTO extraction_reviews (extraction_id, action, edited_json, note, created_at)
         VALUES (?, 'confirm', NULL, 'keep-me', ?)`,
        [old.insertId, SEEN]
      );

      const first = await runRuleSignals(conn);
      assert.equal(first.rejected, 0);
      assert.ok(first.inserted >= 2);
      const second = await runRuleSignals(conn);
      assert.equal(second.inserted, 0);

      const kept = await one(conn, `SELECT status, quote FROM extractions WHERE id = ?`, [old.insertId]);
      assert.equal(kept.status, "unconfirmed");
      assert.equal(kept.quote, "好痛");
      const review = await one(conn, `SELECT action, note FROM extraction_reviews WHERE extraction_id = ?`, [old.insertId]);
      assert.equal(review.action, "confirm");
      assert.equal(review.note, "keep-me");
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extraction_reviews"), 1);
      const versions = await count(
        conn,
        `SELECT COUNT(*) AS n FROM extractions e
         INNER JOIN analysis_runs r ON r.id = e.run_id
         WHERE e.comment_pk = ${commentPk} AND r.prompt_version = 'lexicon-2'`
      );
      assert.equal(versions, 1);
      const fresh = await one(
        conn,
        `SELECT e.status FROM extractions e
         INNER JOIN analysis_runs r ON r.id = e.run_id
         WHERE e.comment_pk = ? AND r.prompt_version = 'lexicon-2'`,
        [commentPk]
      );
      assert.equal(fresh.status, "unconfirmed");
    } finally {
      await conn.end();
    }
  });
});

function only(hits: RuleHit[]): RuleHit {
  assert.equal(hits.length, 1);
  return hits[0]!;
}

function kinds(hits: RuleHit[]): SignalKind[] {
  return hits.map((hit) => {
    assert.equal(hit.signals.length, 1);
    return hit.signals[0]!.kind;
  });
}

function emptyHit(overrides: Partial<RuleHit> & Pick<RuleHit, "quote" | "status">): RuleHit {
  return {
    speakerRole: "commenter",
    seekingSolution: null,
    paymentSignal: null,
    intents: [],
    question: false,
    nonDemand: null,
    signals: [],
    also: [],
    covered: [],
    ...overrides,
  };
}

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
