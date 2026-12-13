import { buildWebUrl } from "../../lib/url.js";
import { contentHash } from "./hash.js";
import { asRecord, parsePlatformTime, toCount } from "./parse.js";

export interface NoteDraft {
  noteId: string;
  title: string | null;
  body: string | null;
  noteType: string | null;
  publishedAt: string | null;
  authorUserId: string | null;
  authorNickname: string | null;
  likedCount: number | null;
  collectedCount: number | null;
  commentCount: number | null;
  shareCount: number | null;
  webUrl: string;
  xsecToken: string | null;
  contentHash: string;
  rawJson: string;
  missing: string[];
}

export type MapNoteResult =
  | { ok: true; draft: NoteDraft }
  | { ok: false; missing: string[]; rawJson: string };

export interface MapNoteOptions {
  /** Used when the detail payload omits the id we already requested. */
  fallbackNoteId?: string | null;
  xsecToken?: string | null;
  webSource?: string;
}

/**
 * Map one search card or note detail. A search item may wrap the card in `note_card`.
 * `id` is only read as a note id when `note_id` / `noteId` are absent.
 */
export function mapNote(input: unknown, options: MapNoteOptions = {}): MapNoteResult {
  const rawJson = stringifyRaw(input);
  const parent = asRecord(input);
  if (!parent) return { ok: false, missing: ["note_id"], rawJson };

  const nested = asRecord(parent.note_card);
  const card = nested ?? parent;
  const missing: string[] = [];

  const noteId =
    pickString(card, ["note_id", "noteId", "id"]) ??
    (card === parent ? null : pickString(parent, ["note_id", "noteId", "id"])) ??
    blankToNull(options.fallbackNoteId);
  if (!noteId) {
    missing.push("note_id");
    return { ok: false, missing, rawJson };
  }

  const title = pickString(card, ["title", "display_title", "displayTitle"]);
  const body = pickString(card, ["desc", "description"]);
  if (!title) missing.push("title");
  if (!body) missing.push("body");

  const user = asRecord(card.user) ?? (card === parent ? null : asRecord(parent.user));
  const authorUserId =
    pickString(user, ["user_id", "userId"]) ??
    pickString(card, ["user_id", "userId"]) ??
    (card === parent ? null : pickString(parent, ["user_id", "userId"]));
  const authorNickname = pickString(user, ["nickname", "nick_name", "nickName"]);

  const interact = asRecord(card.interact_info) ?? {};
  const xsecToken =
    pickString(card, ["xsec_token", "xsecToken"]) ??
    (card === parent ? null : pickString(parent, ["xsec_token", "xsecToken"])) ??
    tokenFromUrl(pickString(card, ["webUrl", "web_url"])) ??
    (card === parent ? null : tokenFromUrl(pickString(parent, ["webUrl", "web_url"]))) ??
    blankToNull(options.xsecToken);

  const webUrl =
    pickString(card, ["webUrl", "web_url"]) ??
    (card === parent ? null : pickString(parent, ["webUrl", "web_url"])) ??
    buildWebUrl(noteId, xsecToken, options.webSource ?? "pc_feed");

  return {
    ok: true,
    draft: {
      noteId,
      title,
      body,
      noteType: pickString(card, ["type"]),
      publishedAt: parsePlatformTime(firstPresent(card, ["time", "timestamp", "last_update_time"])),
      authorUserId,
      authorNickname,
      likedCount: toCount(firstPresent(interact, ["liked_count", "likedCount"]) ?? firstPresent(card, ["liked_count"])),
      collectedCount: toCount(firstPresent(interact, ["collected_count", "collectedCount"]) ?? firstPresent(card, ["collected_count"])),
      commentCount: toCount(firstPresent(interact, ["comment_count", "commentCount"]) ?? firstPresent(card, ["comment_count"])),
      shareCount: toCount(firstPresent(interact, ["share_count", "shareCount"]) ?? firstPresent(card, ["share_count"])),
      webUrl,
      xsecToken,
      contentHash: contentHash([title, body]),
      rawJson,
      missing,
    },
  };
}

export function extractSearchCards(page: unknown): unknown[] {
  const root = asRecord(page);
  if (!root || !Array.isArray(root.items)) return [];
  return root.items;
}

/** Feed responses wrap the note the same way `read` does: items[0].note_card. */
export function unwrapNoteDetail(feed: unknown): unknown {
  const root = asRecord(feed);
  if (!root || !Array.isArray(root.items) || root.items.length === 0) return feed;
  const first = asRecord(root.items[0]);
  if (!first) return feed;
  return first.note_card ?? first;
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

function firstPresent(source: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

function tokenFromUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    return blankToNull(new URL(url).searchParams.get("xsec_token"));
  } catch {
    return null;
  }
}

function blankToNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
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
