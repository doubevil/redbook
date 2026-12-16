import { classifyComment, type RuleHit, type SignalKind } from "../analysis/rules.js";

export const COMMENT_POLICY_VERSION = "comment-policy-1";

export const COMMENT_MODES = ["basic", "extended", "deep"] as const;
export type CommentMode = (typeof COMMENT_MODES)[number];

export const COMMENT_REASONS = [
  "basic_collection",
  "demand_signal",
  "manual_selection",
  "opportunity_research",
  "retry",
] as const;
export type CommentReason = (typeof COMMENT_REASONS)[number];

export const COMMENT_STATUSES = ["not_started", "partial", "completed", "failed", "interrupted"] as const;
export type CommentStatus = (typeof COMMENT_STATUSES)[number];

export interface ModeLimits {
  maxComments: number;
  maxPages: number;
  maxReplyPages: number;
  maxReplyRoots: number;
}

/** Hard ceiling for every mode. A request cannot raise these. */
export const COMMENT_HARD_CAP: ModeLimits = {
  maxComments: 200,
  maxPages: 8,
  maxReplyPages: 2,
  maxReplyRoots: 12,
};

const DEFAULT_LIMITS: Record<CommentMode, ModeLimits> = {
  basic: { maxComments: 20, maxPages: 1, maxReplyPages: 0, maxReplyRoots: 0 },
  extended: { maxComments: 80, maxPages: 3, maxReplyPages: 1, maxReplyRoots: 5 },
  deep: { maxComments: 200, maxPages: 8, maxReplyPages: 2, maxReplyRoots: 12 },
};

export const MAX_COMMENT_RETRIES = 2;
export const DEFAULT_COMMENT_PACE_MS = 20_000;
export const MIN_COMMENT_PACE_MS = 10_000;
export const REPLY_PAGE_SIZE = 10;

/** Demand clues that can justify a wider comment sample. Pain alone does not. */
const EXTEND_KINDS = new Set<SignalKind>([
  "help",
  "solution_search",
  "payment",
  "purchase_intent",
  "failure",
  "seeking_free",
]);

export interface ExtensionDecision {
  suggest: boolean;
  reasons: string[];
}

export function isCommentMode(value: string): value is CommentMode {
  return (COMMENT_MODES as readonly string[]).includes(value);
}

export function isCommentReason(value: string): value is CommentReason {
  return (COMMENT_REASONS as readonly string[]).includes(value);
}

export function defaultReason(mode: CommentMode): CommentReason {
  return mode === "basic" ? "basic_collection" : "manual_selection";
}

export function reasonAllowed(mode: CommentMode, reason: CommentReason): boolean {
  if (reason === "retry") return true;
  if (mode === "basic") return reason === "basic_collection";
  if (mode === "extended") {
    return reason === "demand_signal" || reason === "manual_selection" || reason === "opportunity_research";
  }
  return reason === "manual_selection" || reason === "opportunity_research";
}

export function modeLimits(mode: CommentMode, env: NodeJS.ProcessEnv = {}): ModeLimits {
  const base = { ...DEFAULT_LIMITS[mode] };
  const override = readEnvInt(env, envName(mode));
  if (override != null) base.maxComments = clamp(override, 1, COMMENT_HARD_CAP.maxComments);
  return capLimits(base);
}

export function resolveRunLimits(
  mode: CommentMode,
  requested: { maxComments?: number; maxPages?: number },
  env: NodeJS.ProcessEnv = {},
  bound?: { pageCap?: number; commentCap?: number }
): ModeLimits {
  const limits = modeLimits(mode, env);
  if (bound?.pageCap != null) limits.maxPages = clamp(bound.pageCap, 1, COMMENT_HARD_CAP.maxPages);
  if (bound?.commentCap != null) limits.maxComments = clamp(bound.commentCap, 1, COMMENT_HARD_CAP.maxComments);
  if (requested.maxPages != null) {
    assertBound("comment pages", requested.maxPages, COMMENT_HARD_CAP.maxPages);
    limits.maxPages = Math.min(limits.maxPages, requested.maxPages);
  }
  if (requested.maxComments != null) {
    assertBound("--limit", requested.maxComments, COMMENT_HARD_CAP.maxComments);
    limits.maxComments = Math.min(limits.maxComments, requested.maxComments);
  }
  return capLimits(limits);
}

export function autoExtendEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPC_COMMENT_AUTO_EXTEND === "1";
}

/**
 * Decide whether a wider comment sample is worth requesting.
 * Comment volume and like counts are not inputs, so they cannot trigger this.
 */
export function extensionDecision(
  items: Array<{ authorUserId: string | null; content: string }>
): ExtensionDecision {
  const reasons = new Set<string>();
  const usersByPhrase = new Map<string, Set<string>>();
  for (const item of items) {
    for (const hit of classifyComment(item.content)) rememberHit(reasons, usersByPhrase, item.authorUserId, hit);
  }
  for (const users of usersByPhrase.values()) {
    if (users.size >= 2) reasons.add("multi_user");
  }
  return { suggest: reasons.size > 0, reasons: [...reasons] };
}

export function describeMode(mode: CommentMode, env: NodeJS.ProcessEnv = {}): string {
  const limits = modeLimits(mode, env);
  const replies =
    limits.maxReplyPages === 0
      ? "不额外请求回复。"
      : `需求相关且平台显示有回复的评论，最多再取 ${limits.maxReplyRoots} 条根评论、每条 ${limits.maxReplyPages} 页回复。`;
  return `${modeLabel(mode)}最多 ${limits.maxComments} 条、${limits.maxPages} 页一级评论。${replies}这是上限，不是预计能拿到的数量。平台没有标明是否还有下一页时，结果记为部分采集。`;
}

function rememberHit(
  reasons: Set<string>,
  usersByPhrase: Map<string, Set<string>>,
  authorUserId: string | null,
  hit: RuleHit
): void {
  for (const signal of hit.signals) {
    if (!EXTEND_KINDS.has(signal.kind)) continue;
    reasons.add(signal.kind);
    if (!authorUserId) continue;
    const key = `${signal.kind}:${signal.phrase}`;
    const users = usersByPhrase.get(key) ?? new Set<string>();
    users.add(authorUserId);
    usersByPhrase.set(key, users);
  }
}

function envName(mode: CommentMode): string {
  if (mode === "basic") return "OPC_COMMENT_BASIC_MAX";
  if (mode === "extended") return "OPC_COMMENT_EXTENDED_MAX";
  return "OPC_COMMENT_DEEP_MAX";
}

function readEnvInt(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer from 1 to ${COMMENT_HARD_CAP.maxComments}.`);
  }
  return Number(raw);
}

function assertBound(label: string, value: number, max: number): void {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${label} must be an integer from 1 to ${max}.`);
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function capLimits(limits: ModeLimits): ModeLimits {
  return {
    maxComments: Math.min(limits.maxComments, COMMENT_HARD_CAP.maxComments),
    maxPages: Math.min(limits.maxPages, COMMENT_HARD_CAP.maxPages),
    maxReplyPages: Math.min(limits.maxReplyPages, COMMENT_HARD_CAP.maxReplyPages),
    maxReplyRoots: Math.min(limits.maxReplyRoots, COMMENT_HARD_CAP.maxReplyRoots),
  };
}

function modeLabel(mode: CommentMode): string {
  if (mode === "basic") return "基础采集";
  if (mode === "extended") return "扩展采集";
  return "深度采集";
}
