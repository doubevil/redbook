export type ResearchAction =
  | { kind: "signals" }
  | { kind: "analyze"; run: boolean; limit: number }
  | { kind: "link"; title: string; statement: string | null; domain: string | null; extractionIds: number[] }
  | { kind: "opportunity"; demandId: number; title: string; summary: string | null };

export type ResearchDecision =
  | { ok: true; action: ResearchAction }
  | { ok: false; status: 400; message: string };

const MAX_IDS = 40;
const MAX_TITLE = 200;
const MAX_NOTE = 1000;

/** Interpret a research form after the shared origin and token checks. */
export function parseResearch(fields: URLSearchParams): ResearchDecision {
  const step = fields.get("step")?.trim() ?? "";
  if (step === "signals") return { ok: true, action: { kind: "signals" } };
  if (step === "analyze") return parseAnalyze(fields);
  if (step === "link") return parseLink(fields);
  if (step === "opportunity") return parseOpportunity(fields);
  return reject("无法识别这次整理。");
}

function parseAnalyze(fields: URLSearchParams): ResearchDecision {
  const run = fields.get("run")?.trim() ?? "";
  if (run !== "plan" && run !== "yes") return reject("请选择查看计划或开始分析。");
  const limit = optionalInt(fields.get("limit"), 1, 100);
  if (limit === "bad") return reject("条数必须是 1 到 100 的整数。");
  return { ok: true, action: { kind: "analyze", run: run === "yes", limit: limit ?? 20 } };
}

function parseLink(fields: URLSearchParams): ResearchDecision {
  const title = clip(fields.get("title"), MAX_TITLE);
  if (!title) return reject("请填写需求标题。");
  const extractionIds = idList(fields.getAll("extraction"));
  if (extractionIds === "bad") return reject("抽取编号不正确。");
  if (extractionIds.length === 0) return reject("请至少带上一条抽取。");
  return {
    ok: true,
    action: {
      kind: "link",
      title,
      statement: clip(fields.get("statement"), MAX_NOTE),
      domain: clip(fields.get("domain"), 80),
      extractionIds,
    },
  };
}

function parseOpportunity(fields: URLSearchParams): ResearchDecision {
  const demand = optionalInt(fields.get("demand"), 1, 2147483647);
  if (demand === "bad" || demand == null) return reject("请选择一条开放需求。");
  const title = clip(fields.get("title"), MAX_TITLE);
  if (!title) return reject("请填写机会标题。");
  return {
    ok: true,
    action: {
      kind: "opportunity",
      demandId: demand,
      title,
      summary: clip(fields.get("summary"), MAX_NOTE),
    },
  };
}

function idList(values: string[]): number[] | "bad" {
  if (values.length > MAX_IDS) return "bad";
  const ids: number[] = [];
  for (const value of values) {
    const id = optionalInt(value, 1, 2147483647);
    if (id === "bad" || id == null) return "bad";
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function optionalInt(raw: string | null, min: number, max: number): number | undefined | "bad" {
  if (raw == null || raw.trim() === "") return undefined;
  if (!/^\d+$/.test(raw.trim())) return "bad";
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) return "bad";
  return value;
}

function clip(raw: string | null, max: number): string | null {
  const value = raw?.trim() ?? "";
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

function reject(message: string): ResearchDecision {
  return { ok: false, status: 400, message };
}
