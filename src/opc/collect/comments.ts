import type { Connection } from "mysql2/promise";
import { runRuleSignals } from "../db/analysis-repo.js";
import {
  countStoredComments,
  finishCommentRun,
  insertCommentRun,
  listCommentRuns,
  listNoteComments,
  loadCommentCollection,
  upsertCommentCollection,
  type CommentCollectionState,
  type CommentRunRecord,
} from "../db/comment-repo.js";
import {
  finishBatch,
  finishTask,
  insertBatch,
  insertEvent,
  insertTask,
  type BatchStatus,
} from "../db/collect-repo.js";
import { saveComment } from "../db/content-repo.js";
import { classifyCollectStop, type CollectStop } from "./collect-stop.js";
import {
  COMMENT_HARD_CAP,
  COMMENT_POLICY_VERSION,
  DEFAULT_COMMENT_PACE_MS,
  MAX_COMMENT_RETRIES,
  REPLY_PAGE_SIZE,
  extensionDecision,
  reasonAllowed,
  resolveRunLimits,
  type CommentMode,
  type CommentReason,
  type CommentStatus,
  type ModeLimits,
} from "./comment-policy.js";
import { extractComments, mapComment, type CommentDraft } from "./map-comment.js";
import { asRecord, toCount } from "./parse.js";

export interface CommentPageClient {
  platformId: string;
  getComments(noteId: string, cursor?: string, xsecToken?: string): Promise<unknown>;
  getSubComments?(noteId: string, rootCommentId: string, num?: number, cursor?: string): Promise<unknown>;
}

export interface CommentCollectDeps {
  client: CommentPageClient;
  conn: Connection;
  now?: () => string;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** When set, this replaces the collector's own pause. opc collect uses it so pacing stays shared. */
  beforeRequest?: () => Promise<void>;
  shouldStop?: () => boolean;
  batchId?: number | null;
  taskId?: number | null;
  ownBatch?: boolean;
  paceMs?: number;
}

export interface CommentCollectRequest {
  notePk: number;
  noteId: string;
  xsecToken?: string;
  mode: CommentMode;
  reason: CommentReason;
  maxComments?: number;
  maxPages?: number;
  availableCount?: number | null;
  autoExtend?: boolean;
  label?: boolean;
  /** opc collect passes its own page budget. It cannot exceed the hard cap. */
  pageCap?: number;
  commentCap?: number;
}

export interface CommentCollectResult {
  status: CommentStatus;
  collectedCount: number;
  newCount: number;
  suggestExtended: boolean;
  suggestReason: string | null;
  stop: CollectStop | null;
  errors: number;
  batchId: number | null;
}

interface PassState {
  limits: ModeLimits;
  cursor: string;
  skipTop: boolean;
  pages: number;
  replyPages: number;
  collected: number;
  newCount: number;
  errors: number;
  stop: CollectStop | null;
  requestError: string | null;
  lastHasMore: boolean | null;
  hitCap: boolean;
  replyShort: boolean;
  createdIds: number[];
  replyHints: Map<string, number>;
  children: Map<string, number>;
  pageCursor: string;
  pageConsumed: boolean;
}

export async function collectNoteComments(
  deps: CommentCollectDeps,
  request: CommentCollectRequest
): Promise<CommentCollectResult> {
  assertReason(request.mode, request.reason);
  const result = await runOne(deps, request);
  const follow =
    request.autoExtend === true &&
    request.mode === "basic" &&
    result.suggestExtended &&
    result.stop == null &&
    result.status !== "failed" &&
    result.status !== "interrupted";
  if (!follow) return result;
  return runOne(deps, {
    ...request,
    mode: "extended",
    reason: "demand_signal",
    autoExtend: false,
    maxComments: undefined,
    maxPages: undefined,
    pageCap: undefined,
    commentCap: undefined,
  });
}

export async function retryCommentCollection(
  deps: CommentCollectDeps,
  request: {
    notePk: number;
    noteId: string;
    xsecToken?: string;
    availableCount?: number | null;
  }
): Promise<CommentCollectResult> {
  const prior = await loadCommentCollection(deps.conn, request.notePk);
  if (!prior) throw new Error("This note has no comment collection to retry.");
  if (prior.status !== "failed" && prior.status !== "interrupted") {
    throw new Error("Only a failed or interrupted collection can be retried.");
  }
  if (prior.retryCount >= MAX_COMMENT_RETRIES) {
    throw new Error(`This note has already been retried ${MAX_COMMENT_RETRIES} times.`);
  }
  return collectNoteComments(deps, {
    ...request,
    mode: prior.mode,
    reason: "retry",
    autoExtend: false,
  });
}

export function formatCommentStatus(state: CommentCollectionState | null, noteId: string): string {
  if (!state) {
    return `note ${noteId} status not_started collected 0`;
  }
  const available = state.availableCount == null ? "unknown" : String(state.availableCount);
  const suggest = state.suggestExtended ? ` suggest ${state.suggestReason ?? "yes"}` : " suggest no";
  const error = state.errorMessage ? ` error ${state.errorMessage}` : "";
  return `note ${state.noteId} mode ${state.mode} status ${state.status} collected ${state.collectedCount} available ${available} reason ${state.reason}${suggest}${error}`;
}

export function formatCommentRuns(runs: readonly CommentRunRecord[]): string {
  if (runs.length === 0) return "no comment collection runs";
  return runs
    .map((run) => {
      const error = run.errorMessage ? ` error ${run.errorMessage}` : "";
      return `run ${run.id} ${run.startedAt} mode ${run.mode} reason ${run.reason} status ${run.status} new ${run.newCount} collected ${run.collectedCount} pages ${run.pagesFetched} replies ${run.replyPages}${error}`;
    })
    .join("\n");
}

async function runOne(deps: CommentCollectDeps, request: CommentCollectRequest): Promise<CommentCollectResult> {
  const now = deps.now ?? (() => new Date().toISOString());
  const startedAt = now();
  const startedMs = Date.now();
  const prior = await loadCommentCollection(deps.conn, request.notePk);
  const retryCount = request.reason === "retry" ? (prior?.retryCount ?? 0) + 1 : (prior?.retryCount ?? 0);
  if (request.reason === "retry" && retryCount > MAX_COMMENT_RETRIES) {
    throw new Error(`This note has already been retried ${MAX_COMMENT_RETRIES} times.`);
  }
  const limits = resolveRunLimits(
    request.mode,
    { maxComments: request.maxComments, maxPages: request.maxPages },
    {},
    { pageCap: request.pageCap, commentCap: request.commentCap }
  );
  const paceMs = deps.paceMs ?? DEFAULT_COMMENT_PACE_MS;
  let batchId = deps.batchId ?? null;
  let taskId = deps.taskId ?? null;
  if (deps.ownBatch) {
    batchId = await insertBatch(deps.conn, {
      label: request.noteId,
      paceMs,
      maxNotes: 1,
      commentPages: limits.maxPages,
      withAuthor: false,
      startedAt,
    });
    taskId = await insertTask(deps.conn, {
      batchId,
      kind: "comments",
      keywordId: null,
      topicId: null,
      targetUrl: null,
      targetKey: request.noteId,
      pageLimit: limits.maxPages,
      createdAt: startedAt,
    });
  }

  const pass = openPass(limits, prior);
  pass.collected = await countStoredComments(deps.conn, request.notePk);
  const tick = pacer(deps);
  const runId = await insertCommentRun(deps.conn, {
    notePk: request.notePk,
    batchId,
    taskId,
    mode: request.mode,
    reason: request.reason,
    status: "partial",
    ruleVersion: COMMENT_POLICY_VERSION,
    startedAt,
  });

  try {
    if (!pass.skipTop) await readTopLevel(deps, request, pass, batchId, taskId, tick);
    if (!pass.stop && !pass.requestError) await readReplies(deps, request, pass, batchId, taskId, tick);
    const decision = extensionDecision(await listNoteComments(deps.conn, request.notePk));
    if (request.label !== false && pass.createdIds.length > 0) {
      try {
        await runRuleSignals(deps.conn, { now, commentPks: pass.createdIds });
      } catch (err) {
        (deps.log ?? (() => undefined))(`rules skipped: ${messageOf(err)}`);
      }
    }
    const status = conclude(pass);
    const errorMessage = pass.stop?.reason ?? pass.requestError;
    const collected = await countStoredComments(deps.conn, request.notePk);
    const finishedAt = now();
    await upsertCommentCollection(deps.conn, {
      notePk: request.notePk,
      mode: request.mode,
      status,
      collectedCount: collected,
      availableCount: request.availableCount ?? prior?.availableCount ?? null,
      reason: request.reason,
      lastCollectionAt: finishedAt,
      lastCursor: pass.cursor,
      hasMore: pass.lastHasMore,
      errorMessage,
      ruleVersion: COMMENT_POLICY_VERSION,
      suggestExtended: decision.suggest,
      suggestReason: decision.suggest ? decision.reasons.join(",") : null,
      retryCount,
    });
    await finishCommentRun(deps.conn, runId, {
      status,
      collectedCount: collected,
      newCount: pass.newCount,
      availableCount: request.availableCount ?? null,
      pagesFetched: pass.pages,
      replyPages: pass.replyPages,
      elapsedMs: Math.max(0, Date.now() - startedMs),
      lastCursor: pass.cursor,
      hasMore: pass.lastHasMore,
      errorMessage,
      suggestExtended: decision.suggest,
      suggestReason: decision.suggest ? decision.reasons.join(",") : null,
      finishedAt,
    });
    if (deps.ownBatch && batchId && taskId) {
      const batchStatus = batchStatusFor(status, pass.stop);
      await finishTask(deps.conn, taskId, batchStatus, errorMessage);
      await finishBatch(deps.conn, batchId, batchStatus, finishedAt, errorMessage);
    }
    return {
      status,
      collectedCount: collected,
      newCount: pass.newCount,
      suggestExtended: decision.suggest,
      suggestReason: decision.suggest ? decision.reasons.join(",") : null,
      stop: pass.stop,
      errors: pass.errors,
      batchId,
    };
  } catch (err) {
    const message = clip(messageOf(err));
    const finishedAt = now();
    await finishCommentRun(deps.conn, runId, {
      status: "failed",
      collectedCount: pass.collected,
      newCount: pass.newCount,
      availableCount: request.availableCount ?? null,
      pagesFetched: pass.pages,
      replyPages: pass.replyPages,
      elapsedMs: Math.max(0, Date.now() - startedMs),
      lastCursor: pass.cursor,
      hasMore: pass.lastHasMore,
      errorMessage: message,
      suggestExtended: false,
      suggestReason: null,
      finishedAt,
    }).catch(() => undefined);
    if (deps.ownBatch && batchId && taskId) {
      await finishTask(deps.conn, taskId, "failed", message).catch(() => undefined);
      await finishBatch(deps.conn, batchId, "failed", finishedAt, message).catch(() => undefined);
    }
    throw err;
  }
}

function openPass(limits: ModeLimits, prior: CommentCollectionState | null): PassState {
  const resume = prior != null && prior.hasMore === true && Boolean(prior.lastCursor);
  return {
    limits,
    cursor: resume ? prior.lastCursor ?? "" : "",
    skipTop: prior?.hasMore === false,
    pages: 0,
    replyPages: 0,
    collected: prior?.collectedCount ?? 0,
    newCount: 0,
    errors: 0,
    stop: null,
    requestError: null,
    lastHasMore: prior?.hasMore ?? null,
    hitCap: false,
    replyShort: false,
    createdIds: [],
    replyHints: new Map(),
    children: new Map(),
    pageCursor: resume ? prior.lastCursor ?? "" : "",
    pageConsumed: true,
  };
}

async function readTopLevel(
  deps: CommentCollectDeps,
  request: CommentCollectRequest,
  pass: PassState,
  batchId: number | null,
  taskId: number | null,
  tick: () => Promise<void>
): Promise<void> {
  while (pass.pages < pass.limits.maxPages && pass.collected < pass.limits.maxComments) {
    if (await halted(deps, request, pass, batchId, taskId)) return;
    await tick();
    let result: unknown;
    try {
      result = await deps.client.getComments(request.noteId, pass.cursor, request.xsecToken ?? "");
    } catch (err) {
      await failRequest(deps, request, pass, batchId, taskId, err);
      return;
    }
    pass.pages += 1;
    pass.pageCursor = pass.cursor;
    pass.pageConsumed = false;
    const page = readPage(result);
    await recordEvent(deps, batchId, taskId, page.comments.length === 0 ? "empty" : "ok", request.noteId, null);
    for (const item of page.comments) {
      if (pass.collected >= pass.limits.maxComments) {
        pass.hitCap = true;
        break;
      }
      await storeItem(deps, request, pass, item, null, batchId, taskId);
      if (pass.hitCap) break;
    }
    if (pass.hitCap) {
      pass.cursor = pass.pageCursor;
      pass.lastHasMore = true;
      pass.pageConsumed = false;
      break;
    }
    pass.pageConsumed = true;
    pass.lastHasMore = page.hasMore;
    if (page.hasMore === true && page.cursor) {
      pass.cursor = page.cursor;
      continue;
    }
    pass.cursor = page.cursor || pass.cursor;
    break;
  }
  if (!pass.hitCap && pass.pages >= pass.limits.maxPages && hasMoreLeft(pass.lastHasMore)) {
    pass.hitCap = true;
  }
}

async function readReplies(
  deps: CommentCollectDeps,
  request: CommentCollectRequest,
  pass: PassState,
  batchId: number | null,
  taskId: number | null,
  tick: () => Promise<void>
): Promise<void> {
  if (pass.limits.maxReplyPages === 0 || pass.limits.maxReplyRoots === 0) return;
  const stored = await listNoteComments(deps.conn, request.notePk);
  for (const row of stored) {
    if (row.parentCommentId) {
      pass.children.set(row.parentCommentId, (pass.children.get(row.parentCommentId) ?? 0) + 1);
    }
    const count = subCountFromRaw(row.rawJson);
    if (count != null) pass.replyHints.set(row.commentId, count);
  }
  const roots = stored.filter((row) => row.parentCommentId == null);
  const ranked = roots
    .map((row) => ({
      row,
      signal: extensionDecision([{ authorUserId: row.authorUserId, content: row.content }]).suggest,
      remaining: Math.max(0, (pass.replyHints.get(row.commentId) ?? 0) - (pass.children.get(row.commentId) ?? 0)),
    }))
    .filter((item) => item.remaining > 0 && (request.mode === "deep" || item.signal))
    .sort((a, b) => Number(b.signal) - Number(a.signal));
  const chosen = ranked.slice(0, pass.limits.maxReplyRoots);
  if (chosen.length === 0) return;
  if (!deps.client.getSubComments) {
    pass.replyShort = true;
    return;
  }
  for (const item of chosen) {
    if (pass.collected >= pass.limits.maxComments || pass.stop || pass.requestError) return;
    let cursor = "";
    for (let page = 0; page < pass.limits.maxReplyPages && pass.collected < pass.limits.maxComments; page++) {
      if (await halted(deps, request, pass, batchId, taskId)) return;
      await tick();
      let result: unknown;
      try {
        result = await deps.client.getSubComments(request.noteId, item.row.commentId, REPLY_PAGE_SIZE, cursor);
      } catch (err) {
        await failRequest(deps, request, pass, batchId, taskId, err);
        return;
      }
      pass.replyPages += 1;
      const body = readPage(result);
      await recordEvent(
        deps,
        batchId,
        taskId,
        body.comments.length === 0 ? "empty" : "ok",
        `${request.noteId} reply ${item.row.commentId}`,
        null
      );
      for (const reply of body.comments) {
        if (pass.collected >= pass.limits.maxComments) {
          pass.hitCap = true;
          pass.replyShort = true;
          break;
        }
        await storeItem(deps, request, pass, reply, item.row.commentId, batchId, taskId);
      }
      if (pass.hitCap || body.hasMore !== false) {
        if (body.hasMore !== false) pass.replyShort = true;
        break;
      }
      if (!body.cursor) break;
      cursor = body.cursor;
    }
  }
}

async function storeItem(
  deps: CommentCollectDeps,
  request: CommentCollectRequest,
  pass: PassState,
  item: unknown,
  parentId: string | null,
  batchId: number | null,
  taskId: number | null
): Promise<void> {
  if (pass.collected >= pass.limits.maxComments) {
    pass.hitCap = true;
    return;
  }
  const mapped = mapComment(item, parentId);
  if (!mapped.ok || mapped.draft.commentId.length > 64) {
    pass.errors += 1;
    await recordEvent(deps, batchId, taskId, "error", request.noteId, "missing comment_id");
    return;
  }
  await remember(deps, request, pass, mapped.draft);
  for (const child of mapped.draft.subComments) {
    if (pass.collected >= pass.limits.maxComments) {
      pass.hitCap = true;
      return;
    }
    await storeItem(deps, request, pass, child, mapped.draft.commentId, batchId, taskId);
  }
}

async function remember(
  deps: CommentCollectDeps,
  request: CommentCollectRequest,
  pass: PassState,
  draft: CommentDraft
): Promise<void> {
  const saved = await saveComment(deps.conn, {
    platform: deps.client.platformId,
    notePk: request.notePk,
    draft,
    collectedAt: (deps.now ?? (() => new Date().toISOString()))(),
  });
  if (saved.created) {
    pass.newCount += 1;
    pass.createdIds.push(saved.id);
    pass.collected += 1;
  }
  if (draft.subCommentCount != null) pass.replyHints.set(draft.commentId, draft.subCommentCount);
  if (draft.parentCommentId) {
    pass.children.set(draft.parentCommentId, (pass.children.get(draft.parentCommentId) ?? 0) + 1);
  }
}

async function halted(
  deps: CommentCollectDeps,
  request: CommentCollectRequest,
  pass: PassState,
  batchId: number | null,
  taskId: number | null
): Promise<boolean> {
  if (!deps.shouldStop?.()) return false;
  pass.stop = { reason: "采集已停止", eventStatus: "error", errorCode: "stopped", halt: "batch" };
  await recordEvent(deps, batchId, taskId, "skipped", request.noteId, pass.stop.reason);
  return true;
}

async function failRequest(
  deps: CommentCollectDeps,
  request: CommentCollectRequest,
  pass: PassState,
  batchId: number | null,
  taskId: number | null,
  err: unknown
): Promise<void> {
  const hard = classifyCollectStop(err);
  if (hard) {
    pass.stop = hard;
    pass.errors += 1;
    await recordEvent(deps, batchId, taskId, hard.eventStatus, request.noteId, hard.reason, hard.errorCode);
    (deps.log ?? (() => undefined))(`stopped: ${hard.reason}`);
    return;
  }
  pass.requestError = clip(messageOf(err));
  pass.errors += 1;
  await recordEvent(deps, batchId, taskId, "error", request.noteId, pass.requestError);
}

function hasMoreLeft(hasMore: boolean | null): boolean {
  return hasMore !== false;
}

function conclude(pass: PassState): CommentStatus {
  if (pass.stop) return "interrupted";
  if (pass.requestError) return "failed";
  if (pass.hitCap || pass.replyShort || pass.lastHasMore !== false) return "partial";
  return "completed";
}

function pacer(deps: CommentCollectDeps): () => Promise<void> {
  let armed = false;
  return async () => {
    if (deps.beforeRequest) {
      await deps.beforeRequest();
      return;
    }
    if (!armed) {
      armed = true;
      return;
    }
    const wait = deps.paceMs ?? DEFAULT_COMMENT_PACE_MS;
    if (wait > 0) await (deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(wait);
  };
}

async function recordEvent(
  deps: CommentCollectDeps,
  batchId: number | null,
  taskId: number | null,
  status: "ok" | "empty" | "error" | "captcha" | "rate_limited" | "skipped",
  requestKey: string,
  errorMessage: string | null,
  errorCode: string | null = null
): Promise<void> {
  if (batchId == null) return;
  await insertEvent(deps.conn, {
    batchId,
    taskId,
    operation: "list_comments",
    status,
    requestKey,
    errorCode,
    errorMessage: errorMessage ? clip(errorMessage) : null,
    collectedAt: (deps.now ?? (() => new Date().toISOString()))(),
  });
}

function readPage(result: unknown): { comments: unknown[]; cursor: string; hasMore: boolean | null } {
  const root = asRecord(result);
  const listed = extractComments(result);
  const comments = listed.length > 0 || !root || !Array.isArray(root.sub_comments) ? listed : root.sub_comments;
  if (!root) return { comments, cursor: "", hasMore: null };
  return {
    comments,
    cursor: typeof root.cursor === "string" ? root.cursor : "",
    hasMore: typeof root.has_more === "boolean" ? root.has_more : null,
  };
}

function subCountFromRaw(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as { sub_comment_count?: unknown };
    return toCount(parsed.sub_comment_count);
  } catch {
    return null;
  }
}

function batchStatusFor(status: CommentStatus, stop: CollectStop | null): BatchStatus {
  if (stop) return "stopped";
  if (status === "completed") return "succeeded";
  if (status === "failed") return "failed";
  if (status === "interrupted") return "stopped";
  return "partial";
}

function assertReason(mode: CommentMode, reason: CommentReason): void {
  if (!reasonAllowed(mode, reason)) {
    throw new Error(`Reason ${reason} is not used with ${mode} collection.`);
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clip(text: string): string {
  return text.length > 500 ? text.slice(0, 500) : text;
}

export const commentHardCapPages = COMMENT_HARD_CAP.maxPages;
