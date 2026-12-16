export type ResearchAction =
  | { kind: "signals" }
  | { kind: "analyze"; run: boolean; limit: number }
  | { kind: "link"; title: string; statement: string | null; domain: string | null; extractionIds: number[] }
  | { kind: "promote"; candidateId: number; title: string; problem: string; statement: string | null }
  | { kind: "defer-candidate"; candidateId: number }
  | { kind: "exclude-candidate"; candidateId: number }
  | {
      kind: "edit-candidate";
      candidateId: number;
      problem: string | null;
      targetUser: string | null;
      scenario: string | null;
      desiredOutcome: string | null;
      currentSolution: string | null;
      solutionGap: string | null;
    }
  | { kind: "link-candidate"; candidateId: number; demandId: number }
  | { kind: "author-expression"; candidateId: number; expression: string }
  | { kind: "merge-candidates"; candidateIds: number[]; title: string; problem: string }
  | { kind: "suggestion"; suggestionId: number; decision: "accept" | "reject" | "defer"; title: string | null; problem: string | null }
  | { kind: "research-status"; demandId: number; researchStatus: string }
  | { kind: "opportunity"; demandId: number; title: string; summary: string | null }
  | { kind: "clear"; confirm: boolean };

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
  if (step === "promote") return parsePromote(fields);
  if (step === "defer-candidate") return parseCandidate(fields, "defer-candidate");
  if (step === "exclude-candidate") return parseCandidate(fields, "exclude-candidate");
  if (step === "edit-candidate") return parseEditCandidate(fields);
  if (step === "link-candidate") return parseLinkCandidate(fields);
  if (step === "author-expression") return parseAuthorExpression(fields);
  if (step === "merge-candidates") return parseMergeCandidates(fields);
  if (step === "suggestion") return parseSuggestion(fields);
  if (step === "research-status") return parseResearchStatus(fields);
  if (step === "opportunity") return parseOpportunity(fields);
  if (step === "clear") return { ok: true, action: { kind: "clear", confirm: fields.get("confirm") === "yes" } };
  return reject("无法识别这次整理。");
}

function parseAnalyze(fields: URLSearchParams): ResearchDecision {
  const run = fields.get("run")?.trim() ?? "";
  if (run !== "plan" && run !== "yes") return reject("请开始分析。");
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

function parsePromote(fields: URLSearchParams): ResearchDecision {
  const candidateId = optionalInt(fields.get("candidate"), 1, 2147483647);
  if (candidateId === "bad" || candidateId == null) return reject("请选择一条候选。");
  const title = clip(fields.get("title"), MAX_TITLE);
  if (!title) return reject("请填写需求标题。");
  const problem = clip(fields.get("problem"), MAX_NOTE);
  if (!problem) return reject("请填写问题描述。");
  return { ok: true, action: { kind: "promote", candidateId, title, problem, statement: clip(fields.get("statement"), MAX_NOTE) } };
}

function parseCandidate(fields: URLSearchParams, kind: "defer-candidate" | "exclude-candidate"): ResearchDecision {
  const candidateId = optionalInt(fields.get("candidate"), 1, 2147483647);
  if (candidateId === "bad" || candidateId == null) return reject("请选择一条候选。");
  return { ok: true, action: { kind, candidateId } };
}

function parseEditCandidate(fields: URLSearchParams): ResearchDecision {
  const candidateId = optionalInt(fields.get("candidate"), 1, 2147483647);
  if (candidateId === "bad" || candidateId == null) return reject("请选择一条候选。");
  return {
    ok: true,
    action: {
      kind: "edit-candidate",
      candidateId,
      problem: clip(fields.get("problem"), MAX_NOTE),
      targetUser: clip(fields.get("target_user"), MAX_TITLE),
      scenario: clip(fields.get("scenario"), MAX_NOTE),
      desiredOutcome: clip(fields.get("desired_outcome"), MAX_NOTE),
      currentSolution: clip(fields.get("current_solution"), MAX_NOTE),
      solutionGap: clip(fields.get("solution_gap"), MAX_NOTE),
    },
  };
}

function parseLinkCandidate(fields: URLSearchParams): ResearchDecision {
  const candidateId = optionalInt(fields.get("candidate"), 1, 2147483647);
  const demandId = optionalInt(fields.get("demand"), 1, 2147483647);
  if (candidateId === "bad" || candidateId == null) return reject("请选择一条候选。");
  if (demandId === "bad" || demandId == null) return reject("请选择一条开放需求。");
  return { ok: true, action: { kind: "link-candidate", candidateId, demandId } };
}

function parseAuthorExpression(fields: URLSearchParams): ResearchDecision {
  const candidateId = optionalInt(fields.get("candidate"), 1, 2147483647);
  if (candidateId === "bad" || candidateId == null) return reject("请选择一条候选。");
  const expression = fields.get("expression")?.trim() ?? "";
  if (!expression) return reject("请选择作者表达类型。");
  return { ok: true, action: { kind: "author-expression", candidateId, expression } };
}

function parseMergeCandidates(fields: URLSearchParams): ResearchDecision {
  const candidateIds = idList(fields.getAll("candidate"));
  if (candidateIds === "bad" || candidateIds.length < 2) return reject("请至少选择两条候选。");
  const title = clip(fields.get("title"), MAX_TITLE);
  if (!title) return reject("请填写需求标题。");
  const problem = clip(fields.get("problem"), MAX_NOTE);
  if (!problem) return reject("请填写问题描述。");
  return { ok: true, action: { kind: "merge-candidates", candidateIds, title, problem } };
}

function parseSuggestion(fields: URLSearchParams): ResearchDecision {
  const suggestionId = optionalInt(fields.get("suggestion"), 1, 2147483647);
  if (suggestionId === "bad" || suggestionId == null) return reject("请选择一条归并建议。");
  const decision = fields.get("decision")?.trim() ?? "";
  if (decision !== "accept" && decision !== "reject" && decision !== "defer") return reject("请选择如何处理这条建议。");
  return {
    ok: true,
    action: {
      kind: "suggestion",
      suggestionId,
      decision,
      title: clip(fields.get("title"), MAX_TITLE),
      problem: clip(fields.get("problem"), MAX_NOTE),
    },
  };
}

function parseResearchStatus(fields: URLSearchParams): ResearchDecision {
  const demandId = optionalInt(fields.get("demand"), 1, 2147483647);
  if (demandId === "bad" || demandId == null) return reject("请选择一条开放需求。");
  const researchStatus = fields.get("research_status")?.trim() ?? "";
  if (!researchStatus) return reject("请选择研究状态。");
  return { ok: true, action: { kind: "research-status", demandId, researchStatus } };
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
