import { timingSafeEqual } from "node:crypto";
import type { CollectRequest, TaskKind } from "../collect/collector.js";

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

  const pageLimit = optionalInt(fields, "pages", 1);
  if (pageLimit === "bad") return reject(400, "页数必须是大于等于 1 的整数。");
  const maxNotes = optionalInt(fields, "max_notes", 1);
  if (maxNotes === "bad") return reject(400, "最多笔记必须是大于等于 1 的整数。");
  const paceMs = optionalInt(fields, "pace_ms", 0);
  if (paceMs === "bad") return reject(400, "间隔必须是大于等于 0 的整数。");
  const comments = filled(fields.get("comments"));
  const commentPages = comments ? optionalInt(fields, "comment_pages", 1) : undefined;
  if (commentPages === "bad") return reject(400, "评论页数必须是大于等于 1 的整数。");

  const request: CollectRequest = { kind, target: chosen, comments };
  if (pageLimit !== undefined) request.pageLimit = pageLimit;
  if (maxNotes !== undefined) request.maxNotes = maxNotes;
  if (paceMs !== undefined) request.paceMs = paceMs;
  if (commentPages !== undefined) request.commentPages = commentPages;
  return { ok: true, request };
}

function optionalInt(fields: URLSearchParams, name: string, min: number): number | undefined | "bad" {
  const raw = fields.get(name);
  if (raw == null || raw.trim() === "") return undefined;
  if (!/^\d+$/.test(raw.trim())) return "bad";
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min) return "bad";
  return value;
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
