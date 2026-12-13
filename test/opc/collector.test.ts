import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { NeedVerifyError, XhsApiError } from "../../src/lib/client.js";
import {
  DEFAULT_AUTHOR_NOTE_LIMIT,
  DEFAULT_MAX_NOTES,
  DEFAULT_PACE_MS,
  DEFAULT_SEARCH_PAGES,
  SEARCH_PAGE_SIZE,
  runCollect,
  type CollectClient,
  type CollectRequest,
} from "../../src/opc/collect/collector.js";
import { openDatabase } from "../../src/opc/db/connection.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();
const searchPage = JSON.parse(readFileSync(join(process.cwd(), "test/opc/fixtures/search-page.json"), "utf8"));

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("collector", { concurrency: 1 }, () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  test("defaults are one search page, 15 notes, and 20 seconds", () => {
    assert.equal(DEFAULT_SEARCH_PAGES, 1);
    assert.equal(DEFAULT_MAX_NOTES, 15);
    assert.equal(DEFAULT_PACE_MS, 20_000);
    assert.equal(DEFAULT_AUTHOR_NOTE_LIMIT, 10);
    assert.equal(SEARCH_PAGE_SIZE, 20);
  });

  test("searches one page, stores counts, skips a card without note_id, and does not request comments", async () => {
    const page = structuredClone(searchPage) as { items: unknown[] };
    page.items.push(page.items[0]);
    const fake = new FakeClient();
    fake.searchPages = [page];
    const waits: number[] = [];
    const { conn, result } = await collect(fake, { kind: "keyword_search", target: "租房 甲醛" }, waits);
    try {
      assert.equal(result.status, "partial");
      assert.equal(result.noteCount, 2);
      assert.deepEqual(fake.searchCalls, [{ keyword: "租房 甲醛", page: 1, pageSize: 20 }]);
      assert.deepEqual(fake.detailCalls, ["note-wan", "note-nolike"]);
      assert.deepEqual(waits, [20_000]);
      assert.equal(fake.commentCalls.length, 0);
      assert.equal(fake.userInfoCalls.length, 0);

      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes"), 2);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes WHERE title = '没有编号'"), 0);
      const wan = await one(conn, "SELECT liked_count AS n FROM note_metrics WHERE note_id = (SELECT id FROM notes WHERE note_id = 'note-wan')");
      const nolike = await one(conn, "SELECT liked_count AS n FROM note_metrics WHERE note_id = (SELECT id FROM notes WHERE note_id = 'note-nolike')");
      assert.equal(Number(wan.n), 12000);
      assert.equal(nolike.n, null);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM note_sources WHERE topic_id IS NULL AND keyword_id IS NOT NULL"), 2);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM note_sources WHERE note_id = (SELECT id FROM notes WHERE note_id = 'note-wan')"), 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM collect_events WHERE status = 'error' AND error_message = 'missing note_id'"), 1);
    } finally {
      await conn.end();
    }
  });

  test("stops at 15 notes after a single search page", async () => {
    const fake = new FakeClient();
    fake.searchPages = [{ items: cards(20) }];
    const waits: number[] = [];
    const { conn, result } = await collect(fake, { kind: "keyword_search", target: "甲醛" }, waits);
    try {
      assert.equal(result.status, "succeeded");
      assert.equal(result.noteCount, 15);
      assert.equal(fake.searchCalls.length, 1);
      assert.equal(fake.searchCalls[0]?.page, 1);
      assert.equal(fake.detailCalls.length, 15);
      assert.equal(waits.length, 14);
      assert.ok(waits.every((ms) => ms === 20_000));
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes"), 15);
    } finally {
      await conn.end();
    }
  });

  test("collecting the same note twice keeps one note row and two metric snapshots", async () => {
    const fake = new FakeClient();
    fake.searchPages = [{ items: [card("note-keep", { desc: "原文", xsec_token: "tok" })] }];
    fake.detailBody = {};
    const first = await collect(fake, { kind: "keyword_search", target: "原文" });
    const seen = await one(first.conn, "SELECT first_seen_at, last_seen_at, body FROM notes WHERE note_id = 'note-keep'");
    await first.conn.end();

    fake.searchPages = [{ items: [card("note-keep", { desc: "", xsec_token: "tok" })] }];
    fake.detailCalls = [];
    fake.searchCalls = [];
    const second = await collect(fake, { kind: "keyword_search", target: "原文" });
    try {
      const again = await one(second.conn, "SELECT first_seen_at, last_seen_at, body FROM notes WHERE note_id = 'note-keep'");
      assert.equal(await count(second.conn, "SELECT COUNT(*) AS n FROM notes"), 1);
      assert.equal(await count(second.conn, "SELECT COUNT(*) AS n FROM note_metrics"), 2);
      assert.equal(again.body, "原文");
      assert.equal(again.first_seen_at, seen.first_seen_at);
      assert.notEqual(again.last_seen_at, seen.first_seen_at);
    } finally {
      await second.conn.end();
    }
  });

  test("NeedVerifyError stops the batch and does not request later note details", async () => {
    const fake = new FakeClient();
    fake.searchPages = [{ items: [card("n1"), card("n2"), card("n3")] }];
    fake.detailError = { noteId: "n2", error: new NeedVerifyError("captcha", "uuid-1") };
    const { conn, result } = await collect(fake, { kind: "keyword_search", target: "验证码" });
    try {
      assert.equal(result.status, "stopped");
      assert.deepEqual(fake.detailCalls, ["n1", "n2"]);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes"), 3);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes WHERE note_id = 'n1'"), 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM collect_events WHERE status = 'captcha'"), 1);
    } finally {
      await conn.end();
    }
  });

  test("error code 300012 stops the batch the same way", async () => {
    const fake = new FakeClient();
    fake.searchPages = [{ items: [card("a1"), card("a2")] }];
    fake.detailError = { noteId: "a1", error: new XhsApiError("IP blocked by XHS", 300012) };
    const { conn, result } = await collect(fake, { kind: "keyword_search", target: "限流" });
    try {
      assert.equal(result.status, "stopped");
      assert.deepEqual(fake.detailCalls, ["a1"]);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes"), 2);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM collect_events WHERE status = 'rate_limited'"), 1);
    } finally {
      await conn.end();
    }
  });

  test("a topic search keeps topic_id and does not ingest searchTopics results as notes", async () => {
    const fake = new FakeClient();
    fake.topics = {
      topic_info_dtos: [{ id: "topic-platform-9", name: "甲醛" }],
      items: [card("should-not-store")],
    };
    fake.searchPages = [{ items: [card("topic-note")] }];
    const { conn, result } = await collect(fake, { kind: "topic_name", target: "甲醛" });
    try {
      assert.equal(result.noteCount, 1);
      assert.deepEqual(fake.topicCalls, ["甲醛"]);
      assert.deepEqual(fake.searchCalls.map((call) => call.keyword), ["甲醛"]);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes"), 1);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes WHERE note_id = 'should-not-store'"), 0);
      const source = await one(conn, "SELECT keyword_id, topic_id FROM note_sources");
      assert.equal(source.keyword_id, null);
      assert.ok(source.topic_id);
      const topic = await one(conn, "SELECT platform_topic_id FROM topics");
      assert.equal(topic.platform_topic_id, "topic-platform-9");
    } finally {
      await conn.end();
    }
  });

  test("an author collect asks for that user only and stores at most 10 notes", async () => {
    const fake = new FakeClient();
    fake.userNotes = { notes: cards(12) };
    const { conn, result } = await collect(fake, { kind: "author", target: "5f1a2b3c4d5e6f7890abcdef" });
    try {
      assert.equal(result.noteCount, 10);
      assert.deepEqual(fake.userInfoCalls, ["5f1a2b3c4d5e6f7890abcdef"]);
      assert.deepEqual(fake.userNoteCalls, ["5f1a2b3c4d5e6f7890abcdef"]);
      assert.equal(fake.searchCalls.length, 0);
      assert.equal(fake.detailCalls.length, 10);
      assert.equal(await count(conn, "SELECT COUNT(*) AS n FROM notes"), 10);
      const batch = await one(conn, "SELECT with_author AS n FROM collect_batches");
      assert.equal(Number(batch.n), 1);
    } finally {
      await conn.end();
    }
  });

  test("a note URL skips search and follows the read fallback order", async () => {
    const url = "https://www.xiaohongshu.com/explore/abc123456789012345678901?xsec_token=tok-1&xsec_source=pc_search";
    const withToken = new FakeClient();
    const saved = await collect(withToken, { kind: "note", target: url });
    try {
      assert.deepEqual(withToken.detailCalls, ["abc123456789012345678901"]);
      assert.equal(withToken.htmlCalls.length, 0);
      assert.equal(withToken.searchCalls.length, 0);
      const note = await one(saved.conn, "SELECT web_url, xsec_token FROM notes");
      assert.match(String(note.web_url), /abc123456789012345678901/);
      assert.match(String(note.web_url), /xsec_token=tok-1/);
      const source = await one(saved.conn, "SELECT keyword_id, topic_id FROM note_sources");
      assert.equal(source.keyword_id, null);
      assert.equal(source.topic_id, null);
      const task = await one(saved.conn, "SELECT kind, target_url FROM collect_tasks");
      assert.equal(task.kind, "note");
      assert.equal(task.target_url, url);
    } finally {
      await saved.conn.end();
    }

    const bare = new FakeClient();
    const htmlOnly = await collect(bare, { kind: "note", target: "abc123456789012345678901" });
    try {
      assert.equal(bare.detailCalls.length, 0);
      assert.deepEqual(bare.htmlCalls, ["abc123456789012345678901"]);
    } finally {
      await htmlOnly.conn.end();
    }
  });

  test("a failed detail request falls back to HTML before the next note", async () => {
    const fake = new FakeClient();
    fake.searchPages = [{ items: [card("html-1", { xsec_token: "tok" })] }];
    fake.detailError = { noteId: "html-1", error: new XhsApiError("feed down", 500) };
    fake.htmlBody = { note_id: "html-1", desc: "来自页面", xsec_token: "tok" };
    const waits: number[] = [];
    const { conn, result } = await collect(fake, { kind: "keyword_search", target: "页面" }, waits);
    try {
      assert.equal(result.status, "succeeded");
      assert.deepEqual(fake.htmlCalls, ["html-1"]);
      assert.deepEqual(waits, [20_000]);
      const note = await one(conn, "SELECT body FROM notes WHERE note_id = 'html-1'");
      assert.equal(note.body, "来自页面");
    } finally {
      await conn.end();
    }
  });

  test("--comments requests one comment page and counts it in the interval", async () => {
    const fake = new FakeClient();
    fake.searchPages = [{ items: [card("c-note", { xsec_token: "tok" })] }];
    fake.comments = {
      comments: [
        {
          id: "c1",
          content: "多少钱",
          like_count: "1.2万",
          user_info: { user_id: "u1", nickname: "甲" },
        },
      ],
    };
    const waits: number[] = [];
    const { conn, result } = await collect(
      fake,
      { kind: "keyword_search", target: "评论", comments: true },
      waits
    );
    try {
      assert.equal(result.status, "succeeded");
      assert.deepEqual(fake.commentCalls, ["c-note"]);
      assert.deepEqual(waits, [20_000]);
      const comment = await one(conn, "SELECT content, like_count FROM comments");
      assert.equal(comment.content, "多少钱");
      assert.equal(Number(comment.like_count), 12000);
    } finally {
      await conn.end();
    }
  });
});

class FakeClient implements CollectClient {
  platformId = "xhs";
  searchPages: unknown[] = [];
  detailBody: unknown = null;
  detailError: { noteId: string; error: Error } | null = null;
  htmlBody: unknown = { desc: "html" };
  comments: unknown = { comments: [] };
  userNotes: unknown = { notes: [] };
  userInfo: unknown = { nickname: "作者" };
  topics: unknown = [];
  searchCalls: Array<{ keyword: string; page: number; pageSize: number }> = [];
  detailCalls: string[] = [];
  htmlCalls: string[] = [];
  commentCalls: string[] = [];
  userInfoCalls: string[] = [];
  userNoteCalls: string[] = [];
  topicCalls: string[] = [];

  async searchNotes(keyword: string, page = 1, pageSize = 20): Promise<unknown> {
    this.searchCalls.push({ keyword, page, pageSize });
    const found = this.searchPages[page - 1];
    if (found instanceof Error) throw found;
    return found ?? { items: [] };
  }

  async getNoteById(noteId: string): Promise<unknown> {
    this.detailCalls.push(noteId);
    if (this.detailError?.noteId === noteId) throw this.detailError.error;
    if (this.detailBody) return this.detailBody;
    return { note_id: noteId, desc: `detail ${noteId}` };
  }

  async getNoteFromHtml(noteId: string): Promise<unknown> {
    this.htmlCalls.push(noteId);
    return this.htmlBody;
  }

  async getComments(noteId: string): Promise<unknown> {
    this.commentCalls.push(noteId);
    return this.comments;
  }

  async getUserInfo(userId: string): Promise<unknown> {
    this.userInfoCalls.push(userId);
    return this.userInfo;
  }

  async getUserNotes(userId: string): Promise<unknown> {
    this.userNoteCalls.push(userId);
    return this.userNotes;
  }

  async searchTopics(keyword: string): Promise<unknown> {
    this.topicCalls.push(keyword);
    return this.topics;
  }
}

function cards(count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => card(`n${String(index).padStart(2, "0")}`));
}

function card(noteId: string, extra: Record<string, unknown> = {}): unknown {
  return {
    note_card: {
      note_id: noteId,
      title: noteId,
      desc: "正文",
      xsec_token: "tok",
      user: { user_id: "user-1", nickname: "作者" },
      ...extra,
    },
  };
}

function clock(): () => string {
  let t = Date.parse("2026-12-12T00:00:00.000Z");
  return () => {
    const iso = new Date(t).toISOString();
    t += 1000;
    return iso;
  };
}

async function collect(
  client: FakeClient,
  request: CollectRequest,
  waits: number[] = []
): Promise<{ conn: Connection; result: Awaited<ReturnType<typeof runCollect>> }> {
  const conn = await openDatabase();
  try {
    const result = await runCollect(
      {
        client,
        conn,
        sleep: async (ms) => {
          waits.push(ms);
        },
        now: clock(),
        log: () => {},
      },
      request
    );
    return { conn, result };
  } catch (err) {
    await conn.end();
    throw err;
  }
}

async function count(conn: Connection, sql: string): Promise<number> {
  const row = await one(conn, sql);
  return Number(row.n);
}

async function one(conn: Connection, sql: string): Promise<RowDataPacket> {
  const [rows] = await conn.query<RowDataPacket[]>(sql);
  return rows[0] ?? {};
}
