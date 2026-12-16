import { contentHash } from "./hash.js";
import { asRecord, parsePlatformTime, toCount } from "./parse.js";

export interface CommentDraft {
  commentId: string;
  content: string;
  likeCount: number | null;
  authorUserId: string | null;
  authorNickname: string | null;
  commentedAt: string | null;
  parentCommentId: string | null;
  subCommentCount: number | null;
  subComments: unknown[];
  contentHash: string;
  rawJson: string;
}

export type MapCommentResult =
  | { ok: true; draft: CommentDraft }
  | { ok: false; missing: string[]; rawJson: string };

export function mapComment(input: unknown, parentCommentId: string | null = null): MapCommentResult {
  const rawJson = stringifyRaw(input);
  const row = asRecord(input);
  if (!row) return { ok: false, missing: ["comment_id"], rawJson };

  const commentId = pickString(row, ["id", "comment_id"]);
  if (!commentId) return { ok: false, missing: ["comment_id"], rawJson };

  const content = row.content == null ? "" : String(row.content);
  const user = asRecord(row.user_info);
  const target = asRecord(row.target_comment);
  return {
    ok: true,
    draft: {
      commentId,
      content,
      likeCount: toCount(row.like_count),
      authorUserId: pickString(user, ["user_id", "userId"]),
      authorNickname: pickString(user, ["nickname", "nick_name", "nickName"]),
      commentedAt: parsePlatformTime(row.create_time ?? row.createTime),
      parentCommentId: pickString(row, ["parent_comment_id"]) ?? pickString(target, ["id", "comment_id"]) ?? parentCommentId,
      subCommentCount: toCount(row.sub_comment_count),
      subComments: Array.isArray(row.sub_comments) ? row.sub_comments : [],
      contentHash: contentHash([content]),
      rawJson,
    },
  };
}

export function extractComments(page: unknown): unknown[] {
  if (Array.isArray(page)) return page;
  const root = asRecord(page);
  if (!root || !Array.isArray(root.comments)) return [];
  return root.comments;
}

function pickString(source: Record<string, unknown> | null, keys: string[]): string | null {
  if (!source) return null;
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function stringifyRaw(input: unknown): string {
  if (input == null) return "{}";
  try {
    const text = JSON.stringify(input);
    return text && text !== "null" ? text : "{}";
  } catch {
    return "{}";
  }
}
