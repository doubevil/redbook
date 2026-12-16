import type { Connection, RowDataPacket } from "mysql2/promise";
import { formatIdenticalProblems, groupIdenticalProblems, normalizeProblem, type IdenticalProblemGroup } from "./cluster.js";

/**
 * Read-only report. Heat and demand signals stay in separate columns.
 * A keyword is ordered by commenter problem rows, and likes are not a rank.
 * Problem rows are unconfirmed or confirmed, have a non-empty problem, still match
 * the note or comment hash, and are not covered by a later reject review.
 */

const PROBLEM_STATUSES = new Set(["unconfirmed", "confirmed"]);
const PAYMENT_HITS = new Set(["seeking_paid", "paid"]);
const PAYMENT_VALUES = new Set(["none", "seeking_free", "seeking_paid", "paid"]);
const SEEKING_VALUES = new Set(["no", "yes"]);
const STATUS_VALUES = new Set(["not_a_demand", "unconfirmed", "confirmed", "rejected"]);

export interface Heat {
  liked: number | null;
  collected: number | null;
  commentCount: number | null;
  shares: number | null;
}

export interface SignalCounts {
  commenterProblems: number;
  authorProblems: number;
  paymentSignals: number;
  seekingYes: number;
  seekingNo: number;
  seekingUnknown: number;
  skippedComments: number;
  rejected: number;
  stale: number;
}

export interface KeywordStat extends SignalCounts {
  keywordId: number;
  keyword: string;
  noteCount: number;
  heat: Heat;
  trend: string;
}

export interface NoteStat extends SignalCounts {
  noteId: string;
  time: string;
  timeBasis: "published_at" | "first_seen_at";
  heat: Heat;
  trend: string;
}

export interface DemandStat {
  demandId: number;
  title: string;
  /** Distinct comment ids on human evidence that follows a merge to this open demand. */
  commentEvidence: number;
  researchStatus?: string;
}

export interface StatsSummary extends SignalCounts {
  demandsWithBoth: number;
  distinctNotes: number;
}

export interface StatsReport {
  keywords: KeywordStat[];
  notes: NoteStat[];
  demands: DemandStat[];
  unmerged: IdenticalProblemGroup[];
  summary: StatsSummary;
}

interface DemandNode {
  id: number;
  title: string;
  status: string;
  mergedIntoId: number | null;
  researchStatus: string;
}

interface Signal {
  id: number;
  notePk: number;
  speakerRole: "author_voice" | "commenter";
  status: string;
  problem: string | null;
  seeking: "yes" | "no" | null;
  payment: string | null;
  stale: boolean;
  commentId: string | null;
}

interface ReviewRow {
  action: string;
  editedJson: string | null;
}

const EMPTY_HEAT: Heat = { liked: null, collected: null, commentCount: null, shares: null };

export function heatText(value: number | null): string {
  return value == null ? "未知" : String(value);
}

/** One snapshot has no direction. Two snapshots show the first and last counts, not a rate. */
export function formatTrend(points: readonly Heat[]): string {
  if (points.length < 2) return "样本不足";
  const first = points[0]!;
  const last = points[points.length - 1]!;
  return [
    `点赞 ${heatText(first.liked)} → ${heatText(last.liked)}`,
    `收藏 ${heatText(first.collected)} → ${heatText(last.collected)}`,
    `评论 ${heatText(first.commentCount)} → ${heatText(last.commentCount)}`,
    `分享 ${heatText(first.shares)} → ${heatText(last.shares)}`,
  ].join("；");
}

export function keywordTrendText(trends: readonly string[]): string {
  if (trends.length === 0 || trends.every((trend) => trend === "样本不足")) return "样本不足";
  return "见笔记";
}

/** A missing count on any note makes that column unknown, so a partial sum is not shown as heat. */
export function combineHeat(rows: readonly Heat[]): Heat {
  return {
    liked: sumKnown(rows.map((row) => row.liked)),
    collected: sumKnown(rows.map((row) => row.collected)),
    commentCount: sumKnown(rows.map((row) => row.commentCount)),
    shares: sumKnown(rows.map((row) => row.shares)),
  };
}

export function formatStats(report: StatsReport): string {
  const lines = ["关键词", "排序: 评论者问题"];
  if (report.keywords.length === 0) lines.push("无");
  for (const row of report.keywords) lines.push(keywordBlock(row));
  lines.push("笔记");
  if (report.notes.length === 0) lines.push("无");
  for (const row of report.notes) lines.push(noteBlock(row));
  lines.push("需求");
  if (report.demands.length === 0) lines.push("无");
  for (const row of report.demands) {
    lines.push([`demand: ${row.demandId}`, `title: ${oneLine(row.title)}`, `评论证据: ${row.commentEvidence}`].join("\n"));
  }
  lines.push("尚未归并");
  lines.push(formatIdenticalProblems(report.unmerged));
  lines.push("汇总");
  lines.push(summaryBlock(report.summary));
  return lines.join("\n");
}

export async function loadStats(conn: Connection): Promise<StatsReport> {
  const keywords = await loadKeywords(conn);
  const sources = await loadSources(conn);
  const notes = await loadNotes(conn);
  const comments = await loadComments(conn);
  const metrics = await loadMetrics(conn);
  const extractions = await loadExtractions(conn);
  const reviews = await loadReviews(conn);
  const demands = await loadDemands(conn);
  const evidence = await loadEvidence(conn);
  return buildReport({ keywords, sources, notes, comments, metrics, extractions, reviews, demands, evidence });
}

export type DemandSignalCount =
  | { state: "missing" }
  | { state: "closed"; status: string }
  | { state: "open"; commentEvidence: number; paymentComments: number };

/**
 * Counts for one open demand, using the same review, hash, role, and payment filters as this report.
 * commentEvidence matches 评论证据: distinct comment ids on human-linked problem rows, including rows
 * merged into this demand. paymentComments is the same inclusion rule as 付费信号, scoped to that
 * evidence and counted once per comment id.
 */
export async function countDemandSignals(conn: Connection, demandId: number): Promise<DemandSignalCount> {
  const demands = await loadDemands(conn);
  const demand = demands.get(demandId);
  if (!demand) return { state: "missing" };
  if (demand.status !== "open") return { state: "closed", status: demand.status };

  const notes = new Map((await loadNotes(conn)).map((row) => [row.id, row]));
  const comments = new Map((await loadComments(conn)).map((row) => [row.id, row]));
  const reviews = await loadReviews(conn);
  const evidence = await loadEvidence(conn);
  const signals = new Map<number, Signal>();
  for (const row of await loadExtractions(conn)) {
    const signal = toSignal(row, reviews.get(row.id) ?? [], notes, comments);
    if (signal) signals.set(signal.id, signal);
  }

  const commentIds = new Set<string>();
  const paymentIds = new Set<string>();
  for (const row of evidence) {
    if (row.linkedBy !== "human") continue;
    if (retainedId(row.demandId, demands) !== demandId) continue;
    const signal = signals.get(row.extractionId);
    if (!signal || signal.speakerRole !== "commenter" || !signal.commentId) continue;
    if (isProblem(signal)) commentIds.add(signal.commentId);
    if (disposition(signal) === "active" && signal.payment != null && PAYMENT_HITS.has(signal.payment)) {
      paymentIds.add(signal.commentId);
    }
  }
  return { state: "open", commentEvidence: commentIds.size, paymentComments: paymentIds.size };
}

function keywordBlock(row: KeywordStat): string {
  return [
    `keyword: ${oneLine(row.keyword)}`,
    `评论者问题: ${row.commenterProblems}`,
    `作者自述: ${row.authorProblems}`,
    `付费信号: ${row.paymentSignals}`,
    `主动寻找: ${row.seekingYes}`,
    `寻找为否: ${row.seekingNo}`,
    `寻找未知: ${row.seekingUnknown}`,
    `笔记数: ${row.noteCount}`,
    heatLines(row.heat),
    `趋势: ${row.trend}`,
  ].join("\n");
}

function noteBlock(row: NoteStat): string {
  return [
    `note_id: ${oneLine(row.noteId)}`,
    `时间: ${oneLine(row.time)}`,
    `时间依据: ${row.timeBasis}`,
    `作者自述: ${row.authorProblems}`,
    `评论者问题: ${row.commenterProblems}`,
    `评论者付费信号: ${row.paymentSignals}`,
    `已跳过评论: ${row.skippedComments}`,
    `哈希已过期: ${row.stale}`,
    heatLines(row.heat),
    `趋势: ${row.trend}`,
  ].join("\n");
}

function summaryBlock(row: StatsSummary): string {
  return [
    `作者自述: ${row.authorProblems}`,
    `评论者问题: ${row.commenterProblems}`,
    `两边都出现的需求: ${row.demandsWithBoth}`,
    `主动寻找: ${row.seekingYes}`,
    `寻找为否: ${row.seekingNo}`,
    `寻找未知: ${row.seekingUnknown}`,
    `已跳过评论: ${row.skippedComments}`,
    `已拒绝抽取: ${row.rejected}`,
    `哈希已过期: ${row.stale}`,
    `去重笔记数: ${row.distinctNotes}`,
  ].join("\n");
}

function heatLines(heat: Heat): string {
  return [
    `热度点赞: ${heatText(heat.liked)}`,
    `热度收藏: ${heatText(heat.collected)}`,
    `热度评论: ${heatText(heat.commentCount)}`,
    `热度分享: ${heatText(heat.shares)}`,
  ].join("\n");
}

interface KeywordRecord {
  id: number;
  text: string;
}

interface SourceRecord {
  notePk: number;
  keywordId: number;
}

interface NoteRecord {
  id: number;
  noteId: string;
  publishedAt: string | null;
  firstSeenAt: string;
  contentHash: string;
}

interface CommentRecord {
  id: number;
  commentId: string;
  contentHash: string;
}

interface MetricPoint {
  id: number;
  collectedAt: string;
  heat: Heat;
}

interface ExtractionRecord {
  id: number;
  sourceKind: string;
  notePk: number | null;
  commentPk: number | null;
  speakerRole: string;
  contentHash: string;
  problem: string | null;
  seeking: string | null;
  payment: string | null;
  status: string;
}

interface EvidenceRecord {
  demandId: number;
  extractionId: number;
  linkedBy: string;
}

function buildReport(input: {
  keywords: KeywordRecord[];
  sources: SourceRecord[];
  notes: NoteRecord[];
  comments: CommentRecord[];
  metrics: Map<number, MetricPoint[]>;
  extractions: ExtractionRecord[];
  reviews: Map<number, ReviewRow[]>;
  demands: Map<number, DemandNode>;
  evidence: EvidenceRecord[];
}): StatsReport {
  const keywordById = new Map(input.keywords.map((row) => [row.id, row]));
  const notesById = new Map(input.notes.map((row) => [row.id, row]));
  const commentsById = new Map(input.comments.map((row) => [row.id, row]));
  const keywordsByNote = new Map<number, Set<number>>();
  for (const source of input.sources) {
    if (!keywordById.has(source.keywordId) || !notesById.has(source.notePk)) continue;
    const ids = keywordsByNote.get(source.notePk) ?? new Set<number>();
    ids.add(source.keywordId);
    keywordsByNote.set(source.notePk, ids);
  }

  const signals = input.extractions.flatMap((row) => {
    const signal = toSignal(row, input.reviews.get(row.id) ?? [], notesById, commentsById);
    return signal ? [signal] : [];
  });

  const summary = emptyCounts();
  const countsByNote = new Map<number, SignalCounts>();
  for (const note of input.notes) countsByNote.set(note.id, emptyCounts());
  const keywordIds = [...new Set([...keywordsByNote.values()].flatMap((ids) => [...ids]))];
  const countsByKeyword = new Map<number, SignalCounts>();
  for (const keywordId of keywordIds) countsByKeyword.set(keywordId, emptyCounts());

  for (const signal of signals) {
    addSignal(summary, signal);
    const noteCounts = countsByNote.get(signal.notePk);
    if (noteCounts) addSignal(noteCounts, signal);
    for (const keywordId of keywordsByNote.get(signal.notePk) ?? []) {
      const keywordCounts = countsByKeyword.get(keywordId);
      if (keywordCounts) addSignal(keywordCounts, signal);
    }
  }

  const noteStatByPk = new Map<number, NoteStat>();
  for (const note of input.notes) {
    const series = input.metrics.get(note.id) ?? [];
    const published = present(note.publishedAt);
    noteStatByPk.set(note.id, {
      ...countsByNote.get(note.id)!,
      noteId: note.noteId,
      time: published ?? note.firstSeenAt,
      timeBasis: published ? "published_at" : "first_seen_at",
      heat: series.length === 0 ? EMPTY_HEAT : series[series.length - 1]!.heat,
      trend: formatTrend(series.map((point) => point.heat)),
    });
  }
  const noteStats = [...noteStatByPk.values()].sort(
    (a, b) => b.commenterProblems - a.commenterProblems || a.noteId.localeCompare(b.noteId)
  );

  const keywords = keywordIds.map((keywordId) => {
    const memberIds = [...keywordsByNote.entries()].filter((entry) => entry[1].has(keywordId)).map((entry) => entry[0]);
    const memberNotes = memberIds.map((id) => noteStatByPk.get(id)!);
    return {
      ...countsByKeyword.get(keywordId)!,
      keywordId,
      keyword: keywordById.get(keywordId)!.text,
      noteCount: memberIds.length,
      heat: combineHeat(memberNotes.map((note) => note.heat)),
      trend: keywordTrendText(memberNotes.map((note) => note.trend)),
    } satisfies KeywordStat;
  });
  keywords.sort((a, b) => b.commenterProblems - a.commenterProblems || a.keywordId - b.keywordId);

  const demandStats = demandStatsFor(input.demands, input.evidence, signals);
  const linked = linkedProblemIds(input.demands, input.evidence);
  const unmerged = groupIdenticalProblems(
    signals
      .filter((signal) => isProblem(signal) && !linked.has(signal.id))
      .map((signal) => ({ id: signal.id, problem: signal.problem ?? "", quote: null }))
  );

  return {
    keywords,
    notes: noteStats,
    demands: demandStats.rows,
    unmerged,
    summary: {
      ...summary,
      demandsWithBoth: demandStats.both,
      distinctNotes: keywordsByNote.size,
    },
  };
}

function demandStatsFor(
  demands: Map<number, DemandNode>,
  evidence: EvidenceRecord[],
  signals: Signal[]
): { rows: DemandStat[]; both: number } {
  const byExtraction = new Map(signals.map((signal) => [signal.id, signal]));
  const comments = new Map<number, Set<string>>();
  const author = new Map<number, boolean>();
  for (const demand of demands.values()) {
    if (demand.status !== "open") continue;
    comments.set(demand.id, new Set());
    author.set(demand.id, false);
  }
  for (const row of evidence) {
    if (row.linkedBy !== "human") continue;
    const root = retainedId(row.demandId, demands);
    if (root == null) continue;
    const signal = byExtraction.get(row.extractionId);
    if (!signal || !isProblem(signal)) continue;
    if (signal.speakerRole === "author_voice") author.set(root, true);
    if (signal.speakerRole === "commenter" && signal.commentId) comments.get(root)?.add(signal.commentId);
  }
  const rows = [...demands.values()]
    .filter((demand) => demand.status === "open")
    .sort((a, b) => a.id - b.id)
    .map((demand) => ({
      demandId: demand.id,
      title: demand.title,
      commentEvidence: comments.get(demand.id)?.size ?? 0,
      researchStatus: demand.researchStatus,
    }));
  const both = rows.filter((row) => (comments.get(row.demandId)?.size ?? 0) > 0 && author.get(row.demandId) === true).length;
  return { rows, both };
}

function linkedProblemIds(demands: Map<number, DemandNode>, evidence: EvidenceRecord[]): Set<number> {
  const linked = new Set<number>();
  for (const row of evidence) {
    if (row.linkedBy !== "human") continue;
    if (retainedId(row.demandId, demands) == null) continue;
    linked.add(row.extractionId);
  }
  return linked;
}

function retainedId(start: number, demands: Map<number, DemandNode>): number | null {
  const seen = new Set<number>();
  let current = start;
  while (!seen.has(current)) {
    seen.add(current);
    const node = demands.get(current);
    if (!node) return null;
    if (node.status === "merged" && node.mergedIntoId != null) {
      current = node.mergedIntoId;
      continue;
    }
    return node.status === "open" ? node.id : null;
  }
  return null;
}

function toSignal(
  row: ExtractionRecord,
  reviews: readonly ReviewRow[],
  notes: Map<number, NoteRecord>,
  comments: Map<number, CommentRecord>
): Signal | null {
  if (row.notePk == null) return null;
  if (row.speakerRole !== "author_voice" && row.speakerRole !== "commenter") return null;
  const effective = applyReviews(row, reviews);
  const comment = row.commentPk == null ? undefined : comments.get(row.commentPk);
  return {
    id: row.id,
    notePk: row.notePk,
    speakerRole: row.speakerRole === "author_voice" ? "author_voice" : "commenter",
    status: effective.status,
    problem: effective.problem,
    seeking: effective.seeking,
    payment: effective.payment,
    stale: hashStale(row, notes.get(row.notePk), comment),
    commentId: comment?.commentId ?? null,
  };
}

function hashStale(row: ExtractionRecord, note: NoteRecord | undefined, comment: CommentRecord | undefined): boolean {
  if (row.sourceKind === "comment") return comment == null || comment.contentHash !== row.contentHash;
  return note == null || note.contentHash !== row.contentHash;
}

function applyReviews(
  row: ExtractionRecord,
  reviews: readonly ReviewRow[]
): { status: string; problem: string | null; seeking: "yes" | "no" | null; payment: string | null } {
  let status = row.status;
  let problem = row.problem;
  let seeking = seekingValue(row.seeking);
  let payment = row.payment;
  for (const review of reviews) {
    if (review.action === "reject") {
      status = "rejected";
      continue;
    }
    if (review.action === "confirm") {
      status = "confirmed";
      continue;
    }
    if (review.action !== "edit") continue;
    const edited = parseObject(review.editedJson);
    if (!edited) continue;
    if (typeof edited.status === "string" && STATUS_VALUES.has(edited.status)) status = edited.status;
    if (Object.prototype.hasOwnProperty.call(edited, "problem")) problem = textOrNull(edited.problem);
    if (Object.prototype.hasOwnProperty.call(edited, "seeking_solution")) seeking = seekingValue(edited.seeking_solution);
    if (Object.prototype.hasOwnProperty.call(edited, "payment_signal")) {
      payment = enumOrEmpty(edited.payment_signal, PAYMENT_VALUES);
    }
  }
  return { status, problem, seeking, payment };
}

function addSignal(counts: SignalCounts, signal: Signal): void {
  const kind = disposition(signal);
  if (kind === "stale") {
    counts.stale += 1;
    return;
  }
  if (kind === "rejected") {
    counts.rejected += 1;
    return;
  }
  if (kind === "skipped") {
    if (signal.speakerRole === "commenter") counts.skippedComments += 1;
    return;
  }
  if (isProblem(signal)) {
    if (signal.speakerRole === "commenter") counts.commenterProblems += 1;
    if (signal.speakerRole === "author_voice") counts.authorProblems += 1;
  }
  if (signal.speakerRole === "commenter" && signal.payment != null && PAYMENT_HITS.has(signal.payment)) {
    counts.paymentSignals += 1;
  }
  if (signal.seeking === "yes") counts.seekingYes += 1;
  else if (signal.seeking === "no") counts.seekingNo += 1;
  else counts.seekingUnknown += 1;
}

function isProblem(signal: Signal): boolean {
  return disposition(signal) === "active" && normalizeProblem(signal.problem ?? "") !== "";
}

function disposition(signal: Signal): "stale" | "rejected" | "skipped" | "active" {
  if (signal.stale) return "stale";
  if (signal.status === "rejected") return "rejected";
  if (signal.status === "not_a_demand") return "skipped";
  if (PROBLEM_STATUSES.has(signal.status)) return "active";
  return "rejected";
}

function emptyCounts(): SignalCounts {
  return {
    commenterProblems: 0,
    authorProblems: 0,
    paymentSignals: 0,
    seekingYes: 0,
    seekingNo: 0,
    seekingUnknown: 0,
    skippedComments: 0,
    rejected: 0,
    stale: 0,
  };
}

function sumKnown(values: readonly (number | null)[]): number | null {
  if (values.length === 0 || values.some((value) => value == null)) return null;
  let sum = 0;
  for (const value of values) sum += value ?? 0;
  return sum;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

function present(value: string | null): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function seekingValue(value: unknown): "yes" | "no" | null {
  if (value == null || value === "") return null;
  return typeof value === "string" && SEEKING_VALUES.has(value) ? (value as "yes" | "no") : null;
}

function enumOrEmpty(value: unknown, allowed: ReadonlySet<string>): string | null {
  if (value == null || value === "") return null;
  return typeof value === "string" && allowed.has(value) ? value : null;
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function parseObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface KeywordSql extends RowDataPacket {
  id: number;
  keyword_text: string;
}

interface SourceSql extends RowDataPacket {
  note_pk: number;
  keyword_id: number;
}

interface NoteSql extends RowDataPacket {
  id: number;
  note_id: string;
  published_at: string | null;
  first_seen_at: string;
  content_hash: string;
}

interface CommentSql extends RowDataPacket {
  id: number;
  comment_id: string;
  content_hash: string;
}

interface MetricSql extends RowDataPacket {
  id: number;
  note_pk: number;
  liked_count: number | null;
  collected_count: number | null;
  comment_count: number | null;
  share_count: number | null;
  collected_at: string;
}

interface ExtractionSql extends RowDataPacket {
  id: number;
  source_kind: string;
  note_pk: number | null;
  comment_pk: number | null;
  speaker_role: string;
  content_hash: string;
  problem: string | null;
  seeking_solution: string | null;
  payment_signal: string | null;
  status: string;
}

interface ReviewSql extends RowDataPacket {
  extraction_id: number;
  action: string;
  edited_json: string | null;
}

interface DemandSql extends RowDataPacket {
  id: number;
  title: string;
  status: string;
  merged_into_id: number | null;
  research_status: string | null;
}

interface EvidenceSql extends RowDataPacket {
  demand_id: number;
  extraction_id: number;
  linked_by: string;
}

async function loadKeywords(conn: Connection): Promise<KeywordRecord[]> {
  const [rows] = await conn.query<KeywordSql[]>(`SELECT id, \`text\` AS keyword_text FROM keywords ORDER BY id`);
  return rows.map((row) => ({ id: asId(row.id), text: row.keyword_text }));
}

async function loadSources(conn: Connection): Promise<SourceRecord[]> {
  const [rows] = await conn.query<SourceSql[]>(
    `SELECT note_id AS note_pk, keyword_id FROM note_sources WHERE keyword_id IS NOT NULL`
  );
  return rows.map((row) => ({ notePk: asId(row.note_pk), keywordId: asId(row.keyword_id) }));
}

async function loadNotes(conn: Connection): Promise<NoteRecord[]> {
  const [rows] = await conn.query<NoteSql[]>(
    `SELECT id, note_id, published_at, first_seen_at, content_hash FROM notes ORDER BY id`
  );
  return rows.map((row) => ({
    id: asId(row.id),
    noteId: row.note_id,
    publishedAt: row.published_at,
    firstSeenAt: row.first_seen_at,
    contentHash: row.content_hash,
  }));
}

async function loadComments(conn: Connection): Promise<CommentRecord[]> {
  const [rows] = await conn.query<CommentSql[]>(`SELECT id, comment_id, content_hash FROM comments`);
  return rows.map((row) => ({ id: asId(row.id), commentId: row.comment_id, contentHash: row.content_hash }));
}

async function loadMetrics(conn: Connection): Promise<Map<number, MetricPoint[]>> {
  const [rows] = await conn.query<MetricSql[]>(
    `SELECT id, note_id AS note_pk, liked_count, collected_count, comment_count, share_count, collected_at
     FROM note_metrics`
  );
  const grouped = new Map<number, MetricPoint[]>();
  for (const row of rows) {
    const notePk = asId(row.note_pk);
    const points = grouped.get(notePk) ?? [];
    points.push({
      id: asId(row.id),
      collectedAt: row.collected_at,
      heat: {
        liked: intOrNull(row.liked_count),
        collected: intOrNull(row.collected_count),
        commentCount: intOrNull(row.comment_count),
        shares: intOrNull(row.share_count),
      },
    });
    grouped.set(notePk, points);
  }
  for (const points of grouped.values()) {
    points.sort((a, b) => a.collectedAt.localeCompare(b.collectedAt) || a.id - b.id);
  }
  return grouped;
}

async function loadExtractions(conn: Connection): Promise<ExtractionRecord[]> {
  const [rows] = await conn.query<ExtractionSql[]>(
    `SELECT id, source_kind, note_pk, comment_pk, speaker_role, content_hash, problem,
            seeking_solution, payment_signal, status
     FROM extractions ORDER BY id`
  );
  return rows.map((row) => ({
    id: asId(row.id),
    sourceKind: row.source_kind,
    notePk: row.note_pk == null ? null : asId(row.note_pk),
    commentPk: row.comment_pk == null ? null : asId(row.comment_pk),
    speakerRole: row.speaker_role,
    contentHash: row.content_hash,
    problem: row.problem,
    seeking: row.seeking_solution,
    payment: row.payment_signal,
    status: row.status,
  }));
}

async function loadReviews(conn: Connection): Promise<Map<number, ReviewRow[]>> {
  const [rows] = await conn.query<ReviewSql[]>(
    `SELECT extraction_id, action, edited_json FROM extraction_reviews ORDER BY id`
  );
  const grouped = new Map<number, ReviewRow[]>();
  for (const row of rows) {
    const id = asId(row.extraction_id);
    const list = grouped.get(id) ?? [];
    list.push({ action: row.action, editedJson: row.edited_json });
    grouped.set(id, list);
  }
  return grouped;
}

async function loadDemands(conn: Connection): Promise<Map<number, DemandNode>> {
  const [rows] = await conn.query<DemandSql[]>(
    `SELECT id, title, status, merged_into_id, research_status FROM demands ORDER BY id`
  );
  const demands = new Map<number, DemandNode>();
  for (const row of rows) {
    demands.set(asId(row.id), {
      id: asId(row.id),
      title: row.title,
      status: row.status,
      mergedIntoId: row.merged_into_id == null ? null : asId(row.merged_into_id),
      researchStatus: row.research_status ?? "pending",
    });
  }
  return demands;
}

async function loadEvidence(conn: Connection): Promise<EvidenceRecord[]> {
  const [rows] = await conn.query<EvidenceSql[]>(
    `SELECT demand_id, extraction_id, linked_by FROM demand_evidence ORDER BY id`
  );
  return rows.map((row) => ({
    demandId: asId(row.demand_id),
    extractionId: asId(row.extraction_id),
    linkedBy: row.linked_by,
  }));
}

function asId(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function intOrNull(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
  return null;
}
