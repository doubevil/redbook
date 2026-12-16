import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { Command } from "commander";
import type { Connection, ResultSetHeader } from "mysql2/promise";
import { runCollect, type CollectClient, type CollectRequest } from "../../src/opc/collect/collector.js";
import { DIMENSIONS, DIMENSION_LABELS, createOpportunity } from "../../src/opc/analysis/opportunity.js";
import type { NoteStat, StatsReport } from "../../src/opc/analysis/stats.js";
import { contentHash } from "../../src/opc/collect/hash.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { registerOpcCommands } from "../../src/opc/register.js";
import { publicWebUrl, renderNotePage, renderOpportunityPage, renderOverview, renderSearchForm, safeUrl, scrubUrls } from "../../src/opc/ui/pages.js";
import { heatText, labelBatchStatus, labelOperation } from "../../src/opc/ui/research-labels.js";
import { startUiServer } from "../../src/opc/ui/server.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const SEEN = "2026-12-13T00:00:00.000Z";
const TOKEN = "xsec-TOKEN-VALUE";
const RAW = "RAWJSON-SENTINEL";
const BODY = "出租屋有味道";

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("research pages", () => {
  test("heat stays unknown, markup is escaped, and a short score list has no average", () => {
    assert.equal(safeUrl("javascript:alert(1)"), null);
    assert.equal(safeUrl("https://www.xiaohongshu.com/explore/note-a"), "https://www.xiaohongshu.com/explore/note-a");
    assert.equal(
      scrubUrls("https://www.xiaohongshu.com/explore/note-b?xsec_token=SECRET"),
      "/explore/note-b"
    );
    assert.equal(
      publicWebUrl("https://www.xiaohongshu.com/explore/note-b?xsec_token=SECRET&xsec_source=pc_search&other=drop"),
      "https://www.xiaohongshu.com/explore/note-b?xsec_token=SECRET&xsec_source=pc_search"
    );
    assert.equal(publicWebUrl("javascript:alert(1)"), null);
    const form = renderSearchForm("token");
    assert.match(form, /value="1"/);
    assert.match(form, /value="15"/);
    assert.match(form, /value="20000"/);
    assert.match(form, /可填 1–3/);
    assert.match(form, /可填 10000–120000/);
    assert.match(form, /name="comments"[^>]*checked/);
    assert.match(form, /短于 10 秒容易出现验证/);
    const html = renderOverview(sampleReport(), [
      { noteId: "note-hot", title: "<script>alert(1)</script>", body: null, webUrl: "javascript:alert(1)" },
    ]);
    assert.equal(html.includes("<script>"), false);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /需求信号/);
    assert.match(html, /热度/);
    assert.match(html, /未知/);
    assert.match(html, /99/);
    assert.match(html, /甲醛/);
    const note = renderNotePage(
      { noteId: "note-hot", title: "热帖", body: null, webUrl: "javascript:alert(1)" },
      sampleReport().notes[0]!
    );
    assert.equal(note.includes('href="javascript:'), false);
    assert.match(note, /没有网页链接/);
    const opportunity = renderOpportunityPage(
      {
        id: 1,
        demandId: 1,
        title: "检测",
        status: "researching",
        summary: null,
        dimensions: DIMENSIONS.map((dimension, index) => ({
          dimension,
          label: DIMENSION_LABELS[dimension],
          adopted: { score: index < 3 ? 1 : null, origin: index < 3 ? "human" : null, rationale: index < 3 ? "填写" : null },
          objective: null,
          model: null,
          history: [],
        })),
        validations: [],
      },
      "甲醛"
    );
    assert.match(opportunity, /材料不足/);
    assert.equal(opportunity.includes("平均"), false);
  });

  test("the ui command stays on localhost and does not take a cookie string", () => {
    const program = new Command();
    program.exitOverride();
    registerOpcCommands(program, {
      getClient: async () => {
        throw new Error("ui must not open a client");
      },
    });
    const opc = program.commands.find((command) => command.name() === "opc");
    const collectUi = opc?.commands.find((command) => command.name() === "collect-ui");
    const researchUi = opc?.commands.find((command) => command.name() === "research-ui");
    assert.ok(collectUi);
    assert.ok(researchUi);
    const help = collectUi.helpInformation();
    assert.match(help, /--cookie-source/);
    assert.match(help, /--chrome-profile/);
    assert.match(help, /--platform/);
    assert.match(help, /--global/);
    assert.equal(help.includes("--cookie-string"), false);
    const researchHelp = researchUi.helpInformation();
    assert.equal(researchHelp.includes("--cookie-source"), false);
    assert.equal(researchHelp.includes("--cookie-string"), false);
    for (const file of ["pages.ts", "read.ts", "server.ts"]) {
      const source = readFileSync(join(process.cwd(), "src/opc/ui", file), "utf8");
      assert.equal(source.includes("xsec_token"), false, file);
      assert.equal(source.includes("raw_json"), false, file);
      assert.equal(source.includes("INSERT"), false, file);
      assert.equal(source.includes("UPDATE"), false, file);
      assert.equal(source.includes("DELETE"), false, file);
      assert.equal(source.includes("cookies"), false, file);
    }
  });

  test("a bad port is rejected before the server starts", async () => {
    const zero = await invoke(["opc", "collect-ui", "--port", "0"]);
    assert.equal(zero.code, 1);
    assert.match(zero.stderr, /--port/);
    const huge = await invoke(["opc", "research-ui", "--port", "70000"]);
    assert.equal(huge.code, 1);
    assert.match(huge.stderr, /65535/);
    assert.equal(zero.stderr.includes("ui must not open a client"), false);
  });
});

describe("local server", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  test("pages show the research record and hide tokens", async () => {
    const conn = await openDatabase();
    let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
    try {
      await seed(conn);
      ui = await startUiServer(0, openDatabase);
      assert.match(ui.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);

      const home = await fetch(ui.url);
      assert.equal(home.status, 200);
      const policy = home.headers.get("content-security-policy") ?? "";
      assert.match(policy, /default-src 'none'/);
      assert.match(policy, /script-src 'self'/);
      assert.match(policy, /form-action 'self'/);
      assert.equal(policy.includes("https:"), false);
      assert.equal(home.headers.get("referrer-policy"), "same-origin");
      const homeHtml = await home.text();
      assert.match(homeHtml, /<script src="\/assets\/research\.js"><\/script>/);
      assert.equal(homeHtml.split("<script").length, 2);
      assert.equal(homeHtml.includes(TOKEN), false);
      assert.equal(homeHtml.includes(RAW), false);
      assert.equal(homeHtml.includes("出租屋有味道"), false);
      const bundle = await (await fetch(`${ui.url}assets/research.js`)).text();
      assert.match(bundle, /本机只读/);
      assert.match(bundle, /未知/);
      assert.match(bundle, /评论证据/);

      const overviewResponse = await fetch(`${ui.url}api/overview`);
      assert.match(overviewResponse.headers.get("content-type") ?? "", /application\/json/);
      const overview = await overviewResponse.json() as {
        notes: Array<{ heat: { liked: number | null } }>;
        demands: Array<{ commentEvidence: number }>;
      };
      assert.equal(overview.notes[0]?.heat.liked, null);
      assert.equal(heatText(overview.notes[0]?.heat.liked), "未知");
      assert.ok(overview.demands.some((demand) => demand.commentEvidence >= 1));
      assert.equal(JSON.stringify(overview).includes(TOKEN), false);
      assert.equal(JSON.stringify(overview).includes(RAW), false);

      const demand = await fetch(`${ui.url}demands/1`);
      assert.equal(demand.status, 200);
      const demandJson = await (await fetch(`${ui.url}api/demands/1`)).json() as { evidence: unknown };
      const demandText = JSON.stringify(demandJson);
      assert.match(demandText, /这个检测多少钱/);
      assert.match(demandText, /https:\/\/www\.xiaohongshu\.com\/explore\/note-a/);
      assert.equal(demandText.includes(TOKEN), false);

      const note = await fetch(`${ui.url}notes/note-a`);
      assert.equal(note.status, 200);
      const noteJson = await (await fetch(`${ui.url}api/notes/note-a`)).json() as {
        body: string;
        webUrl: string;
        stat: { heat: { liked: number | null } };
      };
      assert.match(noteJson.body, /出租屋有味道/);
      assert.equal(noteJson.stat.heat.liked, null);
      assert.match(noteJson.webUrl, /https:\/\/www\.xiaohongshu\.com\/explore\/note-a/);
      assert.equal(JSON.stringify(noteJson).includes(TOKEN), false);
      assert.equal(JSON.stringify(noteJson).includes(RAW), false);

      const list = await fetch(`${ui.url}opportunities`);
      assert.equal(list.status, 200);
      const listJson = await (await fetch(`${ui.url}api/opportunities`)).json() as { items: Array<{ summaryText: string }> };
      assert.match(JSON.stringify(listJson), /材料不足/);
      assert.equal(JSON.stringify(listJson).includes("平均"), false);

      const opportunity = await fetch(`${ui.url}opportunities/1`);
      assert.equal(opportunity.status, 200);
      const opportunityJson = await (await fetch(`${ui.url}api/opportunities/1`)).json() as { summaryText: string; view: { dimensions: Array<{ label: string }> } };
      assert.ok(opportunityJson.view.dimensions.some((dimension) => dimension.label === "需求真实性"));
      assert.match(opportunityJson.summaryText, /材料不足/);
      assert.equal(opportunityJson.summaryText.includes("平均"), false);

      const missing = await fetch(`${ui.url}missing`);
      assert.equal(missing.status, 404);
      const absent = await fetch(`${ui.url}demands/99`);
      assert.equal(absent.status, 404);
      const posted = await fetch(ui.url, { method: "POST" });
      assert.equal(posted.status, 405);
      assert.match(await posted.text(), /只接受读取/);
    } finally {
      await ui?.close();
      await conn.end();
    }
  });

  test("search pages show status, events, and this batch's notes", async () => {
    const conn = await openDatabase();
    let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
    try {
      const ids = await seedSearches(conn);
      ui = await startUiServer(0, openDatabase);
      const list = await fetch(`${ui.url}searches`);
      assert.equal(list.status, 200);
      assert.match(list.headers.get("content-security-policy") ?? "", /script-src 'self'/);
      const listHtml = await list.text();
      assert.equal(listHtml.includes(TOKEN), false);
      assert.equal(listHtml.includes(RAW), false);
      const listJson = await (await fetch(`${ui.url}api/searches`)).json() as {
        items: Array<{ status: string; target: string; stopReason: string | null }>;
      };
      assert.ok(listJson.items.some((item) => item.status === "running" && item.target === "甲醛"));
      assert.equal(labelBatchStatus("running"), "进行中");
      assert.equal(labelBatchStatus("stopped"), "已停止");
      assert.equal(labelOperation("search"), "搜索");
      assert.equal(labelOperation("read_note"), "读笔记");
      assert.ok(listJson.items.some((item) => item.status === "stopped" && item.stopReason === "需要验证"));
      assert.equal(JSON.stringify(listJson).includes(TOKEN), false);
      assert.equal(JSON.stringify(listJson).includes(RAW), false);

      const running = await fetch(`${ui.url}searches/${ids.runningId}`);
      assert.equal(running.status, 200);
      const detail = await (await fetch(`${ui.url}api/searches/${ids.runningId}`)).json() as {
        status: string;
        events: Array<{ operation: string; requestKey: string | null; errorMessage: string | null }>;
        notes: Array<{ noteId: string; title: string | null; webUrl: string | null; liked: number | null; collected: number | null }>;
      };
      assert.equal(detail.status, "running");
      const searchAt = detail.events.findIndex((event) => event.operation === "search");
      const readAt = detail.events.findIndex((event) => event.operation === "read_note");
      assert.ok(searchAt >= 0 && searchAt < readAt);
      assert.equal(detail.events[searchAt]?.requestKey, "/explore/note-b");
      assert.match(detail.events[readAt]?.errorMessage ?? "", /\/explore\/note-b/);
      const hot = detail.notes.find((note) => note.noteId === "note-b");
      const bare = detail.notes.find((note) => note.noteId === "note-c");
      assert.equal(hot?.title, "<甲醛>");
      assert.equal(hot?.liked, 4);
      assert.equal(hot?.collected, null);
      assert.match(hot?.webUrl ?? "", /https:\/\/www\.xiaohongshu\.com\/explore\/note-b\?xsec_token=xsec-TOKEN-VALUE/);
      assert.equal(bare?.webUrl, null);
      assert.equal(detail.notes.some((note) => note.liked === 77), false);
      const withoutUrls = JSON.stringify(detail).replace(/"webUrl":"[^"]*"/g, "");
      assert.equal(withoutUrls.includes(TOKEN), false);
      assert.equal(JSON.stringify(detail).includes(RAW), false);
      assert.equal(JSON.stringify(detail).includes("javascript:"), false);

      const stopped = await fetch(`${ui.url}searches/${ids.stoppedId}`);
      assert.equal(stopped.status, 200);
      const stoppedJson = await (await fetch(`${ui.url}api/searches/${ids.stoppedId}`)).json() as {
        status: string;
        stopReason: string | null;
        notes: unknown[];
      };
      assert.equal(stoppedJson.status, "stopped");
      assert.equal(stoppedJson.stopReason, "需要验证");
      assert.equal(stoppedJson.notes.length, 0);
      assert.equal(JSON.stringify(stoppedJson).includes(TOKEN), false);

      const form = await fetch(`${ui.url}searches/new`);
      assert.equal(form.status, 404);
      const posted = await fetch(`${ui.url}searches`, { method: "POST" });
      assert.equal(posted.status, 405);
    } finally {
      await ui?.close();
      await conn.end();
    }
  });

  test("a search form rejects a bad submission without calling the client", async () => {
    let calls = 0;
    const ui = await startUiServer(
        0,
        openDatabase,
        {
          getClient: async () => {
            calls += 1;
            throw new Error("client should stay closed");
          },
        },
        "collect"
      );
    try {
      const origin = new URL(ui.url).origin;
      const form = await fetch(`${ui.url}searches/new`);
      assert.equal(form.status, 200);
      assert.match(form.headers.get("content-security-policy") ?? "", /form-action 'self'/);
      const formHtml = await form.text();
      assert.equal(/cookie/i.test(formHtml), false);
      const token = formToken(formHtml);
      const rejected = [
        await postForm(`${ui.url}searches`, { token, kind: "keyword_search", target: "   " }, origin),
        await postForm(`${ui.url}searches`, { token, keyword: "甲", topic: "乙" }, origin),
        await postForm(`${ui.url}searches`, { token, kind: "keyword_search", target: "甲醛", pages: "-1" }, origin),
        await postForm(`${ui.url}searches`, { token, kind: "keyword_search", target: "甲醛" }, "https://evil.example"),
        await postForm(`${ui.url}searches`, { token: "nope", kind: "keyword_search", target: "甲醛" }, origin),
      ];
      assert.deepEqual(
        rejected.map((item) => item.status),
        [400, 400, 400, 403, 403]
      );
      assert.equal(calls, 0);
      const list = await fetch(`${ui.url}searches`);
      assert.match(await list.text(), /无/);
    } finally {
      await ui.close();
    }
  });

  test("a failed login is reported without the client error and does not stick", async () => {
    const ui = await startUiServer(
      0,
      openDatabase,
      {
        getClient: async () => {
          throw new Error("cookie SESSION-SECRET-VALUE");
        },
      },
      "collect"
    );
    try {
      const origin = new URL(ui.url).origin;
      const token = formToken(await (await fetch(`${ui.url}searches/new`)).text());
      const fields = { token, kind: "keyword_search", target: "甲醛" };
      const first = await postForm(`${ui.url}searches`, fields, origin);
      const second = await postForm(`${ui.url}searches`, fields, origin);
      assert.equal(first.status, 400);
      assert.equal(second.status, 400);
      assert.match(first.body, /无法读取本机登录状态/);
      assert.equal(first.body.includes("SESSION-SECRET-VALUE"), false);
      assert.equal(/cookie/i.test(first.body), false);
      const list = await fetch(`${ui.url}searches`);
      assert.match(await list.text(), /无/);
    } finally {
      await ui.close();
    }
  });

  test("submitting a search opens its running page and a second post waits", async () => {
    let searches = 0;
    let clients = 0;
    let captured: CollectRequest | undefined;
    let release = () => {};
    let opened = false;
    const gate = new Promise<void>((resolve) => {
      release = () => {
        if (opened) return;
        opened = true;
        resolve();
      };
    });
    let finished = Promise.resolve();
    const ui = await startUiServer(
      0,
      openDatabase,
      {
        getClient: async () => {
          clients += 1;
          return idleClient(async () => {
            searches += 1;
            await gate;
            return { items: [] };
          });
        },
      runCollect: async (deps, request) => {
        captured = request;
        const pending = runCollect({ ...deps, sleep: async () => { throw new Error("paced"); } }, request);
        finished = pending.then(() => undefined, () => undefined);
        return pending;
      },
    },
      "collect"
    );
    try {
      const origin = new URL(ui.url).origin;
      const token = formToken(await (await fetch(`${ui.url}searches/new`)).text());
      const posted = await postForm(
        `${ui.url}searches`,
        { token, kind: "keyword_search", target: "甲醛", pages: "", max_notes: "", pace_ms: "" },
        origin
      );
      assert.equal(posted.status, 303);
      assert.match(posted.location, /^\/searches\/[1-9]\d*$/);
      assert.equal(/cookie/i.test(posted.body), false);
      assert.ok(captured);
      assert.equal(captured.comments, false);
      assert.equal("pageLimit" in captured, false);
      assert.equal("maxNotes" in captured, false);
      assert.equal("paceMs" in captured, false);
      const detail = await fetch(new URL(posted.location, ui.url));
      const runningHtml = await detail.text();
      assert.match(runningHtml, /进行中/);
      assert.match(runningHtml, /http-equiv="refresh" content="3"/);
      const again = await postForm(`${ui.url}searches`, { token, kind: "keyword_search", target: "另一个" }, origin);
      assert.equal(again.status, 409);
      assert.match(again.body, /已有搜索在进行/);
      assert.equal(searches, 1);
      assert.equal(clients, 1);
      release();
      await finished;
      const done = await fetch(new URL(posted.location, ui.url));
      const doneHtml = await done.text();
      assert.match(doneHtml, /完成/);
      assert.match(doneHtml, /这次没有入库笔记/);
      assert.equal(doneHtml.includes('http-equiv="refresh"'), false);
      assert.equal(searches, 1);
    } finally {
      release();
      await finished;
      await ui.close();
    }
  });
});

function sampleReport(): StatsReport {
  const counts = {
    commenterProblems: 2,
    authorProblems: 0,
    paymentSignals: 2,
    seekingYes: 2,
    seekingNo: 0,
    seekingUnknown: 0,
    skippedComments: 1,
    rejected: 0,
    stale: 0,
  };
  const hot: NoteStat = {
    ...counts,
    commenterProblems: 0,
    paymentSignals: 0,
    noteId: "note-hot",
    time: SEEN,
    timeBasis: "first_seen_at",
    heat: { liked: 99, collected: null, commentCount: 1, shares: 0 },
    trend: "样本不足",
  };
  return {
    keywords: [
      {
        ...counts,
        keywordId: 2,
        keyword: "租房 <script>",
        noteCount: 1,
        heat: { liked: null, collected: null, commentCount: null, shares: null },
        trend: "样本不足",
      },
    ],
    notes: [hot],
    demands: [{ demandId: 1, title: "甲醛", commentEvidence: 2 }],
    unmerged: [{ problem: "甲醛超标", extractionIds: [2, 4] }],
    summary: { ...counts, demandsWithBoth: 0, distinctNotes: 1 },
  };
}

async function seed(conn: Connection): Promise<void> {
  const [run] = await conn.query<ResultSetHeader>(
    `INSERT INTO analysis_runs (kind, status, item_count, started_at) VALUES ('rule_signal', 'succeeded', 0, ?)`,
    [SEEN]
  );
  const noteHash = contentHash(["note-a", BODY]);
  const commentHash = contentHash(["这个检测多少钱"]);
  const [note] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, title, body, web_url, xsec_token, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', 'note-a', ?, ?, 'https://www.xiaohongshu.com/explore/note-a', ?, ?, ?, ?, ?)`,
    ["<script>alert(1)</script>", BODY, TOKEN, noteHash, RAW, SEEN, SEEN]
  );
  const [comment] = await conn.query<ResultSetHeader>(
    `INSERT INTO comments
       (platform, comment_id, note_id, content, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', 'c-a', ?, '这个检测多少钱', ?, ?, ?, ?)`,
    [note.insertId, commentHash, RAW, SEEN, SEEN]
  );
  const [extraction] = await conn.query<ResultSetHeader>(
    `INSERT INTO extractions (
       run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
       problem, quote, payment_signal, status, origin, created_at
     ) VALUES (?, 'comment', ?, ?, 'commenter', ?, '想知道价格', '这个检测多少钱', 'seeking_paid', 'confirmed', 'rule', ?)`,
    [run.insertId, note.insertId, comment.insertId, commentHash, SEEN]
  );
  const [demand] = await conn.query<ResultSetHeader>(
    `INSERT INTO demands (title, statement, domain, status, merged_into_id, created_at, updated_at)
     VALUES ('甲醛检测', '想知道检测价格', '居住', 'open', NULL, ?, ?)`,
    [SEEN, SEEN]
  );
  await conn.query(
    `INSERT INTO demand_evidence (demand_id, extraction_id, linked_by, created_at) VALUES (?, ?, 'human', ?)`,
    [demand.insertId, extraction.insertId, SEEN]
  );
  await createOpportunity(conn, { demandId: demand.insertId, title: "上门检测", now: () => SEEN });
}

async function seedSearches(conn: Connection): Promise<{ runningId: number; stoppedId: number }> {
  const secretUrl = `https://www.xiaohongshu.com/explore/note-b?xsec_token=${TOKEN}`;
  const [running] = await conn.query<ResultSetHeader>(
    `INSERT INTO collect_batches
       (label, status, pace_ms, max_notes, comment_pages, with_author, started_at, created_at)
     VALUES (?, 'running', 20000, 15, 0, 0, ?, ?)`,
    [secretUrl, SEEN, SEEN]
  );
  const [keyword] = await conn.query<ResultSetHeader>(
    `INSERT INTO keywords (\`text\`, created_at) VALUES ('甲醛', ?)`,
    [SEEN]
  );
  const [task] = await conn.query<ResultSetHeader>(
    `INSERT INTO collect_tasks
       (batch_id, kind, keyword_id, target_key, page_limit, status, created_at)
     VALUES (?, 'keyword_search', ?, '甲醛', 1, 'running', ?)`,
    [running.insertId, keyword.insertId, SEEN]
  );
  await conn.query(
    `INSERT INTO collect_events
       (batch_id, task_id, operation, status, request_key, error_message, collected_at)
     VALUES (?, ?, 'search', 'ok', ?, NULL, ?),
            (?, ?, 'read_note', 'error', 'note-b', ?, ?)`,
    [running.insertId, task.insertId, secretUrl, SEEN, running.insertId, task.insertId, `see ${secretUrl}`, "2026-12-13T00:00:02.000Z"]
  );
  const [author] = await conn.query<ResultSetHeader>(
    `INSERT INTO authors (platform, user_id, nickname, first_seen_at, last_seen_at)
     VALUES ('xhs', 'user-1', '检测员', ?, ?)`,
    [SEEN, SEEN]
  );
  const noteHash = contentHash(["note-b", "正文"]);
  const [note] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, author_id, title, body, web_url, xsec_token, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', 'note-b', ?, '<甲醛>', '正文', ?, ?, ?, ?, ?, ?)`,
    [author.insertId, secretUrl, TOKEN, noteHash, RAW, SEEN, SEEN]
  );
  const bareHash = contentHash(["note-c"]);
  const [bare] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes
       (platform, note_id, title, web_url, content_hash, raw_json, first_seen_at, last_seen_at)
     VALUES ('xhs', 'note-c', '无链接', 'javascript:alert(1)', ?, ?, ?, ?)`,
    [bareHash, RAW, SEEN, SEEN]
  );
  await conn.query(
    `INSERT INTO note_metrics (note_id, batch_id, liked_count, collected_count, comment_count, share_count, collected_at)
     VALUES (?, ?, 4, NULL, NULL, NULL, ?), (?, ?, NULL, NULL, NULL, NULL, ?)`,
    [note.insertId, running.insertId, SEEN, bare.insertId, running.insertId, SEEN]
  );
  const [other] = await conn.query<ResultSetHeader>(
    `INSERT INTO collect_batches
       (label, status, pace_ms, max_notes, comment_pages, with_author, started_at, finished_at, created_at)
     VALUES ('其他', 'succeeded', 20000, 15, 0, 0, ?, ?, ?)`,
    [SEEN, SEEN, SEEN]
  );
  await conn.query(
    `INSERT INTO note_metrics (note_id, batch_id, liked_count, collected_at) VALUES (?, ?, 77, ?)`,
    [note.insertId, other.insertId, SEEN]
  );
  const [stopped] = await conn.query<ResultSetHeader>(
    `INSERT INTO collect_batches
       (label, status, pace_ms, max_notes, comment_pages, with_author, started_at, finished_at, stop_reason, created_at)
     VALUES (?, 'stopped', 20000, 15, 0, 0, ?, ?, '需要验证', ?)`,
    [secretUrl, SEEN, SEEN, SEEN]
  );
  await conn.query(
    `INSERT INTO collect_tasks (batch_id, kind, target_key, page_limit, status, created_at)
     VALUES (?, 'note', 'note-z', 1, 'stopped', ?)`,
    [stopped.insertId, SEEN]
  );
  return { runningId: running.insertId, stoppedId: stopped.insertId };
}

function idleClient(searchNotes: CollectClient["searchNotes"]): CollectClient {
  return {
    platformId: "xhs",
    searchNotes,
    async getNoteById() {
      return {};
    },
    async getNoteFromHtml() {
      return {};
    },
    async getComments() {
      return {};
    },
    async getUserInfo() {
      return {};
    },
    async getUserNotes() {
      return { notes: [] };
    },
  };
}

function formToken(html: string): string {
  const match = /name="token" value="([^"]+)"/.exec(html);
  assert.ok(match);
  return match[1]!;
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
        path: `${target.pathname}${target.search}`,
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
          const location = res.headers.location;
          resolve({
            status: res.statusCode ?? 0,
            location: Array.isArray(location) ? (location[0] ?? "") : (location ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.setTimeout(2000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(body);
  });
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
        throw new Error("ui must not open a client");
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
