import { timingSafeEqual } from "node:crypto";
import {
  SAFE_COMMENT_PAGES,
  SAFE_MAX_NOTES,
  SAFE_PACE_MS,
  SAFE_PAGE_LIMIT,
  type CollectRequest,
  type TaskKind,
} from "../collect/collector.js";

export const MAX_BODY_BYTES = 8192;

const KINDS: readonly TaskKind[] = ["keyword_search", "topic_name", "note", "author"];

const NAMED_TARGETS: ReadonlyArray<readonly [TaskKind, string]> = [
  ["keyword_search", "keyword"],
  ["topic_name", "topic"],
  ["note", "note"],
  ["author", "author"],
];

export type SubmitDecision =
  | { ok: true; request: CollectRequest }
  | { ok: false; status: 400 | 403; message: string };

export interface FormEnvelope {
  contentType: string | undefined;
  origin: string | undefined;
  expectedOrigin: string;
  body: string;
  expectedToken: string;
}

export function readForm(
  input: FormEnvelope
): { ok: true; fields: URLSearchParams } | { ok: false; status: 400 | 403; message: string } {
  if (Buffer.byteLength(input.body) > MAX_BODY_BYTES) return reject(400, "提交内容过长。");
  const contentType = input.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (contentType !== "application/x-www-form-urlencoded") return reject(400, "提交格式无法识别。");
  if (!input.origin || input.origin !== input.expectedOrigin) return reject(403, "这个提交来源不被接受。");
  const fields = new URLSearchParams(input.body);
  if (!tokensMatch(fields.get("token") ?? "", input.expectedToken)) return reject(403, "提交令牌不正确。");
  return { ok: true, fields };
}

export function checkSubmission(input: FormEnvelope): SubmitDecision {
  const opened = readForm(input);
  if (!opened.ok) return opened;
  return parseFields(opened.fields);
}

function parseFields(fields: URLSearchParams): SubmitDecision {
  const named = NAMED_TARGETS.flatMap(([kind, name]) => {
    const value = fields.get(name)?.trim() ?? "";
    return value ? [{ kind, target: value }] : [];
  });
  const kindRaw = fields.get("kind")?.trim() ?? "";
  const target = fields.get("target")?.trim() ?? "";
  if (named.length > 1) return reject(400, "请只填写一个搜索目标。");

  let kind: TaskKind;
  let chosen: string;
  if (named.length === 1) {
    const one = named[0]!;
    if ((target && target !== one.target) || (kindRaw && kindRaw !== one.kind)) {
      return reject(400, "请只填写一个搜索目标。");
    }
    kind = one.kind;
    chosen = one.target;
  } else if (!target || !isKind(kindRaw)) {
    return reject(400, "请填写一个搜索目标。");
  } else {
    kind = kindRaw;
    chosen = target;
  }

  const pageLimit = optionalInt(fields, "pages", SAFE_PAGE_LIMIT.min, SAFE_PAGE_LIMIT.max);
  if (pageLimit === "bad") return reject(400, rangeMessage("页数", SAFE_PAGE_LIMIT));
  const maxNotes = optionalInt(fields, "max_notes", SAFE_MAX_NOTES.min, SAFE_MAX_NOTES.max);
  if (maxNotes === "bad") return reject(400, rangeMessage("最多笔记", SAFE_MAX_NOTES));
  const paceMs = optionalInt(fields, "pace_ms", SAFE_PACE_MS.min, SAFE_PACE_MS.max);
  if (paceMs === "bad") return reject(400, rangeMessage("间隔", SAFE_PACE_MS));
  const comments = filled(fields.get("comments"));
  const commentPages = comments ? optionalInt(fields, "comment_pages", SAFE_COMMENT_PAGES.min, SAFE_COMMENT_PAGES.max) : undefined;
  if (commentPages === "bad") return reject(400, rangeMessage("评论页数", SAFE_COMMENT_PAGES));

  const request: CollectRequest = { kind, target: chosen, comments };
  if (pageLimit !== undefined) request.pageLimit = pageLimit;
  if (maxNotes !== undefined) request.maxNotes = maxNotes;
  if (paceMs !== undefined) request.paceMs = paceMs;
  if (commentPages !== undefined) request.commentPages = commentPages;
  return { ok: true, request };
}

function optionalInt(fields: URLSearchParams, name: string, min: number, max: number): number | undefined | "bad" {
  const raw = fields.get(name);
  if (raw == null || raw.trim() === "") return undefined;
  if (!/^\d+$/.test(raw.trim())) return "bad";
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) return "bad";
  return value;
}

function rangeMessage(label: string, bound: { min: number; max: number }): string {
  return `${label}请填 ${bound.min} 到 ${bound.max} 的整数。`;
}

function filled(value: string | null): boolean {
  return value != null && value.trim() !== "";
}

function isKind(value: string): value is TaskKind {
  return (KINDS as readonly string[]).includes(value);
}

function tokensMatch(provided: string, expected: string): boolean {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function reject(status: 400 | 403, message: string): { ok: false; status: 400 | 403; message: string } {
  return { ok: false, status, message };
}
