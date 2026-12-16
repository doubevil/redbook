import { isCommentMode, type CommentMode, type CommentReason } from "../collect/comment-policy.js";

export type CommentFormAction =
  | { kind: "stop" }
  | { kind: "collect"; mode: CommentMode; reason: CommentReason };

export type CommentFormDecision =
  | { ok: true; action: CommentFormAction }
  | { ok: false; status: 400; message: string };

/** Interpret a note-page comment form after the shared origin and token checks. */
export function parseCommentAction(fields: URLSearchParams): CommentFormDecision {
  const action = fields.get("action")?.trim() ?? "";
  if (action === "stop") return { ok: true, action: { kind: "stop" } };
  if (action !== "basic" && action !== "extended" && action !== "deep") {
    return { ok: false, status: 400, message: "请选择基础、扩展或深度采集。" };
  }
  const mode = fields.get("mode")?.trim() || action;
  if (!isCommentMode(mode) || mode !== action) {
    return { ok: false, status: 400, message: "采集模式不正确。" };
  }
  if (mode === "basic") return { ok: true, action: { kind: "collect", mode, reason: "basic_collection" } };
  const reason = fields.get("reason")?.trim() || "manual_selection";
  if (reason !== "manual_selection" && reason !== "opportunity_research") {
    return { ok: false, status: 400, message: "请选择人工指定或机会研究。" };
  }
  return { ok: true, action: { kind: "collect", mode, reason } };
}
