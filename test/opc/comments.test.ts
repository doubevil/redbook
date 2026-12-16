import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, beforeEach, describe, test } from "node:test";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { NeedVerifyError, XhsApiError } from "../../src/lib/client.js";
import { extensionDecision } from "../../src/opc/collect/comment-policy.js";
import {
  collectNoteComments,
  retryCommentCollection,
  type CommentPageClient,
} from "../../src/opc/collect/comments.js";
import { runCollect, type CollectClient } from "../../src/opc/collect/collector.js";
import { reviewExtraction } from "../../src/opc/analysis/extract.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { startUiServer } from "../../src/opc/ui/server.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const NOW = "2026-12-15T00:00:00.000Z";

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("comment collection policy", () => {
  test("a like count and a bare comment do not suggest a wider sample", () => {
    const decision = extensionDecision([
      { authorUserId: "u1", content: "哈哈" },
      { authorUserId: "u2", content: "好看" },
    ]);
    assert.equal(decision.suggest, false);
    assert.deepEqual(decision.reasons, []);
  });

  test("one person's repeated help request is one signal, not many users", () => {
    const decision = extensionDecision([
      { authorUserId: "u1", content: "怎么办" },
      { authorUserId: "u1", content: "真的怎么办" },
    ]);
    assert.equal(decision.suggest, true);
    assert.equal(decision.reasons.includes("help"), true);
    assert.equal(decision.reasons.includes("multi_user"), false);
  });

  test("two people asking the same thing are recorded as more than one user", () => {
    const decision = extensionDecision([
      { authorUserId: "u1", content: "怎么办" },
      { authorUserId: "u2", content: "怎么办" },
    ]);
    assert.equal(decision.reasons.includes("multi_user"), true);
  });
});

describe("comment collection", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  test("basic mode stores one accessible page and marks it complete only when the platform says so", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "你好")], false));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const result = await run(conn, fake, { notePk, mode: "basic", reason: "basic_collection" });
      assert.equal(result.status, "completed");
      assert.equal(fake.calls.length, 1);
      assert.equal(fake.replyCalls.length, 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comments"), 1);
      const state = await one(conn, "SELECT collection_status, collection_mode, collection_reason FROM comment_collections");
      assert.equal(state.collection_status, "completed");
      assert.equal(state.collection_mode, "basic");
      assert.equal(state.collection_reason, "basic_collection");
    } finally {
      await conn.end();
    }
  });

  test("extended mode continues from the cursor left by basic", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "怎么办", "u1")], true, "p2"));
    fake.pages.push(page([comment("c2", "同问多少钱", "u2")], false));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const basic = await run(conn, fake, { notePk, mode: "basic", reason: "basic_collection", autoExtend: false });
      assert.equal(basic.status, "partial");
      assert.equal(basic.suggestExtended, true);
      const extended = await run(conn, fake, { notePk, mode: "extended", reason: "manual_selection" });
      assert.equal(extended.status, "completed");
      assert.deepEqual(fake.calls.map((call) => call.cursor), ["", "p2"]);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comments"), 2);
      const reasons = await list(conn, "SELECT collection_reason FROM comment_collection_runs ORDER BY id");
      assert.deepEqual(reasons.map((row) => row.collection_reason), ["basic_collection", "manual_selection"]);
    } finally {
      await conn.end();
    }
  });

  test("deep mode stops at the requested comment limit and stays partial", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "甲"), comment("c2", "乙"), comment("c3", "丙")], true, "more"));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const result = await run(conn, fake, {
        notePk,
        mode: "deep",
        reason: "manual_selection",
        maxComments: 2,
      });
      assert.equal(result.status, "partial");
      assert.notEqual(result.status, "completed");
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comments"), 2);
      const state = await one(conn, "SELECT has_more, last_cursor FROM comment_collections");
      assert.equal(Number(state.has_more), 1);
      assert.equal(state.last_cursor, "");
    } finally {
      await conn.end();
    }
  });

  test("collecting the same page twice does not insert the comment again", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "你好")], false));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      await run(conn, fake, { notePk, mode: "basic", reason: "basic_collection" });
      fake.pages.push(page([comment("c1", "你好")], false));
      const again = await run(conn, fake, { notePk, mode: "basic", reason: "basic_collection" });
      assert.equal(again.newCount, 0);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comments"), 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comment_collection_runs"), 2);
    } finally {
      await conn.end();
    }
  });

  test("a request error is stored as failed and keeps the error", async () => {
    const fake = new Fake();
    fake.pages.push(new Error("comment endpoint unavailable"));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const result = await run(conn, fake, { notePk, mode: "basic", reason: "basic_collection" });
      assert.equal(result.status, "failed");
      const state = await one(conn, "SELECT collection_status, error_message FROM comment_collections");
      assert.equal(state.collection_status, "failed");
      assert.match(String(state.error_message), /unavailable/);
    } finally {
      await conn.end();
    }
  });

  test("an access block stops the task and a retry resumes at the saved cursor", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "你好")], true, "next"));
    fake.pages.push(new NeedVerifyError("captcha", "uuid-1"));
    fake.pages.push(page([comment("c2", "后来的")], false));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const stopped = await run(conn, fake, { notePk, mode: "deep", reason: "manual_selection", maxPages: 3 });
      assert.equal(stopped.status, "interrupted");
      assert.equal(fake.calls.length, 2);
      const state = await one(conn, "SELECT collection_status, last_cursor, error_message FROM comment_collections");
      assert.equal(state.collection_status, "interrupted");
      assert.equal(state.last_cursor, "next");
      assert.match(String(state.error_message), /captcha/);

      const resumed = await retryCommentCollection(
        deps(conn, fake),
        { notePk, noteId: "note-1", xsecToken: "tok" }
      );
      assert.equal(resumed.status, "completed");
      assert.equal(fake.calls[2]?.cursor, "next");
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comments"), 2);
      assert.equal(fake.calls.length, 3);
    } finally {
      await conn.end();
    }
  });

  test("rate limiting stops before later pages", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "你好")], true, "next"));
    fake.pages.push(new XhsApiError("IP blocked by XHS", 300012));
    fake.pages.push(page([comment("c2", "不该请求")], false));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const result = await run(conn, fake, { notePk, mode: "deep", reason: "opportunity_research", maxPages: 3 });
      assert.equal(result.status, "interrupted");
      assert.equal(fake.calls.length, 2);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comments"), 1);
    } finally {
      await conn.end();
    }
  });

  test("no demand signal does not auto-extend, even when more comments exist", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "哈哈", "u1", 99999)], true, "p2"));
    fake.pages.push(page([comment("c2", "下一页")], false));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const result = await run(conn, fake, {
        notePk,
        mode: "basic",
        reason: "basic_collection",
        autoExtend: true,
        availableCount: 8000,
      });
      assert.equal(result.suggestExtended, false);
      assert.equal(fake.calls.length, 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comment_collection_runs"), 1);
    } finally {
      await conn.end();
    }
  });

  test("a demand signal records an extension suggestion and waits unless auto-extend is on", async () => {
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const manual = new Fake();
      manual.pages.push(page([comment("c1", "这个怎么解决", "u1")], true, "p2"));
      manual.pages.push(page([comment("c2", "下一页")], false));
      const suggested = await run(conn, manual, { notePk, mode: "basic", reason: "basic_collection", autoExtend: false });
      assert.equal(suggested.suggestExtended, true);
      assert.match(suggested.suggestReason ?? "", /help/);
      assert.equal(manual.calls.length, 1);

      const auto = new Fake();
      auto.pages.push(page([comment("c3", "这个怎么解决", "u1")], true, "p2"));
      auto.pages.push(page([comment("c4", "下一页")], false));
      const secondPk = await seedNote(conn, "note-2");
      const followed = await run(conn, auto, {
        notePk: secondPk,
        noteId: "note-2",
        mode: "basic",
        reason: "basic_collection",
        autoExtend: true,
      });
      assert.equal(followed.status, "completed");
      assert.deepEqual(auto.calls.map((call) => call.cursor), ["", "p2"]);
      const [reasons] = await conn.query<RowDataPacket[]>(
        "SELECT collection_reason FROM comment_collection_runs WHERE note_id = ? ORDER BY id",
        [secondPk]
      );
      assert.deepEqual(reasons.map((row) => row.collection_reason), ["basic_collection", "demand_signal"]);
    } finally {
      await conn.end();
    }
  });

  test("a person can request deep collection without a demand signal", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "路过")], false));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const result = await run(conn, fake, { notePk, mode: "deep", reason: "manual_selection" });
      assert.equal(result.status, "completed");
      assert.equal(result.suggestExtended, false);
      const state = await one(conn, "SELECT collection_mode, collection_reason FROM comment_collections");
      assert.equal(state.collection_mode, "deep");
      assert.equal(state.collection_reason, "manual_selection");
    } finally {
      await conn.end();
    }
  });

  test("reply parent ids are kept for inline replies and for a later reply page", async () => {
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const basic = new Fake();
      basic.pages.push(
        page(
          [
            {
              id: "root",
              content: "怎么办",
              sub_comment_count: 2,
              user_info: { user_id: "u1", nickname: "甲" },
              sub_comments: [{ id: "child", content: "回复一下", user_info: { user_id: "u2", nickname: "乙" } }],
            },
          ],
          false
        )
      );
      await run(conn, basic, { notePk, mode: "basic", reason: "basic_collection" });
      assert.equal(basic.replyCalls.length, 0);
      const child = await one(conn, "SELECT parent_platform_comment_id AS parent_id FROM comments WHERE comment_id = 'child'");
      assert.equal(child.parent_id, "root");

      const extended = new Fake();
      extended.replies.set("root", [page([comment("child-2", "我买了也不好用", "u3")], false)]);
      await run(conn, extended, { notePk, mode: "extended", reason: "manual_selection" });
      assert.deepEqual(extended.replyCalls, ["root"]);
      const fetched = await one(
        conn,
        "SELECT parent_platform_comment_id AS parent_id FROM comments WHERE comment_id = 'child-2'"
      );
      assert.equal(fetched.parent_id, "root");
    } finally {
      await conn.end();
    }
  });

  test("collecting again does not replace a human review", async () => {
    const fake = new Fake();
    fake.pages.push(page([comment("c1", "怎么办")], false));
    fake.pages.push(page([comment("c1", "怎么办")], false));
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      await run(conn, fake, { notePk, mode: "basic", reason: "basic_collection" });
      const extraction = await one(conn, "SELECT id, status FROM extractions WHERE origin = 'rule'");
      const extractionId = Number(extraction.id);
      await reviewExtraction(conn, { extractionId, action: "confirm", note: "人工确认", now: () => NOW });
      await run(conn, fake, { notePk, mode: "basic", reason: "basic_collection" });
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extractions WHERE origin = 'rule'"), 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM extraction_reviews"), 1);
      const again = await one(conn, "SELECT id, status FROM extractions WHERE origin = 'rule'");
      assert.equal(Number(again.id), extractionId);
      assert.equal(again.status, "unconfirmed");
      const review = await one(conn, "SELECT action, note FROM extraction_reviews");
      assert.equal(review.action, "confirm");
      assert.equal(review.note, "人工确认");
    } finally {
      await conn.end();
    }
  });

  test("opc collect still takes one comment page and does not auto-extend", async () => {
    const fake = new SearchFake();
    fake.pages.push({
      comments: [comment("c1", "多少钱")],
      has_more: true,
      cursor: "should-not-fetch",
    });
    const waits: number[] = [];
    const conn = await openDatabase();
    try {
      const result = await runCollect(
        {
          client: fake,
          conn,
          sleep: async (ms) => {
            waits.push(ms);
          },
          now: () => NOW,
          log: () => undefined,
        },
        { kind: "keyword_search", target: "评论", comments: true }
      );
      assert.equal(result.status, "succeeded");
      assert.deepEqual(
        fake.commentCalls.map((call) => call.cursor),
        [""]
      );
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM comments"), 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes"), 1);
    } finally {
      await conn.end();
    }
  });

  test("a page that does not say whether more comments exist stays partial", async () => {
    const fake = new Fake();
    fake.pages.push({ comments: [comment("c1", "你好")] });
    const conn = await openDatabase();
    try {
      const notePk = await seedNote(conn);
      const result = await run(conn, fake, { notePk, mode: "deep", reason: "manual_selection" });
      assert.equal(result.status, "partial");
      const state = await one(conn, "SELECT collection_status, has_more FROM comment_collections");
      assert.equal(state.collection_status, "partial");
      assert.equal(state.has_more, null);
    } finally {
      await conn.end();
    }
  });

  test("the note page can start a basic collection and shows the stored state", async () => {
    const conn = await openDatabase();
    const notePk = await seedNote(conn, "note-ui");
    await conn.end();
    const fake = new Fake();
    fake.pages.push(page([comment("c-ui", "怎么办", "u1")], false));
    let ui: Awaited<ReturnType<typeof startUiServer>> | undefined;
    try {
      ui = await startUiServer(
        0,
        openDatabase,
        {
          getClient: async () => fake as unknown as CollectClient,
          sleep: async () => undefined,
        },
        "collect"
      );
      const origin = new URL(ui.url).origin;
      const first = await fetch(`${ui.url}notes/note-ui`);
      const html = await first.text();
      assert.match(html, /未开始/);
      assert.match(html, /基础采集/);
      assert.match(html, /不表示平台上的评论都已入库/);
      const token = /name="token" value="([^"]+)"/.exec(html)?.[1];
      assert.ok(token);
      const posted = await fetch(`${ui.url}notes/note-ui/comments`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin },
        body: new URLSearchParams({ token, action: "basic", mode: "basic" }),
        redirect: "manual",
      });
      assert.equal(posted.status, 303);
      await waitFor(async () => {
        const check = await openDatabase();
        try {
          const row = await one(check, "SELECT collection_status, suggest_extended FROM comment_collections");
          return row.collection_status === "completed" && Number(row.suggest_extended) === 1;
        } finally {
          await check.end();
        }
      });
      const done = await fetch(`${ui.url}notes/note-ui`);
      const doneHtml = await done.text();
      assert.match(doneHtml, /已采集 1 条/);
      assert.match(doneHtml, /当前策略已完成/);
      assert.match(doneHtml, /建议进一步采集/);
      assert.equal(fake.calls.length, 1);
    } finally {
      await ui?.close();
    }
  });
});

class Fake implements CommentPageClient {
  platformId = "xhs";
  pages: unknown[] = [];
  replies = new Map<string, unknown[]>();
  calls: Array<{ noteId: string; cursor: string }> = [];
  replyCalls: string[] = [];

  async getComments(noteId: string, cursor = ""): Promise<unknown> {
    this.calls.push({ noteId, cursor });
    const next = this.pages.shift();
    if (next instanceof Error) throw next;
    return next ?? { comments: [], has_more: false, cursor: "" };
  }

  async getSubComments(_noteId: string, rootCommentId: string): Promise<unknown> {
    this.replyCalls.push(rootCommentId);
    const queued = this.replies.get(rootCommentId) ?? [];
    return queued.shift() ?? { comments: [], has_more: false, cursor: "" };
  }
}

class SearchFake implements CollectClient {
  platformId = "xhs";
  pages: unknown[] = [];
  commentCalls: Array<{ noteId: string; cursor: string }> = [];

  async searchNotes(): Promise<unknown> {
    return {
      items: [
        {
          note_card: {
            note_id: "c-note",
            title: "笔记",
            desc: "正文",
            xsec_token: "tok",
            user: { user_id: "user-1", nickname: "作者" },
          },
        },
      ],
    };
  }

  async getNoteById(noteId: string): Promise<unknown> {
    return { note_id: noteId, title: "笔记", desc: "正文", xsec_token: "tok" };
  }

  async getNoteFromHtml(noteId: string): Promise<unknown> {
    return { note_id: noteId, desc: "正文" };
  }

  async getComments(noteId: string, cursor = ""): Promise<unknown> {
    this.commentCalls.push({ noteId, cursor });
    return this.pages.shift() ?? { comments: [], has_more: false, cursor: "" };
  }

  async getUserInfo(): Promise<unknown> {
    return { nickname: "作者" };
  }

  async getUserNotes(): Promise<unknown> {
    return { notes: [] };
  }
}

function comment(id: string, content: string, userId = "u1", likes?: number): Record<string, unknown> {
  return {
    id,
    content,
    like_count: likes,
    user_info: { user_id: userId, nickname: userId },
  };
}

function page(comments: unknown[], hasMore: boolean, cursor = ""): unknown {
  return { comments, has_more: hasMore, cursor };
}

function deps(conn: Connection, client: CommentPageClient) {
  return {
    client,
    conn,
    now: () => NOW,
    sleep: async () => undefined,
    log: () => undefined,
    paceMs: 0,
  };
}

function run(
  conn: Connection,
  client: Fake,
  request: {
    notePk: number;
    noteId?: string;
    mode: "basic" | "extended" | "deep";
    reason: "basic_collection" | "demand_signal" | "manual_selection" | "opportunity_research" | "retry";
    maxComments?: number;
    maxPages?: number;
    autoExtend?: boolean;
    availableCount?: number;
  }
) {
  return collectNoteComments(deps(conn, client), {
    notePk: request.notePk,
    noteId: request.noteId ?? "note-1",
    xsecToken: "tok",
    mode: request.mode,
    reason: request.reason,
    maxComments: request.maxComments,
    maxPages: request.maxPages,
    autoExtend: request.autoExtend,
    availableCount: request.availableCount,
  });
}

async function seedNote(conn: Connection, noteId = "note-1"): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO notes (platform, note_id, content_hash, raw_json, xsec_token, first_seen_at, last_seen_at)
     VALUES ('xhs', ?, 'hash', '{}', 'tok', ?, ?)`,
    [noteId, NOW, NOW]
  );
  return result.insertId;
}

async function count(conn: Connection, sql: string): Promise<number> {
  const row = await one(conn, sql);
  return Number(row.n);
}

async function one(conn: Connection, sql: string): Promise<RowDataPacket> {
  const [rows] = await conn.query<RowDataPacket[]>(sql);
  return rows[0] ?? {};
}

async function list(conn: Connection, sql: string): Promise<RowDataPacket[]> {
  const [rows] = await conn.query<RowDataPacket[]>(sql);
  return rows;
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for comment collection");
}
