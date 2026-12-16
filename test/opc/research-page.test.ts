import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { rmSync } from "node:fs";
import { after, describe, test } from "node:test";
import { clearCollectData } from "../../src/opc/db/clear.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { renderResearchPage, renderRulePass, renderSearchDetail } from "../../src/opc/ui/pages.js";
import { matchSearchHref, type SearchTargetIndex } from "../../src/opc/ui/read.js";
import { parseResearch } from "../../src/opc/ui/research.js";
import { startUiServer } from "../../src/opc/ui/server.js";
import type { RulePassReport } from "../../src/opc/db/analysis-repo.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("research form", () => {
  test("requires a step and keeps analyze from sending until asked", () => {
    const missing = parseResearch(new URLSearchParams("step="));
    const plan = parseResearch(new URLSearchParams("step=analyze&run=plan"));
    const run = parseResearch(new URLSearchParams("step=analyze&run=yes&limit=5"));
    const preview = parseResearch(new URLSearchParams("step=clear"));
    const wipe = parseResearch(new URLSearchParams("step=clear&confirm=yes"));
    const blank = parseResearch(new URLSearchParams("step=link&title=  &extraction=1"));
    assert.equal(missing.ok, false);
    assert.equal(plan.ok, true);
    if (plan.ok) assert.equal(plan.action.kind === "analyze" && plan.action.run, false);
    assert.equal(run.ok, true);
    if (run.ok && run.action.kind === "analyze") assert.equal(run.action.limit, 5);
    assert.equal(preview.ok && preview.action.kind === "clear" && preview.action.confirm, false);
    assert.equal(wipe.ok && wipe.action.kind === "clear" && wipe.action.confirm, true);
    assert.equal(blank.ok, false);
  });
});

describe("research page", () => {
  test("shows the four steps and runs rules without a client", async () => {
    await resetTestDatabase();
    const ui = await startUiServer(0, openDatabase);
    try {
      const page = await fetch(`${ui.url}research`);
      assert.equal(page.status, 200);
      const policy = page.headers.get("content-security-policy") ?? "";
      assert.match(policy, /default-src 'none'/);
      assert.match(policy, /script-src 'self'/);
      assert.match(policy, /form-action 'self'/);
      assert.equal(policy.includes("https:"), false);
      const html = await page.text();
      assert.match(html, /<script src="\/assets\/research\.js"><\/script>/);
      assert.equal(html.split("<script").length, 2);
      assert.equal(/<script[^>]+src="https?:/.test(html), false);
      assert.equal(html.includes(">搜索</a>"), false);
      assert.equal(/cookie/i.test(html), false);
      const bundle = await (await fetch(`${ui.url}assets/research.js`)).text();
      assert.match(bundle, /规则抽取/);
      assert.match(bundle, /模型抽取/);
      assert.match(bundle, /收成需求/);
      assert.match(bundle, /建成机会/);
      assert.match(bundle, /整理/);

      const token = await sessionToken(ui.url);
      assert.equal(html.includes(token), false);
      const origin = new URL(ui.url).origin;
      const denied = await postForm(`${ui.url}research`, { token, step: "signals" }, "https://evil.example");
      assert.equal(denied.status, 403);
      const ran = await postForm(`${ui.url}research`, { token, step: "signals" }, origin);
      assert.equal(ran.status, 303);
      assert.match(ran.location, /^\/research\?run=\d+$/);
      const shown = await fetch(new URL(ran.location, ui.url));
      assert.equal(shown.status, 200);
      const shownHtml = await shown.text();
      assert.match(shownHtml, /<script src="\/assets\/research\.js"><\/script>/);
      assert.equal(/cookie/i.test(shownHtml), false);
      const after = await (await fetch(new URL(`/api/research${new URL(ran.location, ui.url).search}`, ui.url))).json() as {
        pass: { summary: string; adoptedHeading: string; adoptedEmpty: string; discardedHeading: string };
      };
      assert.match(after.pass.summary, /笔记 0 篇、评论 0 条/);
      assert.match(after.pass.summary, /lexicon-2/);
      assert.match(after.pass.adoptedHeading, /被采用 0 条/);
      assert.match(after.pass.adoptedEmpty, /没有留下线索/);
      assert.match(after.pass.discardedHeading, /被抛弃 0 段/);
      const untitled = await postForm(`${ui.url}research`, { token, step: "link", extraction: "1" }, origin);
      assert.equal(untitled.status, 400);
      assert.match(untitled.body, /需求标题/);
    } finally {
      await ui.close();
    }
  });
});

test("clearing asks first, then deletes stored rows and keeps the schema", async () => {
  await resetTestDatabase();
  const conn = await openDatabase();
  const ui = await startUiServer(0, openDatabase);
  try {
    await conn.query("INSERT INTO keywords (`text`, created_at) VALUES ('甲醛', '2026-12-15T00:00:00.000Z')");
    await conn.query(
      "INSERT INTO analysis_runs (kind, status, started_at) VALUES ('rule_signal', 'succeeded', '2026-12-15T00:00:00.000Z')"
    );
    const page = await fetch(`${ui.url}settings`);
    const html = await page.text();
    assert.match(html, /<script src="\/assets\/research\.js"><\/script>/);
    const bundle = await (await fetch(`${ui.url}assets/research.js`)).text();
    assert.match(bundle, /清空研究数据/);
    assert.equal(bundle.includes("清空采集数据"), false);
    const token = await sessionToken(ui.url);
    assert.equal(html.includes(token), false);
    const origin = new URL(ui.url).origin;
    const asked = await postForm(`${ui.url}research`, { token, step: "clear" }, origin);
    assert.equal(asked.status, 200);
    assert.match(asked.body, /确认清空/);
    assert.match(asked.body, /不能恢复/);
    assert.equal(await countRows(conn, "keywords"), 1);

    const cleared = await postForm(`${ui.url}research`, { token, step: "clear", confirm: "yes" }, origin);
    assert.equal(cleared.status, 303);
    assert.equal(cleared.location, "/settings?done=clear");
    assert.equal(await countRows(conn, "keywords"), 1);
    assert.equal(await countRows(conn, "analysis_runs"), 0);
    assert.equal(await countRows(conn, "schema_migrations"), 1);
    const shown = await fetch(new URL("/api/settings?done=clear", ui.url));
    const notice = await shown.json() as { notice: string };
    assert.match(notice.notice, /研究数据已清空/);
  } finally {
    await ui.close();
    await conn.end();
  }
});

test("clearing still works when a newer table is absent", async () => {
  await resetTestDatabase();
  const conn = await openDatabase();
  try {
    await conn.query("DROP TABLE comment_collection_runs");
    await conn.query("DROP TABLE comment_collections");
    await conn.query("INSERT INTO keywords (`text`, created_at) VALUES ('甲醛', '2026-12-15T00:00:00.000Z')");
    await clearCollectData(conn);
    assert.equal(await countRows(conn, "keywords"), 0);
    assert.equal(await countRows(conn, "schema_migrations"), 1);
  } finally {
    await conn.end();
  }
});

test("collect clear keeps notes while research still cites them", async () => {
  await resetTestDatabase();
  const conn = await openDatabase();
  const ui = await startUiServer(0, openDatabase, undefined, "collect");
  try {
    const now = "2026-12-15T00:00:00.000Z";
    await conn.query(
      `INSERT INTO notes (platform, note_id, content_hash, raw_json, first_seen_at, last_seen_at)
       VALUES ('xhs', 'note-keep', ?, '{}', ?, ?)`,
      ["a".repeat(64), now, now]
    );
    const [run] = await conn.query<import("mysql2/promise").ResultSetHeader>(
      "INSERT INTO analysis_runs (kind, status, started_at) VALUES ('rule_signal', 'succeeded', ?)",
      [now]
    );
    const [note] = await conn.query<Array<{ id: number } & import("mysql2/promise").RowDataPacket>>(
      "SELECT id FROM notes WHERE note_id = 'note-keep'"
    );
    await conn.query(
      `INSERT INTO extractions
        (run_id, source_kind, note_pk, speaker_role, content_hash, status, origin, created_at)
       VALUES (?, 'note', ?, 'author_voice', ?, 'unconfirmed', 'rule', ?)`,
      [run.insertId, note[0]!.id, "b".repeat(64), now]
    );
    const page = await fetch(`${ui.url}settings`);
    const html = await page.text();
    assert.match(html, /清空采集数据/);
    assert.equal(html.includes(">整理</a>"), false);
    const research = await fetch(`${ui.url}research`);
    assert.equal(research.status, 404);
    const token = formToken(html);
    const origin = new URL(ui.url).origin;
    const blocked = await postForm(`${ui.url}settings`, { token, step: "clear", confirm: "yes" }, origin);
    assert.equal(blocked.status, 400);
    assert.match(blocked.body, /先清空研究数据/);
    assert.equal(await countRows(conn, "notes"), 1);

    await conn.query("DELETE FROM extractions");
    await conn.query("DELETE FROM analysis_runs");
    const cleared = await postForm(`${ui.url}settings`, { token, step: "clear", confirm: "yes" }, origin);
    assert.equal(cleared.status, 303);
    assert.equal(cleared.location, "/settings?done=clear");
    assert.equal(await countRows(conn, "notes"), 0);
    assert.equal(await countRows(conn, "schema_migrations"), 1);
  } finally {
    await ui.close();
    await conn.end();
  }
});

test("rule pass shows why a clue was kept and why a sentence was set aside", () => {
  const report: RulePassReport = {
    version: "lexicon-2",
    notes: 1,
    comments: 2,
    skipped: 1,
    rejected: 0,
    hidden: 0,
    tally: { wrote: { pain: 1, unconfirmed: 1 }, skipped: { emotion: 1 } },
    inserted: 2,
    items: [
      {
        sourceKind: "note",
        outcome: "wrote",
        role: "author_voice",
        labels: ["unconfirmed"],
        quote: "普通正文",
        quotes: ["普通正文"],
        clues: [{ label: "unconfirmed", quote: "普通正文", phrase: "", question: false }],
        extra: 0,
        question: false,
      },
      {
        sourceKind: "comment",
        outcome: "wrote",
        role: "commenter",
        labels: ["pain"],
        quote: "好痛",
        quotes: ["好痛"],
        clues: [{ label: "pain", quote: "好痛", phrase: "好痛", question: false }],
        extra: 0,
        question: false,
      },
      {
        sourceKind: "comment",
        outcome: "skipped",
        role: "commenter",
        labels: ["emotion"],
        quote: "哈哈<script>",
        quotes: ["哈哈<script>"],
        clues: [{ label: "emotion", quote: "哈哈<script>", phrase: "", question: false }],
        extra: 0,
        question: false,
      },
    ],
  };
  const html = renderRulePass(report);
  assert.match(html, /笔记 1 篇、评论 2 条/);
  assert.match(html, /被采用 1 条/);
  assert.match(html, /因为出现「好痛」，记为痛点/);
  assert.match(html, /被抛弃 2 段/);
  assert.match(html, /没有对上痛点、求助、找方案/);
  assert.match(html, /整段是夸奖或寒暄，没有需求/);
  assert.ok(html.indexOf("好痛") < html.indexOf("普通正文"));
  assert.equal(html.includes("<script>"), false);
  assert.match(html, /哈哈&lt;script&gt;/);
});

test("two clues from one source share a color and name that source", () => {
  const source = {
    sourceKind: "note" as const,
    outcome: "wrote" as const,
    role: "author_voice" as const,
    labels: ["seeking_free", "failure"],
    quote: "无偿发你",
    quotes: ["无偿发你", "没效果"],
    clues: [
      { label: "seeking_free", quote: "无偿发你", phrase: "无偿", question: false },
      { label: "failure", quote: "没效果", phrase: "没效果", question: false },
    ],
    extra: 1,
    question: false,
    href: "/searches/1#note-empty-title",
    sourceLabel: "别再乱投钱！普通人低成本获客",
  };
  const html = renderRulePass({
    version: "lexicon-2",
    notes: 1,
    comments: 0,
    inserted: 2,
    skipped: 0,
    rejected: 0,
    hidden: 0,
    tally: { wrote: {}, skipped: {} },
    items: [source],
  });
  assert.equal(html.match(/hit-pair-0/g)?.length, 2);
  assert.match(html, /同一原文/);
  assert.match(html, />别再乱投钱！普通人低成本获客</);
  assert.match(html, /href="\/searches\/1#note-empty-title"/);
});

test("a note without a title uses the first line of the body", () => {
  const html = renderSearchDetail({
    id: 1,
    kind: "keyword_search",
    target: "关键词",
    status: "succeeded",
    startedAt: "2026-12-15T00:00:00.000Z",
    stopReason: null,
    noteCount: 1,
    pageLimit: 1,
    maxNotes: 15,
    paceMs: 20000,
    commentPages: 1,
    events: [],
    notes: [
      {
        noteId: "6a042e79000000000603650f",
        title: null,
        body: "别再乱投钱！普通人低成本获客\n后面还有正文",
        webUrl: null,
        author: null,
        liked: null,
        collected: null,
        commentCount: null,
        shares: null,
      },
    ],
  });
  assert.match(html, /别再乱投钱！普通人低成本获客/);
  assert.equal(html.includes(">6a042e79000000000603650f<"), false);
  assert.match(html, /scroll-padding-top: 96px/);
});

test("research page lists the comments to send and why a demand is not ready", () => {
  const html = renderResearchPage({
    token: "t",
    board: {
      groups: [],
      singles: [{ id: 3, problem: "孩子没主意", quote: "一直不让孩子做主意", href: "/searches/4#note-child", sourceLabel: "孩子一直不让做主意" }],
    },
    demands: [],
    opportunities: [],
    ai: { ok: true, baseUrl: "https://api.deepseek.com", local: false, model: "deepseek-v4-pro", promptVersion: "extract-1" },
    aiView: {
      pending: [{ text: "这个检测仪多少钱", href: "/searches/4#note-price", sourceLabel: "检测仪到底多少钱" }],
      skipped: 1,
      results: [
        { id: 9, status: "not_a_demand", problem: null, quote: "哈哈太好看了", href: "/searches/4#note-pretty", sourceLabel: "这套配色太好看了" },
        { id: 10, status: "unconfirmed", problem: "想知道价格", quote: "多少钱", href: "/searches/4#note-price", sourceLabel: "检测仪到底多少钱" },
      ],
    },
    notice: null,
    pass: null,
  });
  assert.match(html, /可以发送 1 条/);
  assert.match(html, /这个检测仪多少钱/);
  assert.equal(html.includes("查看计划"), false);
  assert.match(html, /不是需求 1 条/);
  assert.match(html, /待确认 1 条/);
  assert.match(html, /句子各不相同/);
  assert.match(html, /孩子没主意/);
  assert.match(html, /还没有开放需求/);
  assert.match(html, /href="\/searches\/4#note-price"/);
  assert.match(html, /href="\/searches\/4#note-pretty"/);
  assert.match(html, /href="\/searches\/4#note-child"/);
  assert.match(html, />检测仪到底多少钱</);
  assert.match(html, />这套配色太好看了</);
  assert.match(html, />孩子一直不让做主意</);
  assert.equal(html.includes("搜索结果"), false);
});

test("a clipped quote links to the shorter matching note", () => {
  const index: SearchTargetIndex = {
    byNotePk: new Map(),
    byExtraction: new Map(),
    notes: [
      { href: "/searches/1#note-long", text: "前文。别再骂自己没用了。后文还有很多字" },
      { href: "/searches/2#note-short", text: "别再骂自己没用了。" },
    ],
    comments: [{ href: "/searches/3#note-comment", text: "石榴到底要不要吐籽啊" }],
  };
  assert.equal(matchSearchHref("note", "别再骂自己没用了。", index), "/searches/2#note-short");
  assert.equal(matchSearchHref("comment", "石榴到底要不要吐籽啊…", index), "/searches/3#note-comment");
  assert.equal(matchSearchHref("note", "没用", index), "/searches/2#note-short");
  assert.equal(matchSearchHref("note", "哈", index), null);
});

async function countRows(
  conn: Awaited<ReturnType<typeof openDatabase>>,
  table: "keywords" | "schema_migrations" | "analysis_runs" | "notes"
): Promise<number> {
  const [rows] = await conn.query<Array<{ n: number } & import("mysql2/promise").RowDataPacket>>(
    `SELECT COUNT(*) AS n FROM \`${table}\``
  );
  return Number(rows[0]?.n ?? 0);
}

function formToken(html: string): string {
  const match = /name="token" value="([^"]+)"/.exec(html);
  assert.ok(match);
  return match[1]!;
}

async function sessionToken(url: string): Promise<string> {
  const response = await fetch(new URL("/api/session", url));
  assert.equal(response.status, 200);
  const body = await response.json() as { token?: string };
  assert.equal(typeof body.token, "string");
  return body.token!;
}

function postForm(
  url: string,
  fields: Record<string, string>,
  origin: string
): Promise<{ status: number; location: string; body: string }> {
  const body = new URLSearchParams(fields).toString();
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          origin,
          "content-type": "application/x-www-form-urlencoded",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            location: String(res.headers.location ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}
