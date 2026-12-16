import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { CommentDraft } from "../collect/map-comment.js";
import type { NoteDraft } from "../collect/map-note.js";
import { contentHash } from "../collect/hash.js";

interface NoteExisting extends RowDataPacket {
  id: number;
  author_id: number | null;
  title: string | null;
  body: string | null;
  note_type: string | null;
  published_at: string | null;
  web_url: string | null;
  xsec_token: string | null;
  content_hash: string;
  raw_json: string;
  first_seen_at: string;
  last_seen_at: string;
}

export async function saveDiscoveredNote(
  conn: Connection,
  args: {
    platform: string;
    draft: NoteDraft;
    batchId: number;
    taskId: number;
    keywordId: number | null;
    topicId: number | null;
    collectedAt: string;
  }
): Promise<{ notePk: number }> {
  return withTx(conn, async () => {
    const authorPk = await upsertAuthor(conn, {
      platform: args.platform,
      userId: args.draft.authorUserId,
      nickname: args.draft.authorNickname,
      rawJson: null,
      profileFetchedAt: null,
      seenAt: args.collectedAt,
    });
    const notePk = await upsertNote(conn, {
      platform: args.platform,
      noteId: args.draft.noteId,
      authorId: authorPk,
      title: args.draft.title,
      body: args.draft.body,
      noteType: args.draft.noteType,
      publishedAt: args.draft.publishedAt,
      webUrl: args.draft.webUrl,
      xsecToken: args.draft.xsecToken,
      rawJson: args.draft.rawJson,
      replaceRaw: true,
      seenAt: args.collectedAt,
    });
    await upsertMetrics(conn, notePk, args.batchId, args.draft, args.collectedAt);
    await insertSource(conn, {
      notePk,
      taskId: args.taskId,
      keywordId: args.keywordId,
      topicId: args.topicId,
      discoveredAt: args.collectedAt,
    });
    return { notePk };
  });
}

export async function saveNoteDetail(
  conn: Connection,
  args: {
    platform: string;
    noteId: string;
    draft: NoteDraft;
    batchId: number;
    collectedAt: string;
  }
): Promise<void> {
  await withTx(conn, async () => {
    const authorPk = await upsertAuthor(conn, {
      platform: args.platform,
      userId: args.draft.authorUserId,
      nickname: args.draft.authorNickname,
      rawJson: null,
      profileFetchedAt: null,
      seenAt: args.collectedAt,
    });
    const notePk = await upsertNote(conn, {
      platform: args.platform,
      noteId: args.noteId,
      authorId: authorPk,
      title: args.draft.title,
      body: args.draft.body,
      noteType: args.draft.noteType,
      publishedAt: args.draft.publishedAt,
      webUrl: args.draft.webUrl,
      xsecToken: args.draft.xsecToken,
      rawJson: args.draft.rawJson,
      replaceRaw: true,
      seenAt: args.collectedAt,
    });
    await upsertMetrics(conn, notePk, args.batchId, args.draft, args.collectedAt);
  });
}

/** Empty detail responses must not erase a body already stored from search. */
export async function touchNoteLastSeen(
  conn: Connection,
  platform: string,
  noteId: string,
  seenAt: string
): Promise<void> {
  await conn.query(`UPDATE notes SET last_seen_at = ? WHERE platform = ? AND note_id = ?`, [
    seenAt,
    platform,
    noteId,
  ]);
}

export async function saveComment(
  conn: Connection,
  args: {
    platform: string;
    notePk: number;
    draft: CommentDraft;
    collectedAt: string;
  }
): Promise<{ id: number; created: boolean }> {
  if (args.draft.commentId.length > 64) {
    throw new Error("comment_id is longer than 64 characters");
  }
  return withTx(conn, async () => {
    const authorPk = await upsertAuthor(conn, {
      platform: args.platform,
      userId: args.draft.authorUserId,
      nickname: args.draft.authorNickname,
      rawJson: null,
      profileFetchedAt: null,
      seenAt: args.collectedAt,
    });
    const [rows] = await conn.query<RowDataPacket[]>(
      `SELECT id, content, like_count, author_id, raw_json FROM comments WHERE platform = ? AND comment_id = ?`,
      [args.platform, args.draft.commentId]
    );
    const existing = rows[0];
    if (!existing) {
      const [inserted] = await conn.query<ResultSetHeader>(
        `INSERT INTO comments
          (platform, comment_id, note_id, parent_platform_comment_id, author_id, content, commented_at, like_count, content_hash, raw_json, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          args.platform,
          args.draft.commentId,
          args.notePk,
          args.draft.parentCommentId,
          authorPk,
          args.draft.content,
          args.draft.commentedAt,
          args.draft.likeCount,
          args.draft.contentHash,
          args.draft.rawJson || "{}",
          args.collectedAt,
          args.collectedAt,
        ]
      );
      return { id: inserted.insertId, created: true };
    }

    const content = args.draft.content.trim() ? args.draft.content : String(existing.content ?? "");
    await conn.query(
      `UPDATE comments
       SET author_id = ?, content = ?, commented_at = COALESCE(?, commented_at),
           parent_platform_comment_id = COALESCE(?, parent_platform_comment_id),
           like_count = COALESCE(?, like_count), content_hash = ?, raw_json = ?, last_seen_at = ?
       WHERE id = ?`,
      [
        authorPk ?? existing.author_id ?? null,
        content,
        args.draft.commentedAt,
        args.draft.parentCommentId,
        args.draft.likeCount,
        contentHash([content]),
        args.draft.rawJson && args.draft.rawJson !== "{}" ? args.draft.rawJson : existing.raw_json,
        args.collectedAt,
        existing.id,
      ]
    );
    return { id: Number(existing.id), created: false };
  });
}

export async function upsertAuthor(
  conn: Connection,
  row: {
    platform: string;
    userId: string | null;
    nickname: string | null;
    rawJson: string | null;
    profileFetchedAt: string | null;
    seenAt: string;
  }
): Promise<number | null> {
  if (!row.userId) return null;
  if (row.userId.length > 64) return null;
  await conn.query(
    `INSERT INTO authors
      (platform, user_id, nickname, raw_json, profile_fetched_at, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       nickname = IF(VALUES(nickname) IS NOT NULL AND CHAR_LENGTH(VALUES(nickname)) > 0, VALUES(nickname), nickname),
       raw_json = IF(VALUES(raw_json) IS NOT NULL AND VALUES(raw_json) <> '' AND VALUES(raw_json) <> '{}', VALUES(raw_json), raw_json),
       profile_fetched_at = IF(VALUES(profile_fetched_at) IS NOT NULL, VALUES(profile_fetched_at), profile_fetched_at),
       last_seen_at = VALUES(last_seen_at),
       id = LAST_INSERT_ID(id)`,
    [row.platform, row.userId, row.nickname, row.rawJson, row.profileFetchedAt, row.seenAt, row.seenAt]
  );
  const [rows] = await conn.query<RowDataPacket[]>("SELECT LAST_INSERT_ID() AS id");
  return Number(rows[0]?.id ?? 0) || null;
}

async function upsertNote(
  conn: Connection,
  row: {
    platform: string;
    noteId: string;
    authorId: number | null;
    title: string | null;
    body: string | null;
    noteType: string | null;
    publishedAt: string | null;
    webUrl: string | null;
    xsecToken: string | null;
    rawJson: string;
    replaceRaw: boolean;
    seenAt: string;
  }
): Promise<number> {
  if (row.noteId.length > 64) throw new Error("note_id is longer than 64 characters");
  const [found] = await conn.query<NoteExisting[]>(
    `SELECT id, author_id, title, body, note_type, published_at, web_url, xsec_token, content_hash, raw_json, first_seen_at, last_seen_at
     FROM notes WHERE platform = ? AND note_id = ?`,
    [row.platform, row.noteId]
  );
  const existing = found[0];
  const title = preferText(row.title, existing?.title ?? null);
  const body = preferText(row.body, existing?.body ?? null);
  const noteType = preferText(row.noteType, existing?.note_type ?? null);
  const webUrl = preferText(row.webUrl, existing?.web_url ?? null);
  const xsecToken = preferText(row.xsecToken, existing?.xsec_token ?? null);
  const publishedAt = row.publishedAt ?? existing?.published_at ?? null;
  const authorId = row.authorId ?? existing?.author_id ?? null;
  const rawJson = mergeRaw(existing?.raw_json, row.rawJson, row.replaceRaw);
  const hash = contentHash([title, body]);

  if (!existing) {
    const [result] = await conn.query<ResultSetHeader>(
      `INSERT INTO notes
        (platform, note_id, author_id, title, body, note_type, published_at, web_url, xsec_token, content_hash, raw_json, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.platform,
        row.noteId,
        authorId,
        title,
        body,
        noteType,
        publishedAt,
        webUrl,
        xsecToken,
        hash,
        rawJson,
        row.seenAt,
        row.seenAt,
      ]
    );
    return result.insertId;
  }

  await conn.query(
    `UPDATE notes
     SET author_id = ?, title = ?, body = ?, note_type = ?, published_at = ?, web_url = ?, xsec_token = ?,
         content_hash = ?, raw_json = ?, last_seen_at = ?
     WHERE id = ?`,
    [authorId, title, body, noteType, publishedAt, webUrl, xsecToken, hash, rawJson, row.seenAt, existing.id]
  );
  return existing.id;
}

function mergeRaw(existing: string | undefined, incoming: string, replace: boolean): string {
  const next = incoming && incoming !== "null" ? incoming : "{}";
  if (!existing) return next || "{}";
  if (replace && next !== "{}") return next;
  return existing;
}

function preferText(incoming: string | null, existing: string | null): string | null {
  if (incoming && incoming.trim()) return incoming;
  return existing;
}

async function upsertMetrics(
  conn: Connection,
  notePk: number,
  batchId: number,
  draft: NoteDraft,
  collectedAt: string
): Promise<void> {
  await conn.query(
    `INSERT INTO note_metrics
      (note_id, batch_id, liked_count, collected_count, comment_count, share_count, collected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       liked_count = COALESCE(VALUES(liked_count), liked_count),
       collected_count = COALESCE(VALUES(collected_count), collected_count),
       comment_count = COALESCE(VALUES(comment_count), comment_count),
       share_count = COALESCE(VALUES(share_count), share_count),
       collected_at = VALUES(collected_at)`,
    [notePk, batchId, draft.likedCount, draft.collectedCount, draft.commentCount, draft.shareCount, collectedAt]
  );
}

async function insertSource(
  conn: Connection,
  row: {
    notePk: number;
    taskId: number;
    keywordId: number | null;
    topicId: number | null;
    discoveredAt: string;
  }
): Promise<void> {
  await conn.query(
    `INSERT INTO note_sources (note_id, task_id, keyword_id, topic_id, discovered_at)
     VALUES (?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE id = id`,
    [row.notePk, row.taskId, row.keywordId, row.topicId, row.discoveredAt]
  );
}

async function withTx<T>(conn: Connection, fn: () => Promise<T>): Promise<T> {
  await conn.beginTransaction();
  try {
    const value = await fn();
    await conn.commit();
    return value;
  } catch (err) {
    await conn.rollback();
    throw err;
  }
}
