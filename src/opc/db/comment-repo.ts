import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { CommentMode, CommentReason, CommentStatus } from "../collect/comment-policy.js";

export interface StoredNoteRef {
  notePk: number;
  noteId: string;
  xsecToken: string | null;
  availableCount: number | null;
}

export interface CommentCollectionState {
  notePk: number;
  noteId: string;
  mode: CommentMode;
  status: CommentStatus;
  collectedCount: number;
  availableCount: number | null;
  reason: CommentReason;
  lastCollectionAt: string | null;
  lastCursor: string | null;
  hasMore: boolean | null;
  errorMessage: string | null;
  ruleVersion: string;
  suggestExtended: boolean;
  suggestReason: string | null;
  retryCount: number;
}

export interface CommentRunRecord {
  id: number;
  mode: CommentMode;
  reason: CommentReason;
  status: CommentStatus;
  collectedCount: number;
  newCount: number;
  pagesFetched: number;
  replyPages: number;
  elapsedMs: number | null;
  errorMessage: string | null;
  suggestExtended: boolean;
  suggestReason: string | null;
  startedAt: string;
  finishedAt: string | null;
}

interface CollectionSql extends RowDataPacket {
  note_pk: number;
  note_id: string;
  collection_mode: string;
  collection_status: string;
  collected_count: number;
  available_count: number | null;
  collection_reason: string;
  last_collection_at: string | null;
  last_cursor: string | null;
  has_more: number | null;
  error_message: string | null;
  rule_version: string;
  suggest_extended: number;
  suggest_reason: string | null;
  retry_count: number;
}

export async function findStoredNoteById(conn: Connection, noteId: string): Promise<(StoredNoteRef & { platform: string }) | null> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT n.platform, n.id, n.note_id, n.xsec_token, m.comment_count
     FROM notes n
     LEFT JOIN note_metrics m ON m.id = (
       SELECT m2.id FROM note_metrics m2 WHERE m2.note_id = n.id ORDER BY m2.collected_at DESC, m2.id DESC LIMIT 1
     )
     WHERE n.note_id = ?
     ORDER BY n.id DESC
     LIMIT 1`,
    [noteId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    platform: String(row.platform),
    notePk: Number(row.id),
    noteId: String(row.note_id),
    xsecToken: row.xsec_token == null ? null : String(row.xsec_token),
    availableCount: row.comment_count == null ? null : Number(row.comment_count),
  };
}

export async function findStoredNote(
  conn: Connection,
  platform: string,
  noteId: string
): Promise<StoredNoteRef | null> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT n.id, n.note_id, n.xsec_token, m.comment_count
     FROM notes n
     LEFT JOIN note_metrics m ON m.id = (
       SELECT m2.id FROM note_metrics m2 WHERE m2.note_id = n.id ORDER BY m2.collected_at DESC, m2.id DESC LIMIT 1
     )
     WHERE n.platform = ? AND n.note_id = ?`,
    [platform, noteId]
  );
  const row = rows[0];
  if (!row) return null;
  return {
    notePk: Number(row.id),
    noteId: String(row.note_id),
    xsecToken: row.xsec_token == null ? null : String(row.xsec_token),
    availableCount: row.comment_count == null ? null : Number(row.comment_count),
  };
}

export async function loadCommentCollection(
  conn: Connection,
  notePk: number
): Promise<CommentCollectionState | null> {
  const [rows] = await conn.query<CollectionSql[]>(
    `SELECT c.note_id AS note_pk, n.note_id, c.collection_mode, c.collection_status, c.collected_count,
            c.available_count, c.collection_reason, c.last_collection_at, c.last_cursor, c.has_more,
            c.error_message, c.rule_version, c.suggest_extended, c.suggest_reason, c.retry_count
     FROM comment_collections c
     INNER JOIN notes n ON n.id = c.note_id
     WHERE c.note_id = ?`,
    [notePk]
  );
  const row = rows[0];
  return row ? toState(row) : null;
}

export async function loadCommentCollectionByNoteId(
  conn: Connection,
  platform: string,
  noteId: string
): Promise<CommentCollectionState | null> {
  const note = await findStoredNote(conn, platform, noteId);
  if (!note) return null;
  return loadCommentCollection(conn, note.notePk);
}

export async function countStoredComments(conn: Connection, notePk: number): Promise<number> {
  const [rows] = await conn.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS n FROM comments WHERE note_id = ?",
    [notePk]
  );
  return Number(rows[0]?.n ?? 0);
}

export async function upsertCommentCollection(
  conn: Connection,
  row: {
    notePk: number;
    mode: CommentMode;
    status: CommentStatus;
    collectedCount: number;
    availableCount: number | null;
    reason: CommentReason;
    lastCollectionAt: string;
    lastCursor: string | null;
    hasMore: boolean | null;
    errorMessage: string | null;
    ruleVersion: string;
    suggestExtended: boolean;
    suggestReason: string | null;
    retryCount: number;
  }
): Promise<void> {
  await conn.query(
    `INSERT INTO comment_collections (
       note_id, collection_mode, collection_status, collected_count, available_count, collection_reason,
       last_collection_at, last_cursor, has_more, error_message, rule_version, suggest_extended, suggest_reason,
       retry_count, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       collection_mode = VALUES(collection_mode),
       collection_status = VALUES(collection_status),
       collected_count = VALUES(collected_count),
       available_count = COALESCE(VALUES(available_count), available_count),
       collection_reason = VALUES(collection_reason),
       last_collection_at = VALUES(last_collection_at),
       last_cursor = VALUES(last_cursor),
       has_more = VALUES(has_more),
       error_message = VALUES(error_message),
       rule_version = VALUES(rule_version),
       suggest_extended = VALUES(suggest_extended),
       suggest_reason = VALUES(suggest_reason),
       retry_count = VALUES(retry_count),
       updated_at = VALUES(updated_at)`,
    [
      row.notePk,
      row.mode,
      row.status,
      row.collectedCount,
      row.availableCount,
      row.reason,
      row.lastCollectionAt,
      row.lastCursor,
      row.hasMore == null ? null : row.hasMore ? 1 : 0,
      row.errorMessage,
      row.ruleVersion,
      row.suggestExtended ? 1 : 0,
      row.suggestReason,
      row.retryCount,
      row.lastCollectionAt,
      row.lastCollectionAt,
    ]
  );
}

export async function insertCommentRun(
  conn: Connection,
  row: {
    notePk: number;
    batchId: number | null;
    taskId: number | null;
    mode: CommentMode;
    reason: CommentReason;
    status: CommentStatus;
    ruleVersion: string;
    startedAt: string;
  }
): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO comment_collection_runs (
       note_id, batch_id, task_id, collection_mode, collection_reason, collection_status,
       rule_version, started_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.notePk, row.batchId, row.taskId, row.mode, row.reason, row.status, row.ruleVersion, row.startedAt]
  );
  return result.insertId;
}

export async function finishCommentRun(
  conn: Connection,
  id: number,
  row: {
    status: CommentStatus;
    collectedCount: number;
    newCount: number;
    availableCount: number | null;
    pagesFetched: number;
    replyPages: number;
    elapsedMs: number;
    lastCursor: string | null;
    hasMore: boolean | null;
    errorMessage: string | null;
    suggestExtended: boolean;
    suggestReason: string | null;
    finishedAt: string;
  }
): Promise<void> {
  await conn.query(
    `UPDATE comment_collection_runs
     SET collection_status = ?, collected_count = ?, new_count = ?, available_count = ?,
         pages_fetched = ?, reply_pages = ?, elapsed_ms = ?, last_cursor = ?, has_more = ?,
         error_message = ?, suggest_extended = ?, suggest_reason = ?, finished_at = ?
     WHERE id = ?`,
    [
      row.status,
      row.collectedCount,
      row.newCount,
      row.availableCount,
      row.pagesFetched,
      row.replyPages,
      row.elapsedMs,
      row.lastCursor,
      row.hasMore == null ? null : row.hasMore ? 1 : 0,
      row.errorMessage,
      row.suggestExtended ? 1 : 0,
      row.suggestReason,
      row.finishedAt,
      id,
    ]
  );
}

export async function listCommentRuns(conn: Connection, notePk: number, limit = 20): Promise<CommentRunRecord[]> {
  const bounded = Number.isInteger(limit) && limit > 0 && limit <= 100 ? limit : 20;
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT id, collection_mode, collection_reason, collection_status, collected_count, new_count,
            pages_fetched, reply_pages, elapsed_ms, error_message, suggest_extended, suggest_reason,
            started_at, finished_at
     FROM comment_collection_runs
     WHERE note_id = ?
     ORDER BY id DESC
     LIMIT ${bounded}`,
    [notePk]
  );
  return rows.map((row) => ({
    id: Number(row.id),
    mode: row.collection_mode as CommentMode,
    reason: row.collection_reason as CommentReason,
    status: row.collection_status as CommentStatus,
    collectedCount: Number(row.collected_count),
    newCount: Number(row.new_count),
    pagesFetched: Number(row.pages_fetched),
    replyPages: Number(row.reply_pages),
    elapsedMs: row.elapsed_ms == null ? null : Number(row.elapsed_ms),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    suggestExtended: Number(row.suggest_extended) === 1,
    suggestReason: row.suggest_reason == null ? null : String(row.suggest_reason),
    startedAt: String(row.started_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
  }));
}

export async function listNoteComments(
  conn: Connection,
  notePk: number
): Promise<Array<{ commentId: string; content: string; authorUserId: string | null; parentCommentId: string | null; rawJson: string }>> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT c.comment_id, c.content, c.parent_platform_comment_id, c.raw_json, a.user_id
     FROM comments c
     LEFT JOIN authors a ON a.id = c.author_id
     WHERE c.note_id = ?
     ORDER BY c.id`,
    [notePk]
  );
  return rows.map((row) => ({
    commentId: String(row.comment_id),
    content: String(row.content ?? ""),
    authorUserId: row.user_id == null ? null : String(row.user_id),
    parentCommentId: row.parent_platform_comment_id == null ? null : String(row.parent_platform_comment_id),
    rawJson: String(row.raw_json ?? "{}"),
  }));
}

function toState(row: CollectionSql): CommentCollectionState {
  return {
    notePk: Number(row.note_pk),
    noteId: String(row.note_id),
    mode: row.collection_mode as CommentMode,
    status: row.collection_status as CommentStatus,
    collectedCount: Number(row.collected_count),
    availableCount: row.available_count == null ? null : Number(row.available_count),
    reason: row.collection_reason as CommentReason,
    lastCollectionAt: row.last_collection_at,
    lastCursor: row.last_cursor,
    hasMore: row.has_more == null ? null : Number(row.has_more) === 1,
    errorMessage: row.error_message,
    ruleVersion: row.rule_version,
    suggestExtended: Number(row.suggest_extended) === 1,
    suggestReason: row.suggest_reason,
    retryCount: Number(row.retry_count),
  };
}
