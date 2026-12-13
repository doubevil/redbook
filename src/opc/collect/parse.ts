/** Copied from reply-strategy's toNum. Missing values stay null instead of becoming 0. */
export function toCount(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Math.round(value);
  }
  const text = String(value).trim();
  if (!text) return null;
  if (text.endsWith("万")) {
    const n = Number.parseFloat(text.slice(0, -1));
    return Number.isFinite(n) ? Math.round(n * 10000) : null;
  }
  if (text.endsWith("亿")) {
    const n = Number.parseFloat(text.slice(0, -1));
    return Number.isFinite(n) ? Math.round(n * 100000000) : null;
  }
  const n = Number.parseInt(text, 10);
  return Number.isFinite(n) ? n : null;
}

export function parsePlatformTime(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") return fromEpoch(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) return fromEpoch(Number(trimmed));
    const parsed = Date.parse(trimmed);
    if (Number.isNaN(parsed)) return null;
    return new Date(parsed).toISOString();
  }
  return null;
}

function fromEpoch(n: number): string | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n >= 1e12 ? n : n >= 1e9 ? n * 1000 : Number.NaN;
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function isEmptyPayload(value: unknown): boolean {
  if (value == null) return true;
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) return value.length === 0;
  return Object.keys(value).length === 0;
}
