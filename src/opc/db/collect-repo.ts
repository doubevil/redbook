import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";

export type BatchStatus = "running" | "succeeded" | "partial" | "failed" | "stopped";
export type TaskKind = "keyword_search" | "topic_name" | "note" | "author" | "comments";
export type EventOperation = "search" | "read_note" | "list_comments" | "user_info" | "user_notes";
export type EventStatus = "ok" | "empty" | "error" | "captcha" | "rate_limited" | "skipped";

export async function insertBatch(
  conn: Connection,
  row: {
    label: string;
    paceMs: number;
    maxNotes: number;
    commentPages: number;
    withAuthor: boolean;
    startedAt: string;
  }
): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO collect_batches
      (label, status, pace_ms, max_notes, comment_pages, with_author, started_at, created_at)
     VALUES (?, 'running', ?, ?, ?, ?, ?, ?)`,
    [
      row.label,
      row.paceMs,
      row.maxNotes,
      row.commentPages,
      row.withAuthor ? 1 : 0,
      row.startedAt,
      row.startedAt,
    ]
  );
  return result.insertId;
}

export async function finishBatch(
  conn: Connection,
  id: number,
  status: BatchStatus,
  finishedAt: string,
  stopReason: string | null
): Promise<void> {
  await conn.query(
    `UPDATE collect_batches SET status = ?, finished_at = ?, stop_reason = ? WHERE id = ?`,
    [status, finishedAt, stopReason, id]
  );
}

export async function insertTask(
  conn: Connection,
  row: {
    batchId: number;
    kind: TaskKind;
    keywordId: number | null;
    topicId: number | null;
    targetUrl: string | null;
    targetKey: string | null;
    pageLimit: number;
    createdAt: string;
  }
): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO collect_tasks
      (batch_id, kind, keyword_id, topic_id, target_url, target_key, page_limit, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
    [
      row.batchId,
      row.kind,
      row.keywordId,
      row.topicId,
      row.targetUrl,
      row.targetKey,
      row.pageLimit,
      row.createdAt,
    ]
  );
  return result.insertId;
}

export async function finishTask(
  conn: Connection,
  id: number,
  status: BatchStatus,
  errorMessage: string | null
): Promise<void> {
  await conn.query(`UPDATE collect_tasks SET status = ?, error_message = ? WHERE id = ?`, [
    status,
    errorMessage,
    id,
  ]);
}

export async function insertEvent(
  conn: Connection,
  row: {
    batchId: number;
    taskId: number | null;
    operation: EventOperation;
    status: EventStatus;
    requestKey: string | null;
    errorCode: string | null;
    errorMessage: string | null;
    collectedAt: string;
  }
): Promise<void> {
  await conn.query(
    `INSERT INTO collect_events
      (batch_id, task_id, operation, status, request_key, error_code, error_message, collected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.batchId,
      row.taskId,
      row.operation,
      row.status,
      row.requestKey,
      row.errorCode,
      row.errorMessage,
      row.collectedAt,
    ]
  );
}

export async function upsertKeyword(conn: Connection, text: string, createdAt: string): Promise<number> {
  await conn.query(
    `INSERT INTO keywords (\`text\`, created_at) VALUES (?, ?)
     ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
    [text, createdAt]
  );
  return lastInsertId(conn);
}

export async function upsertTopic(
  conn: Connection,
  platform: string,
  name: string,
  platformTopicId: string | null,
  createdAt: string
): Promise<number> {
  await conn.query(
    `INSERT INTO topics (platform, name, platform_topic_id, created_at) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       platform_topic_id = IF(
         (platform_topic_id IS NULL OR platform_topic_id = '') AND VALUES(platform_topic_id) IS NOT NULL,
         VALUES(platform_topic_id),
         platform_topic_id
       ),
       id = LAST_INSERT_ID(id)`,
    [platform, name, platformTopicId, createdAt]
  );
  return lastInsertId(conn);
}

async function lastInsertId(conn: Connection): Promise<number> {
  const [rows] = await conn.query<RowDataPacket[]>("SELECT LAST_INSERT_ID() AS id");
  return Number(rows[0]?.id ?? 0);
}
