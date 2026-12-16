import type { Connection } from "mysql2/promise";
import { buildWebUrl, parseNoteUrl } from "../../lib/url.js";
import { classifyCollectStop } from "./collect-stop.js";
import { collectNoteComments } from "./comments.js";
import { COMMENT_HARD_CAP } from "./comment-policy.js";
import {
  finishBatch,
  finishTask,
  insertBatch,
  insertEvent,
  insertTask,
  upsertKeyword,
  upsertTopic,
  type BatchStatus,
  type EventOperation,
  type EventStatus,
  type TaskKind,
} from "../db/collect-repo.js";
import { saveDiscoveredNote, saveNoteDetail, touchNoteLastSeen, upsertAuthor } from "../db/content-repo.js";
import { extractSearchCards, mapNote, unwrapNoteDetail, type NoteDraft } from "./map-note.js";
import { asRecord, isEmptyPayload } from "./parse.js";

export type { TaskKind };
export const DEFAULT_SEARCH_PAGES = 1;
export const DEFAULT_MAX_NOTES = 15;
export const DEFAULT_PACE_MS = 20_000;
export const DEFAULT_COMMENT_PAGES = 1;
export const DEFAULT_AUTHOR_NOTE_LIMIT = 10;
export const SEARCH_PAGE_SIZE = 20;

/** Bounds the search form will accept. Empty fields still use the collector defaults. */
export const SAFE_PAGE_LIMIT = { min: 1, max: 3, value: DEFAULT_SEARCH_PAGES };
export const SAFE_MAX_NOTES = { min: 1, max: 30, value: DEFAULT_MAX_NOTES };
export const SAFE_PACE_MS = { min: 10_000, max: 120_000, value: DEFAULT_PACE_MS };
export const SAFE_COMMENT_PAGES = { min: 1, max: 2, value: DEFAULT_COMMENT_PAGES };

export interface CollectClient {
  platformId: string;
  searchNotes(
    keyword: string,
    page?: number,
    pageSize?: number,
    sort?: "general" | "popularity_descending" | "time_descending",
    noteType?: 0 | 1 | 2
  ): Promise<unknown>;
  getNoteById(noteId: string, xsecToken: string, xsecSource?: string): Promise<unknown>;
  getNoteFromHtml(noteId: string, xsecToken: string): Promise<unknown>;
  getComments(noteId: string, cursor?: string, xsecToken?: string): Promise<unknown>;
  getUserInfo(userId: string, options?: { xsecToken?: string | null; xsecSource?: string | null }): Promise<unknown>;
  getUserNotes(
    userId: string,
    cursor?: string,
    options?: { xsecToken?: string | null; xsecSource?: string | null }
  ): Promise<unknown>;
  searchTopics?(keyword: string): Promise<unknown>;
}

export interface CollectRequest {
  kind: TaskKind;
  target: string;
  comments?: boolean;
  /** Omit to keep the default. Pass a number, including one above the default, only when the user asked. */
  pageLimit?: number;
  maxNotes?: number;
  paceMs?: number;
  commentPages?: number;
}

export interface CollectDeps {
  client: CollectClient;
  conn: Connection;
  sleep?: (ms: number) => Promise<void>;
  now?: () => string;
  log?: (line: string) => void;
  /** Called after the batch and task rows exist, before the first platform request. */
  onStarted?: (batchId: number, taskId: number) => void;
}

export interface CollectResult {
  batchId: number;
  taskId: number;
  status: BatchStatus;
  noteCount: number;
  stopReason: string | null;
}

interface ResolvedLimits {
  pageLimit: number;
  maxNotes: number;
  paceMs: number;
  commentPages: number;
  withAuthor: boolean;
}

interface SelectedNote {
  notePk: number;
  draft: NoteDraft;
}

interface StopInfo {
  reason: string;
  eventStatus: "captcha" | "rate_limited" | "error";
  errorCode: string;
}

interface Run {
  client: CollectClient;
  conn: Connection;
  now: () => string;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  platform: string;
  batchId: number;
  taskId: number;
  keywordId: number | null;
  topicId: number | null;
  limits: ResolvedLimits;
  paceArmed: boolean;
  errors: number;
  stopped: StopInfo | null;
}

export async function runCollect(deps: CollectDeps, request: CollectRequest): Promise<CollectResult> {
  const target = request.target?.trim() ?? "";
  if (!target) throw new Error("Collect target is empty.");
  const limits = resolveLimits(request);
  const now = deps.now ?? (() => new Date().toISOString());
  const startedAt = now();
  const batchId = await insertBatch(deps.conn, {
    label: target,
    paceMs: limits.paceMs,
    maxNotes: limits.maxNotes,
    commentPages: limits.commentPages,
    withAuthor: limits.withAuthor,
    startedAt,
  });

  let taskId = 0;
  let status: Exclude<BatchStatus, "running"> = "succeeded";
  let stopReason: string | null = null;
  let noteCount = 0;

  const run: Run = {
    client: deps.client,
    conn: deps.conn,
    now,
    sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    log: deps.log ?? ((line) => process.stderr.write(`${line}\n`)),
    platform: deps.client.platformId,
    batchId,
    taskId: 0,
    keywordId: null,
    topicId: null,
    limits,
    paceArmed: false,
    errors: 0,
    stopped: null,
  };

  try {
    if (request.kind === "keyword_search") {
      run.keywordId = await upsertKeyword(deps.conn, target, startedAt);
    } else if (request.kind === "topic_name") {
      run.topicId = await upsertTopic(deps.conn, run.platform, target, null, startedAt);
    }

    taskId = await insertTask(deps.conn, {
      batchId,
      kind: request.kind,
      keywordId: run.keywordId,
      topicId: run.topicId,
      targetUrl: request.kind === "note" ? target : null,
      targetKey: request.kind === "note" ? parseNoteUrl(target).noteId : target,
      pageLimit: request.kind === "keyword_search" || request.kind === "topic_name" ? limits.pageLimit : 1,
      createdAt: startedAt,
    });
    run.taskId = taskId;
    deps.onStarted?.(batchId, taskId);

    let searchFailed = false;
    const selected = await discover(run, request.kind, target, () => {
      searchFailed = true;
    });
    noteCount = selected.length;

    if (run.stopped) {
      status = "stopped";
      stopReason = run.stopped.reason;
    } else if (searchFailed && selected.length === 0) {
      status = "failed";
      stopReason = "search failed";
    } else {
      await enrich(run, selected);
      const stopped = readStop(run);
      if (stopped) {
        status = "stopped";
        stopReason = stopped.reason;
      } else if (run.errors > 0) {
        status = "partial";
      }
    }
  } catch (err) {
    const hard = classifyStop(err);
    if (hard) {
      status = "stopped";
      stopReason = hard.reason;
      if (taskId) {
        await insertEvent(deps.conn, {
          batchId,
          taskId,
          operation: "search",
          status: hard.eventStatus,
          requestKey: target,
          errorCode: hard.errorCode,
          errorMessage: clip(hard.reason),
          collectedAt: now(),
        });
      }
    } else {
      status = noteCount > 0 ? "partial" : "failed";
      stopReason = clip(messageOf(err));
    }
  } finally {
    const finishedAt = now();
    if (taskId) await finishTask(deps.conn, taskId, status, stopReason);
    await finishBatch(deps.conn, batchId, status, finishedAt, stopReason);
  }

  run.log(`batch ${batchId} ${status}, ${noteCount} notes`);
  return { batchId, taskId, status, noteCount, stopReason };
}

function resolveLimits(request: CollectRequest): ResolvedLimits {
  const pageLimit = request.pageLimit ?? DEFAULT_SEARCH_PAGES;
  const maxNotes = request.maxNotes ?? (request.kind === "author" ? DEFAULT_AUTHOR_NOTE_LIMIT : DEFAULT_MAX_NOTES);
  const paceMs = request.paceMs ?? DEFAULT_PACE_MS;
  const commentPages = request.comments ? (request.commentPages ?? DEFAULT_COMMENT_PAGES) : 0;
  assertInt("pageLimit", pageLimit, 1);
  assertInt("maxNotes", maxNotes, 1);
  assertInt("paceMs", paceMs, 0);
  if (request.comments) {
    assertInt("commentPages", commentPages, 1);
    if (commentPages > COMMENT_HARD_CAP.maxPages) {
      throw new Error(`commentPages must be an integer from 1 to ${COMMENT_HARD_CAP.maxPages}.`);
    }
  }
  return {
    pageLimit,
    maxNotes,
    paceMs,
    commentPages,
    withAuthor: request.kind === "author",
  };
}

async function discover(run: Run, kind: TaskKind, target: string, onSearchFailure: () => void): Promise<SelectedNote[]> {
  if (kind === "keyword_search") return discoverBySearch(run, target, onSearchFailure);
  if (kind === "topic_name") {
    await resolveTopicId(run, target);
    if (run.stopped) return [];
    return discoverBySearch(run, target, onSearchFailure);
  }
  if (kind === "note") return discoverNote(run, target);
  return discoverAuthor(run, target, onSearchFailure);
}

async function resolveTopicId(run: Run, name: string): Promise<void> {
  if (typeof run.client.searchTopics !== "function") return;
  let result: unknown;
  try {
    result = await run.client.searchTopics(name);
  } catch (err) {
    if (await stopRun(run, err, "search", `topic ${name}`)) return;
    run.errors += 1;
    await event(run, "search", "error", `topic ${name}`, messageOf(err));
    return;
  }
  const platformTopicId = pickPlatformTopicId(result, name);
  if (platformTopicId) {
    run.topicId = await upsertTopic(run.conn, run.platform, name, platformTopicId, run.now());
  }
  await event(run, "search", "ok", `topic ${name}`, null);
}

async function discoverBySearch(run: Run, keyword: string, onSearchFailure: () => void): Promise<SelectedNote[]> {
  const selected: SelectedNote[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= run.limits.pageLimit && selected.length < run.limits.maxNotes; page++) {
    if (page > 1 && run.limits.paceMs > 0) await run.sleep(run.limits.paceMs);
    let pageResult: unknown;
    try {
      pageResult = await run.client.searchNotes(keyword, page, SEARCH_PAGE_SIZE);
    } catch (err) {
      if (await stopRun(run, err, "search", `${keyword} page ${page}`)) return selected;
      run.errors += 1;
      onSearchFailure();
      await event(run, "search", "error", `${keyword} page ${page}`, messageOf(err));
      return selected;
    }
    const cards = extractSearchCards(pageResult);
    await event(run, "search", cards.length === 0 ? "empty" : "ok", `${keyword} page ${page}`, null);
    run.log(`search "${keyword}" page ${page}: ${cards.length} cards`);
    for (const card of cards) {
      if (selected.length >= run.limits.maxNotes) break;
      const saved = await storeCard(run, card, seen, "pc_search", "search");
      if (saved) selected.push(saved);
    }
  }
  return selected;
}

async function discoverNote(run: Run, target: string): Promise<SelectedNote[]> {
  const parsed = parseNoteUrl(target);
  if (!parsed.noteId || parsed.noteId.length > 64) {
    run.errors += 1;
    await event(run, "read_note", "error", target, "note_id is missing or longer than 64 characters");
    return [];
  }
  const webUrl = buildWebUrl(parsed.noteId, parsed.xsecToken, "pc_share");
  const mapped = mapNote(
    {
      note_id: parsed.noteId,
      xsec_token: parsed.xsecToken,
      webUrl,
    },
    { xsecToken: parsed.xsecToken, webSource: "pc_share" }
  );
  if (!mapped.ok) {
    run.errors += 1;
    await event(run, "read_note", "error", target, "missing note_id");
    return [];
  }
  const saved = await persist(run, mapped.draft);
  return [saved];
}

async function discoverAuthor(run: Run, target: string, onSearchFailure: () => void): Promise<SelectedNote[]> {
  const author = parseAuthorTarget(target);
  if (!author.userId || author.userId.length > 64) {
    run.errors += 1;
    onSearchFailure();
    await event(run, "user_info", "error", target, "user id is missing or longer than 64 characters");
    return [];
  }
  const options = {
    xsecToken: author.xsecToken,
    xsecSource: author.xsecToken ? "pc_user" : null,
  };
  try {
    const info = await run.client.getUserInfo(author.userId, options);
    await event(run, "user_info", "ok", author.userId, null);
    const record = asRecord(info);
    await upsertAuthor(run.conn, {
      platform: run.platform,
      userId: author.userId,
      nickname: pickNickname(record),
      rawJson: record ? JSON.stringify(record) : null,
      profileFetchedAt: run.now(),
      seenAt: run.now(),
    });
  } catch (err) {
    if (await stopRun(run, err, "user_info", author.userId)) return [];
    run.errors += 1;
    onSearchFailure();
    await event(run, "user_info", "error", author.userId, messageOf(err));
    return [];
  }

  let notesResult: unknown;
  try {
    notesResult = await run.client.getUserNotes(author.userId, "", options);
  } catch (err) {
    if (await stopRun(run, err, "user_notes", author.userId)) return [];
    run.errors += 1;
    onSearchFailure();
    await event(run, "user_notes", "error", author.userId, messageOf(err));
    return [];
  }
  const cards = extractUserNotes(notesResult);
  await event(run, "user_notes", cards.length === 0 ? "empty" : "ok", author.userId, null);
  run.log(`author ${author.userId}: ${Math.min(cards.length, run.limits.maxNotes)} notes`);

  const selected: SelectedNote[] = [];
  const seen = new Set<string>();
  for (const card of cards) {
    if (selected.length >= run.limits.maxNotes) break;
    const saved = await storeCard(run, card, seen, "pc_user", "user_notes");
    if (saved) selected.push(saved);
  }
  return selected;
}

async function storeCard(
  run: Run,
  card: unknown,
  seen: Set<string>,
  webSource: string,
  operation: EventOperation
): Promise<SelectedNote | null> {
  const mapped = mapNote(card, { webSource });
  if (!mapped.ok) {
    run.errors += 1;
    await event(run, operation, "error", null, "missing note_id");
    return null;
  }
  if (mapped.draft.noteId.length > 64) {
    run.errors += 1;
    await event(run, operation, "error", mapped.draft.noteId, "note_id is longer than 64 characters");
    return null;
  }
  if (seen.has(mapped.draft.noteId)) return null;
  seen.add(mapped.draft.noteId);
  return persist(run, mapped.draft);
}

async function persist(run: Run, draft: NoteDraft): Promise<SelectedNote> {
  const saved = await saveDiscoveredNote(run.conn, {
    platform: run.platform,
    draft,
    batchId: run.batchId,
    taskId: run.taskId,
    keywordId: run.keywordId,
    topicId: run.topicId,
    collectedAt: run.now(),
  });
  return { notePk: saved.notePk, draft };
}

async function enrich(run: Run, selected: SelectedNote[]): Promise<void> {
  for (const note of selected) {
    if (run.stopped) return;
    await readNote(run, note);
    if (run.stopped) return;
    if (run.limits.commentPages > 0) await readComments(run, note);
  }
}

async function readNote(run: Run, note: SelectedNote): Promise<void> {
  const token = note.draft.xsecToken ?? "";
  let detail: unknown;
  try {
    if (token) {
      await pace(run);
      try {
        detail = unwrapNoteDetail(await run.client.getNoteById(note.draft.noteId, token));
      } catch (err) {
        if (await stopRun(run, err, "read_note", note.draft.noteId)) return;
        await pace(run);
        detail = await run.client.getNoteFromHtml(note.draft.noteId, token);
      }
    } else {
      await pace(run);
      detail = await run.client.getNoteFromHtml(note.draft.noteId, "");
    }
  } catch (err) {
    if (await stopRun(run, err, "read_note", note.draft.noteId)) return;
    run.errors += 1;
    await event(run, "read_note", "error", note.draft.noteId, messageOf(err));
    return;
  }

  if (isEmptyPayload(detail)) {
    await touchNoteLastSeen(run.conn, run.platform, note.draft.noteId, run.now());
    await event(run, "read_note", "empty", note.draft.noteId, null);
    return;
  }

  const mapped = mapNote(detail, {
    fallbackNoteId: note.draft.noteId,
    xsecToken: token,
    webSource: "pc_feed",
  });
  if (!mapped.ok) {
    await touchNoteLastSeen(run.conn, run.platform, note.draft.noteId, run.now());
    await event(run, "read_note", "empty", note.draft.noteId, "detail had no note fields");
    return;
  }
  await saveNoteDetail(run.conn, {
    platform: run.platform,
    noteId: note.draft.noteId,
    draft: mapped.draft,
    batchId: run.batchId,
    collectedAt: run.now(),
  });
  await event(run, "read_note", "ok", note.draft.noteId, null);
  run.log(`read ${note.draft.noteId}`);
}

async function readComments(run: Run, note: SelectedNote): Promise<void> {
  const result = await collectNoteComments(
    {
      client: run.client,
      conn: run.conn,
      now: run.now,
      sleep: run.sleep,
      log: run.log,
      beforeRequest: () => pace(run),
      shouldStop: () => run.stopped != null,
      batchId: run.batchId,
      taskId: run.taskId,
      paceMs: run.limits.paceMs,
    },
    {
      notePk: note.notePk,
      noteId: note.draft.noteId,
      xsecToken: note.draft.xsecToken ?? "",
      mode: "basic",
      reason: "basic_collection",
      availableCount: note.draft.commentCount,
      autoExtend: false,
      label: true,
      pageCap: run.limits.commentPages,
      commentCap: Math.min(COMMENT_HARD_CAP.maxComments, Math.max(20, run.limits.commentPages * 30)),
    }
  );
  if (result.stop) {
    run.stopped = {
      reason: result.stop.reason,
      eventStatus: result.stop.eventStatus,
      errorCode: result.stop.errorCode,
    };
  }
  run.errors += result.errors;
}

async function pace(run: Run): Promise<void> {
  if (!run.paceArmed) {
    run.paceArmed = true;
    return;
  }
  if (run.limits.paceMs > 0) await run.sleep(run.limits.paceMs);
}

async function stopRun(run: Run, err: unknown, operation: EventOperation, requestKey: string): Promise<boolean> {
  const hard = classifyStop(err);
  if (!hard) return false;
  run.stopped = hard;
  await event(run, operation, hard.eventStatus, requestKey, hard.reason, hard.errorCode);
  run.log(`stopped: ${hard.reason}`);
  return true;
}

function readStop(run: Run): StopInfo | null {
  return run.stopped;
}

function classifyStop(err: unknown): StopInfo | null {
  const stop = classifyCollectStop(err);
  if (!stop) return null;
  return { reason: stop.reason, eventStatus: stop.eventStatus, errorCode: stop.errorCode };
}

async function event(
  run: Run,
  operation: EventOperation,
  status: EventStatus,
  requestKey: string | null,
  errorMessage: string | null,
  errorCode: string | null = null
): Promise<void> {
  await insertEvent(run.conn, {
    batchId: run.batchId,
    taskId: run.taskId,
    operation,
    status,
    requestKey,
    errorCode,
    errorMessage: errorMessage ? clip(errorMessage) : null,
    collectedAt: run.now(),
  });
}

function extractUserNotes(result: unknown): unknown[] {
  const root = asRecord(result);
  if (!root) return [];
  if (Array.isArray(root.notes)) return root.notes;
  if (Array.isArray(root.items)) return root.items;
  return [];
}

function pickPlatformTopicId(result: unknown, name: string): string | null {
  const root = asRecord(result);
  const list = Array.isArray(result) ? result : root && Array.isArray(root.topic_info_dtos) ? root.topic_info_dtos : [];
  const records = list.map((item) => asRecord(item)).filter((item): item is Record<string, unknown> => item !== null);
  const exact = records.find((item) => item.name === name || item.title === name);
  const chosen = exact ?? records[0];
  if (!chosen) return null;
  const id = chosen.id ?? chosen.topic_id ?? chosen.topicId;
  if (typeof id === "string" && id.trim()) return id.trim();
  if (typeof id === "number" && Number.isFinite(id)) return String(id);
  return null;
}

function pickNickname(record: Record<string, unknown> | null): string | null {
  if (!record) return null;
  const basic = asRecord(record.basic_info);
  for (const source of [record, basic]) {
    if (!source) continue;
    for (const key of ["nickname", "nick_name", "nickName"]) {
      const value = source[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return null;
}

function parseAuthorTarget(input: string): { userId: string; xsecToken: string | null } {
  try {
    const url = new URL(input);
    const parts = url.pathname.split("/").filter(Boolean);
    const profileAt = parts.lastIndexOf("profile");
    const userId = profileAt >= 0 && parts[profileAt + 1] ? parts[profileAt + 1] : parts[parts.length - 1] ?? input;
    return { userId, xsecToken: url.searchParams.get("xsec_token") };
  } catch {
    return { userId: input, xsecToken: null };
  }
}

function assertInt(name: string, value: number, min: number): void {
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer greater than or equal to ${min}.`);
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clip(text: string): string {
  return text.length > 500 ? text.slice(0, 500) : text;
}
