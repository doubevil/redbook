import type { Connection, RowDataPacket } from "mysql2/promise";
import { DIMENSIONS, adoptedScore, type StoredScore } from "../analysis/opportunity.js";
import type { NoteLabel, OpportunitySummary } from "./pages.js";

/** Titles and public note links. Tokens and raw responses are not selected. */
export async function loadNoteLabels(conn: Connection): Promise<NoteLabel[]> {
  const [rows] = await conn.query<NoteSql[]>(`SELECT note_id, title, body, web_url FROM notes ORDER BY id`);
  return rows.map((row) => ({
    noteId: row.note_id,
    title: row.title,
    body: row.body,
    webUrl: row.web_url,
  }));
}

export async function loadOpportunitySummaries(conn: Connection): Promise<OpportunitySummary[]> {
  const [items] = await conn.query<OpportunitySql[]>(
    `SELECT o.id, o.demand_id, o.title, o.status, o.summary, d.title AS demand_title
     FROM opportunities o
     LEFT JOIN demands d ON d.id = o.demand_id
     ORDER BY o.id`
  );
  const [scores] = await conn.query<ScoreSql[]>(
    `SELECT id, opportunity_id, dimension, score, rationale, origin, is_current
     FROM opportunity_scores ORDER BY id`
  );
  const grouped = new Map<number, Map<string, StoredScore[]>>();
  for (const row of scores) {
    if (row.origin !== "objective" && row.origin !== "ai" && row.origin !== "human") continue;
    if (!(DIMENSIONS as readonly string[]).includes(row.dimension)) continue;
    const byOpportunity = grouped.get(asId(row.opportunity_id)) ?? new Map<string, StoredScore[]>();
    const list = byOpportunity.get(row.dimension) ?? [];
    list.push({
      id: asId(row.id),
      origin: row.origin,
      score: row.score == null ? null : Number(row.score),
      rationale: row.rationale,
      isCurrent: Number(row.is_current) === 1,
    });
    byOpportunity.set(row.dimension, list);
    grouped.set(asId(row.opportunity_id), byOpportunity);
  }
  return items.map((item) => {
    const byDimension = grouped.get(asId(item.id)) ?? new Map<string, StoredScore[]>();
    return {
      id: asId(item.id),
      demandId: asId(item.demand_id),
      demandTitle: item.demand_title,
      title: item.title,
      status: item.status,
      summary: item.summary,
      scores: DIMENSIONS.map((dimension) => adoptedScore(byDimension.get(dimension) ?? [])?.score ?? null),
    };
  });
}

export async function loadDemandTitle(conn: Connection, demandId: number): Promise<string | null> {
  const [rows] = await conn.query<TitleSql[]>(`SELECT title FROM demands WHERE id = ?`, [demandId]);
  return rows[0]?.title ?? null;
}

export interface SearchBatchSummary {
  id: number;
  kind: string | null;
  target: string;
  status: string;
  startedAt: string;
  stopReason: string | null;
  noteCount: number;
}

export interface SearchEventRow {
  operation: string;
  status: string;
  requestKey: string | null;
  errorMessage: string | null;
  collectedAt: string;
}

export interface SearchNoteRow {
  noteId: string;
  title: string | null;
  webUrl: string | null;
  author: string | null;
  liked: number | null;
  collected: number | null;
  commentCount: number | null;
  shares: number | null;
}

export interface SearchBatchDetail extends SearchBatchSummary {
  pageLimit: number | null;
  maxNotes: number;
  paceMs: number;
  commentPages: number;
  events: SearchEventRow[];
  notes: SearchNoteRow[];
}

export async function loadSearchBatches(conn: Connection): Promise<SearchBatchSummary[]> {
  const [rows] = await conn.query<BatchSql[]>(batchSql("ORDER BY b.id DESC"));
  return rows.map(summaryOf);
}

export async function loadSearchBatch(conn: Connection, id: number): Promise<SearchBatchDetail | null> {
  const [rows] = await conn.query<BatchSql[]>(`${batchSql("WHERE b.id = ?")} LIMIT 1`, [id]);
  const row = rows[0];
  if (!row) return null;
  const [events] = await conn.query<EventSql[]>(
    `SELECT operation, status, request_key, error_message, collected_at
     FROM collect_events WHERE batch_id = ? ORDER BY collected_at, id`,
    [id]
  );
  const [notes] = await conn.query<ResultSql[]>(
    `SELECT n.note_id, n.title, n.web_url, a.nickname,
            m.liked_count, m.collected_count, m.comment_count, m.share_count
     FROM note_metrics m
     JOIN notes n ON n.id = m.note_id
     LEFT JOIN authors a ON a.id = n.author_id
     WHERE m.batch_id = ?
     ORDER BY m.id`,
    [id]
  );
  return {
    ...summaryOf(row),
    pageLimit: row.page_limit == null ? null : asId(row.page_limit),
    maxNotes: asId(row.max_notes),
    paceMs: asId(row.pace_ms),
    commentPages: asId(row.comment_pages),
    events: events.map((event) => ({
      operation: event.operation,
      status: event.status,
      requestKey: event.request_key,
      errorMessage: event.error_message,
      collectedAt: event.collected_at,
    })),
    notes: notes.map((note) => ({
      noteId: note.note_id,
      title: note.title,
      webUrl: note.web_url,
      author: note.nickname,
      liked: asNullableInt(note.liked_count),
      collected: asNullableInt(note.collected_count),
      commentCount: asNullableInt(note.comment_count),
      shares: asNullableInt(note.share_count),
    })),
  };
}

function batchSql(tail: string): string {
  return `SELECT b.id, b.status, b.started_at, b.stop_reason, b.pace_ms, b.max_notes, b.comment_pages,
            t.kind, t.page_limit, t.target_key, k.\`text\` AS keyword_text, tp.name AS topic_name,
            (SELECT COUNT(*) FROM note_metrics m WHERE m.batch_id = b.id) AS note_count
     FROM collect_batches b
     LEFT JOIN collect_tasks t ON t.id = (
       SELECT MIN(t2.id) FROM collect_tasks t2 WHERE t2.batch_id = b.id
     )
     LEFT JOIN keywords k ON k.id = t.keyword_id
     LEFT JOIN topics tp ON tp.id = t.topic_id
     ${tail}`;
}

function summaryOf(row: BatchSql): SearchBatchSummary {
  return {
    id: asId(row.id),
    kind: row.kind,
    target: targetOf(row),
    status: row.status,
    startedAt: row.started_at,
    stopReason: row.stop_reason,
    noteCount: asId(row.note_count),
  };
}

function targetOf(row: BatchSql): string {
  if (row.kind === "keyword_search") return row.keyword_text || row.target_key || "关键词";
  if (row.kind === "topic_name") return row.topic_name || row.target_key || "话题名";
  if (row.kind === "note") return row.target_key || "笔记";
  if (row.kind === "author") return row.target_key || "作者";
  return "未记录目标";
}

function asId(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function asNullableInt(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

interface NoteSql extends RowDataPacket {
  note_id: string;
  title: string | null;
  body: string | null;
  web_url: string | null;
}

interface OpportunitySql extends RowDataPacket {
  id: number;
  demand_id: number;
  title: string;
  status: string;
  summary: string | null;
  demand_title: string | null;
}

interface ScoreSql extends RowDataPacket {
  id: number;
  opportunity_id: number;
  dimension: string;
  score: number | null;
  rationale: string;
  origin: string;
  is_current: number;
}

interface TitleSql extends RowDataPacket {
  title: string;
}

interface BatchSql extends RowDataPacket {
  id: number;
  status: string;
  started_at: string;
  stop_reason: string | null;
  pace_ms: number;
  max_notes: number;
  comment_pages: number;
  kind: string | null;
  page_limit: number | null;
  target_key: string | null;
  keyword_text: string | null;
  topic_name: string | null;
  note_count: number;
}

interface EventSql extends RowDataPacket {
  operation: string;
  status: string;
  request_key: string | null;
  error_message: string | null;
  collected_at: string;
}

interface ResultSql extends RowDataPacket {
  note_id: string;
  title: string | null;
  web_url: string | null;
  nickname: string | null;
  liked_count: number | null;
  collected_count: number | null;
  comment_count: number | null;
  share_count: number | null;
}
