import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { reconcileCandidates } from "./candidates.js";
import type { ModelProvider } from "./provider.js";
import { quoteMatches } from "./rules.js";

export const DEFAULT_ANALYZE_LIMIT = 20;
export const EXTRACTION_SCHEMA_NAME = "demand_extraction";

const AI_STATUSES = ["not_a_demand", "unconfirmed"] as const;
const REVIEW_STATUSES = ["not_a_demand", "unconfirmed", "confirmed", "rejected"] as const;
const FREQUENCY = ["once", "recurring", "chronic"] as const;
const SEVERITY = ["low", "medium", "high"] as const;
const SEEKING = ["no", "yes"] as const;
const PAYMENT = ["none", "seeking_free", "seeking_paid", "paid"] as const;
const CONFIDENCE = ["low", "medium", "high"] as const;

const EDIT_FIELDS = [
  "persona",
  "problem",
  "scene",
  "desired_outcome",
  "frequency_hint",
  "severity_hint",
  "current_solution",
  "solution_gap",
  "seeking_solution",
  "payment_signal",
  "quote",
  "status",
  "confidence",
  "speaker_role",
] as const;

type SpeakerRole = "author_voice" | "commenter";
type AiStatus = (typeof AI_STATUSES)[number];
type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

export interface ExtractSource {
  sourceKind: "note" | "comment";
  notePk: number;
  commentPk: number | null;
  contentHash: string;
  speakerRole: SpeakerRole;
  noteTitle: string | null;
  /** Comment content, or the note title and body. Quote is checked against quoteParts, not this string. */
  text: string;
  quoteParts: Array<string | null>;
}

export interface AcceptedExtraction {
  speakerRole: SpeakerRole;
  persona: string | null;
  problem: string | null;
  scene: string | null;
  desiredOutcome: string | null;
  frequencyHint: (typeof FREQUENCY)[number] | null;
  severityHint: (typeof SEVERITY)[number] | null;
  currentSolution: string | null;
  solutionGap: string | null;
  seekingSolution: (typeof SEEKING)[number] | null;
  paymentSignal: (typeof PAYMENT)[number] | null;
  quote: string;
  status: AiStatus;
  confidence: (typeof CONFIDENCE)[number] | null;
}

export interface AnalyzePlan {
  items: ExtractSource[];
  charCount: number;
  skipped: number;
}

export interface AiExtractResult {
  runId: number;
  status: "succeeded" | "partial" | "failed";
  inserted: number;
  skipped: number;
  rejected: number;
}

export type ReviewAction = "confirm" | "reject" | "edit";

/**
 * Constraints the model is allowed to satisfy. It does not ask for a market score.
 * Bump DEFAULT_PROMPT_VERSION in provider.ts when this text changes.
 */
export function systemPrompt(): string {
  return [
    `只根据给定正文作答，并且只输出一个 JSON 对象（${EXTRACTION_SCHEMA_NAME}）。`,
    "无法确定的键返回 null。不要用空字符串。没有证据就不要补全用户、场景或做法。",
    "problem 保持中立，不要在抽取阶段指定产品形态，除非原文自己说了。",
    "quote 必须从输入正文逐字复制，并且是其中一段连续原文。",
    "笔记的 speaker_role 是 author_voice，评论的 speaker_role 是 commenter。",
    "不得把作者的说法写成评论者证据。",
    "status 只能是 not_a_demand 或 unconfirmed。",
    "不要输出市场容量、收入预测或总分。",
    "字段：speaker_role, persona, problem, scene, desired_outcome, frequency_hint, severity_hint, current_solution, solution_gap, seeking_solution, payment_signal, quote, status, confidence。",
    "frequency_hint 只能是 once、recurring、chronic 或 null。",
    "severity_hint 只能是 low、medium、high 或 null。",
    "seeking_solution 只能是 yes、no 或 null。",
    "payment_signal 只能是 none、seeking_free、seeking_paid、paid 或 null。",
    "confidence 只能是 low、medium、high 或 null。",
  ].join("\n");
}

/** Speaker role, the note title, and the text under analysis. Nothing else. */
export function userPrompt(source: Pick<ExtractSource, "speakerRole" | "noteTitle" | "text">): string {
  return [`speaker_role: ${source.speakerRole}`, `note_title: ${source.noteTitle ?? ""}`, "text:", source.text].join("\n");
}

export function formatPlan(args: {
  baseUrl: string;
  local: boolean;
  items: number;
  charCount: number;
  skipped: number;
}): string {
  const sent = `将向 ${args.baseUrl} 发送 ${args.items} 段文本（${args.charCount} 字）。`;
  const price = args.local ? "本次使用本机接口，不估算费用。" : "";
  const skip = args.skipped > 0 ? `已跳过 ${args.skipped} 条相同模型与提示词版本的抽取。` : "";
  return `${sent}${price}${skip}\n没有 --yes，尚未发送。`;
}

export function parseModelExtraction(
  raw: string,
  source: { speakerRole: SpeakerRole; quoteParts: Array<string | null> }
): Parsed<AcceptedExtraction> {
  const obj = readModelObject(raw);
  if (!obj.ok) return obj;
  if (obj.value.speaker_role !== source.speakerRole) {
    return { ok: false, reason: "speaker_role does not match the source" };
  }

  const persona = textField(obj.value, "persona");
  if (!persona.ok) return persona;
  const problem = textField(obj.value, "problem");
  if (!problem.ok) return problem;
  const scene = textField(obj.value, "scene");
  if (!scene.ok) return scene;
  const desiredOutcome = textField(obj.value, "desired_outcome");
  if (!desiredOutcome.ok) return desiredOutcome;
  const currentSolution = textField(obj.value, "current_solution");
  if (!currentSolution.ok) return currentSolution;
  const solutionGap = textField(obj.value, "solution_gap");
  if (!solutionGap.ok) return solutionGap;
  const frequencyHint = enumField(obj.value, "frequency_hint", FREQUENCY);
  if (!frequencyHint.ok) return frequencyHint;
  const severityHint = enumField(obj.value, "severity_hint", SEVERITY);
  if (!severityHint.ok) return severityHint;
  const seekingSolution = enumField(obj.value, "seeking_solution", SEEKING);
  if (!seekingSolution.ok) return seekingSolution;
  const paymentSignal = enumField(obj.value, "payment_signal", PAYMENT);
  if (!paymentSignal.ok) return paymentSignal;
  const confidence = enumField(obj.value, "confidence", CONFIDENCE);
  if (!confidence.ok) return confidence;

  const status = obj.value.status;
  if (typeof status !== "string" || !includes(AI_STATUSES, status)) {
    return { ok: false, reason: "status is not allowed for a model extraction" };
  }
  if (typeof obj.value.quote !== "string") return { ok: false, reason: "quote is not an allowed value" };
  if (!quoteMatches(obj.value.quote, source.quoteParts)) {
    return { ok: false, reason: "quote is not a contiguous substring of the source" };
  }

  return {
    ok: true,
    value: {
      speakerRole: source.speakerRole,
      persona: persona.value,
      problem: problem.value,
      scene: scene.value,
      desiredOutcome: desiredOutcome.value,
      frequencyHint: frequencyHint.value,
      severityHint: severityHint.value,
      currentSolution: currentSolution.value,
      solutionGap: solutionGap.value,
      seekingSolution: seekingSolution.value,
      paymentSignal: paymentSignal.value,
      quote: obj.value.quote,
      status,
      confidence: confidence.value,
    },
  };
}

export interface PlanOptions {
  noteIds: string[];
  limit: number;
  model: string;
  promptVersion: string;
}

/**
 * Comments whose latest rule label for the current text is unconfirmed, plus notes
 * the caller named. Identical text already extracted for this model and prompt version is skipped.
 * Note bodies are not included unless that note was named.
 */
export interface AiQueueItem {
  text: string;
  notePk?: number;
  href?: string;
  sourceLabel?: string;
}

export interface AiResultItem {
  id: number;
  status: string;
  problem: string | null;
  quote: string | null;
  notePk?: number | null;
  href?: string;
  sourceLabel?: string;
}

/** What the research page shows before and after a model pass. */
export interface AiResearchView {
  pending: AiQueueItem[];
  skipped: number;
  results: AiResultItem[];
}

export async function loadAiResearchView(
  conn: Connection,
  model: string,
  promptVersion: string
): Promise<AiResearchView> {
  const plan = await planAiExtract(conn, { noteIds: [], limit: 100, model, promptVersion });
  const [rows] = await conn.query<Array<RowDataPacket & AiResultItem & { note_pk: number | null }>>(
    `SELECT e.id, e.status, e.problem, e.quote, e.note_pk
     FROM extractions e
     INNER JOIN analysis_runs r ON r.id = e.run_id
     WHERE e.origin = 'ai' AND r.model = ? AND r.prompt_version = ?
     ORDER BY e.id`,
    [model, promptVersion]
  );
  return {
    pending: plan.items.map((item) => ({ text: item.text, notePk: item.notePk })),
    skipped: plan.skipped,
    results: rows.map((row) => ({
      id: row.id,
      status: row.status,
      problem: row.problem,
      quote: row.quote,
      notePk: row.note_pk,
    })),
  };
}

export async function planAiExtract(conn: Connection, options: PlanOptions): Promise<AnalyzePlan> {
  const noteIds = [...new Set(options.noteIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  const [comments] = await conn.query<CommentCandidateRow[]>(
    `SELECT c.id AS comment_pk, c.note_id AS note_pk, c.content, c.content_hash, n.title AS note_title
     FROM comments c
     INNER JOIN notes n ON n.id = c.note_id
     WHERE (
       SELECT e.status
       FROM extractions e
       WHERE e.comment_pk = c.id
         AND e.origin = 'rule'
         AND e.source_kind = 'comment'
         AND e.content_hash = c.content_hash
       ORDER BY e.id DESC
       LIMIT 1
     ) = 'unconfirmed'
     ORDER BY c.id`
  );
  const named = await loadNamedNotes(conn, noteIds);
  const byNoteId = new Map(named.map((row) => [row.note_id, row]));
  const missing = noteIds.filter((id) => !byNoteId.has(id));
  if (missing.length > 0) throw new Error(`Unknown note id: ${missing.join(", ")}.`);

  const ordered = [
    ...noteIds.map((id) => toNoteSource(byNoteId.get(id)!)),
    ...comments.map((row) => toCommentSource(row)),
  ];
  const analyzed = await analyzedKeys(conn, options.model, options.promptVersion);
  const seen = new Set<string>();
  const pending: ExtractSource[] = [];
  let skipped = 0;
  for (const item of ordered) {
    const key = sourceKey(item.sourceKind, item.contentHash);
    if (seen.has(key) || analyzed.has(key)) {
      skipped += 1;
      seen.add(key);
      continue;
    }
    seen.add(key);
    pending.push(item);
  }

  const items = pending.slice(0, options.limit);
  return { items, charCount: payloadChars(items), skipped };
}

export async function runAiExtract(
  conn: Connection,
  provider: ModelProvider,
  options: Omit<PlanOptions, "model"> & { now?: () => string }
): Promise<AiExtractResult> {
  const plan = await planAiExtract(conn, { ...options, model: provider.model });
  const now = options.now ?? (() => new Date().toISOString());
  const startedAt = now();
  const runId = await insertRun(conn, provider, options.promptVersion, plan, startedAt);
  let inserted = 0;
  let rejected = 0;
  const reasons: string[] = [];

  try {
    const system = systemPrompt();
    for (let index = 0; index < plan.items.length; index += 1) {
      const item = plan.items[index]!;
      const place = `${index + 1}/${plan.items.length}`;
      console.error(`模型抽取 ${place} 正在请求 ${provider.model}`);
      let raw: string;
      try {
        raw = await provider.completeJson({ system, user: userPrompt(item), schemaName: EXTRACTION_SCHEMA_NAME });
      } catch (err) {
        rejected += 1;
        const reason = safeRequestReason(err);
        reasons.push(reason);
        console.error(`模型抽取 ${place} 失败：${reason}`);
        continue;
      }
      const parsed = parseModelExtraction(raw, item);
      if (!parsed.ok) {
        rejected += 1;
        reasons.push(parsed.reason);
        console.error(`模型抽取 ${place} 未采用：${parsed.reason}`);
        continue;
      }
      await insertExtraction(conn, runId, item, parsed.value, raw, now());
      inserted += 1;
      console.error(`模型抽取 ${place} 已写入`);
    }

    const status = rejected > 0 ? "partial" : "succeeded";
    await finishRun(conn, runId, status, inserted, rejectionMessage(rejected, reasons), now());
    await reconcileCandidates(conn, now);
    return { runId, status, inserted, skipped: plan.skipped, rejected };
  } catch (err) {
    await finishRun(conn, runId, "failed", inserted, err instanceof Error ? err.message : String(err), now()).catch(
      () => undefined
    );
    throw err;
  }
}

export async function reviewExtraction(
  conn: Connection,
  request: {
    extractionId: number;
    action: ReviewAction;
    edit?: unknown;
    note?: string | null;
    now?: () => string;
  }
): Promise<{ reviewId: number }> {
  const [rows] = await conn.query<ReviewSourceRow[]>(
    `SELECT e.id, e.source_kind, n.title AS note_title, n.body AS note_body, c.content AS comment_content
     FROM extractions e
     LEFT JOIN notes n ON n.id = e.note_pk
     LEFT JOIN comments c ON c.id = e.comment_pk
     WHERE e.id = ?`,
    [request.extractionId]
  );
  const row = rows[0];
  if (!row) throw new Error(`Extraction ${request.extractionId} was not found.`);

  let editedJson: string | null = null;
  if (request.action === "edit") {
    const source = reviewSource(row);
    const normalized = normalizeReviewEdit(request.edit, source);
    if (!normalized.ok) throw new Error(normalized.reason);
    editedJson = normalized.value.json;
  }

  const note = request.note?.trim() ? request.note.trim() : null;
  const createdAt = (request.now ?? (() => new Date().toISOString()))();
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO extraction_reviews (extraction_id, action, edited_json, note, created_at)
     VALUES (?, ?, ?, ?, ?)`,
    [request.extractionId, request.action, editedJson, note, createdAt]
  );
  return { reviewId: result.insertId };
}

function reviewSource(row: ReviewSourceRow): { speakerRole: SpeakerRole; quoteParts: Array<string | null> } {
  if (row.source_kind === "comment") {
    return { speakerRole: "commenter", quoteParts: [row.comment_content] };
  }
  return { speakerRole: "author_voice", quoteParts: [row.note_title, row.note_body] };
}

export function normalizeReviewEdit(
  value: unknown,
  source: { speakerRole: SpeakerRole; quoteParts: Array<string | null> }
): Parsed<{ json: string }> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "--edit must be a JSON object." };
  }
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  if (keys.length === 0) return { ok: false, reason: "--edit must include at least one field." };
  for (const key of keys) {
    if (!includes(EDIT_FIELDS, key)) {
      return { ok: false, reason: key.length > 40 ? "edited_json has a field that cannot be reviewed" : `${key} is not an allowed field` };
    }
  }

  const out: Record<string, unknown> = {};
  for (const key of EDIT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const parsed = normalizeEditField(key, input[key], source);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    out[key] = parsed.value;
  }
  return { ok: true, value: { json: JSON.stringify(out) } };
}

function normalizeEditField(
  key: (typeof EDIT_FIELDS)[number],
  value: unknown,
  source: { speakerRole: SpeakerRole; quoteParts: Array<string | null> }
): Parsed<string | null> {
  if (key === "speaker_role") {
    if (value !== source.speakerRole) return { ok: false, reason: "speaker_role does not match the source" };
    return { ok: true, value: source.speakerRole };
  }
  if (key === "status") {
    if (typeof value !== "string" || !includes(REVIEW_STATUSES, value)) {
      return { ok: false, reason: "status is not an allowed value" };
    }
    return { ok: true, value };
  }
  if (key === "quote") {
    if (value === null || value === "") return { ok: true, value: null };
    if (typeof value !== "string") return { ok: false, reason: "quote is not an allowed value" };
    if (!quoteMatches(value, source.quoteParts)) {
      return { ok: false, reason: "quote is not a contiguous substring of the source" };
    }
    return { ok: true, value };
  }
  if (key === "frequency_hint" || key === "severity_hint" || key === "seeking_solution" || key === "payment_signal" || key === "confidence") {
    const allowed =
      key === "frequency_hint" ? FREQUENCY : key === "severity_hint" ? SEVERITY : key === "seeking_solution" ? SEEKING : key === "payment_signal" ? PAYMENT : CONFIDENCE;
    if (value === null || value === "") return { ok: true, value: null };
    if (typeof value !== "string" || !includes(allowed, value)) return { ok: false, reason: `${key} is not an allowed value` };
    return { ok: true, value };
  }
  const text = editText(value);
  if (!text.ok) return { ok: false, reason: `${key} is not an allowed value` };
  return text;
}

function editText(value: unknown): Parsed<string | null> {
  if (value === null || value === "") return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, reason: "not a string" };
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length === 0 ? null : trimmed };
}

interface CommentCandidateRow extends RowDataPacket {
  comment_pk: number;
  note_pk: number;
  content: string;
  content_hash: string;
  note_title: string | null;
}

interface NoteCandidateRow extends RowDataPacket {
  id: number;
  note_id: string;
  title: string | null;
  body: string | null;
  content_hash: string;
}

interface HashRow extends RowDataPacket {
  source_kind: string;
  content_hash: string;
}

interface ReviewSourceRow extends RowDataPacket {
  id: number;
  source_kind: string;
  note_title: string | null;
  note_body: string | null;
  comment_content: string | null;
}

function toCommentSource(row: CommentCandidateRow): ExtractSource {
  return {
    sourceKind: "comment",
    notePk: row.note_pk,
    commentPk: row.comment_pk,
    contentHash: row.content_hash,
    speakerRole: "commenter",
    noteTitle: row.note_title,
    text: row.content,
    quoteParts: [row.content],
  };
}

function toNoteSource(row: NoteCandidateRow): ExtractSource {
  const text = [row.title, row.body].filter((part): part is string => part != null && part.length > 0).join("\n");
  return {
    sourceKind: "note",
    notePk: row.id,
    commentPk: null,
    contentHash: row.content_hash,
    speakerRole: "author_voice",
    noteTitle: row.title,
    text,
    quoteParts: [row.title, row.body],
  };
}

async function loadNamedNotes(conn: Connection, noteIds: string[]): Promise<NoteCandidateRow[]> {
  if (noteIds.length === 0) return [];
  const marks = noteIds.map(() => "?").join(", ");
  const [rows] = await conn.query<NoteCandidateRow[]>(
    `SELECT id, note_id, title, body, content_hash FROM notes WHERE note_id IN (${marks})`,
    noteIds
  );
  return rows;
}

async function analyzedKeys(conn: Connection, model: string, promptVersion: string): Promise<Set<string>> {
  const [rows] = await conn.query<HashRow[]>(
    `SELECT e.source_kind, e.content_hash
     FROM extractions e
     INNER JOIN analysis_runs r ON r.id = e.run_id
     WHERE e.origin = 'ai' AND r.model = ? AND r.prompt_version = ?`,
    [model, promptVersion]
  );
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.source_kind === "note" || row.source_kind === "comment") keys.add(sourceKey(row.source_kind, row.content_hash));
  }
  return keys;
}

function sourceKey(sourceKind: "note" | "comment", contentHash: string): string {
  return `${sourceKind}\0${contentHash}`;
}

function payloadChars(items: ExtractSource[]): number {
  const system = systemPrompt();
  return items.reduce((sum, item) => sum + system.length + userPrompt(item).length, 0);
}

async function insertRun(
  conn: Connection,
  provider: ModelProvider,
  promptVersion: string,
  plan: AnalyzePlan,
  startedAt: string
): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO analysis_runs
       (kind, provider, model, prompt_version, status, item_count, input_note, error_message, started_at, finished_at)
     VALUES ('ai_extract', ?, ?, ?, 'running', 0, ?, NULL, ?, NULL)`,
    [provider.id, provider.model, promptVersion, `items=${plan.items.length} chars=${plan.charCount} skipped=${plan.skipped}`, startedAt]
  );
  return result.insertId;
}

async function insertExtraction(
  conn: Connection,
  runId: number,
  item: ExtractSource,
  value: AcceptedExtraction,
  raw: string,
  createdAt: string
): Promise<void> {
  await conn.query(
    `INSERT INTO extractions (
       run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
       persona, problem, scene, desired_outcome, frequency_hint, severity_hint,
       current_solution, solution_gap, seeking_solution, payment_signal,
       quote, status, origin, confidence, raw_result, created_at
     ) VALUES (
       ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, 'ai', ?, ?, ?
     )`,
    [
      runId,
      item.sourceKind,
      item.notePk,
      item.commentPk,
      value.speakerRole,
      item.contentHash,
      value.persona,
      value.problem,
      value.scene,
      value.desiredOutcome,
      value.frequencyHint,
      value.severityHint,
      value.currentSolution,
      value.solutionGap,
      value.seekingSolution,
      value.paymentSignal,
      value.quote,
      value.status,
      value.confidence,
      raw,
      createdAt,
    ]
  );
}

async function finishRun(
  conn: Connection,
  runId: number,
  status: "succeeded" | "partial" | "failed",
  itemCount: number,
  errorMessage: string | null,
  finishedAt: string
): Promise<void> {
  await conn.query(
    `UPDATE analysis_runs
     SET status = ?, item_count = ?, error_message = ?, finished_at = ?
     WHERE id = ?`,
    [status, itemCount, errorMessage, finishedAt, runId]
  );
}

function rejectionMessage(count: number, reasons: string[]): string | null {
  if (count === 0) return null;
  return `rejected ${count} item(s): ${[...new Set(reasons)].join("; ")}`;
}

function safeRequestReason(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  if (message.startsWith("Model request failed")) return message.length > 200 ? `${message.slice(0, 200)}…` : message;
  return "model request failed";
}

function readModelObject(raw: string): Parsed<Record<string, unknown>> {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw.trim());
  const text = fenced ? fenced[1]!.trim() : raw.trim();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "model output was not JSON" };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "model output was not a JSON object" };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

function textField(obj: Record<string, unknown>, key: string): Parsed<string | null> {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null || obj[key] === undefined || obj[key] === "") {
    return { ok: true, value: null };
  }
  if (typeof obj[key] !== "string") return { ok: false, reason: `${key} is not an allowed value` };
  const trimmed = (obj[key] as string).trim();
  return { ok: true, value: trimmed.length === 0 ? null : trimmed };
}

function enumField<T extends string>(obj: Record<string, unknown>, key: string, allowed: readonly T[]): Parsed<T | null> {
  if (!Object.prototype.hasOwnProperty.call(obj, key) || obj[key] === null || obj[key] === undefined || obj[key] === "") {
    return { ok: true, value: null };
  }
  const value = obj[key];
  if (typeof value !== "string" || !includes(allowed, value)) return { ok: false, reason: `${key} is not an allowed value` };
  return { ok: true, value };
}

function includes<T extends string>(allowed: readonly T[], value: string): value is T {
  return (allowed as readonly string[]).includes(value);
}
