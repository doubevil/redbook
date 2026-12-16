import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { linkDemand } from "./cluster.js";
import { SIGNAL_KINDS, type SignalKind } from "./rules.js";

export const BACKFILL_NAME = "backfill_candidates_v3";

const ADOPTED = new Set<string>(SIGNAL_KINDS);
const SIGNAL_SET = new Set<string>(SIGNAL_KINDS);
const RESEARCH_STATUSES = ["pending", "researching", "pending_validation", "validated", "rejected"] as const;
const AUTHOR_EXPRESSIONS = ["unclassified", "genuine_problem", "experience_share", "marketing", "promotion"] as const;

export type EvidenceRole = "author_voice" | "commenter" | "reply";
export type CandidateStrength = "clear" | "possible" | "weak" | "none";
export type ResearchStatus = (typeof RESEARCH_STATUSES)[number];
export type AuthorExpression = (typeof AUTHOR_EXPRESSIONS)[number];

export interface PlannedSignal {
  kind: SignalKind;
  detail: "inquiry" | "intent" | null;
  quote: string | null;
}

export interface SourceExtraction {
  id: number;
  origin: "rule" | "ai" | "human";
  status: string;
  sourceKind: "note" | "comment";
  notePk: number;
  commentPk: number | null;
  reply: boolean;
  problem: string | null;
  persona: string | null;
  scene: string | null;
  desiredOutcome: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  confidence: string | null;
  paymentSignal: string | null;
  quote: string | null;
  signals: PlannedSignal[];
}

export interface CandidateDraft {
  sourceKey: string;
  sourceKind: "note" | "comment";
  notePk: number;
  commentPk: number | null;
  evidenceRole: EvidenceRole;
  strength: Exclude<CandidateStrength, "none">;
  ruleJudgment: "not_a_demand" | "unconfirmed" | "none";
  aiDemandJudgment: string | null;
  aiProblem: string | null;
  problem: string | null;
  targetUser: string | null;
  scenario: string | null;
  desiredOutcome: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  confidence: string | null;
  ruleIds: number[];
  aiIds: number[];
  signals: Array<PlannedSignal & { extractionId: number; origin: "rule" | "ai" }>;
}

export interface CandidateJudgment {
  extractionId: number;
  origin: string;
  status: string;
  problem: string | null;
}

export interface CandidateSignalView {
  origin: "rule" | "ai";
  kind: string;
  detail: string | null;
}

export interface CandidateCard {
  id: number;
  notePk: number;
  evidenceRole: EvidenceRole;
  authorExpression: string | null;
  strength: CandidateStrength;
  reviewStatus: string;
  problem: string | null;
  aiProblem: string | null;
  aiDemandJudgment: string | null;
  ruleJudgment: string | null;
  targetUser: string | null;
  scenario: string | null;
  desiredOutcome: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  confidence: string | null;
  sourceText: string;
  noteId: string | null;
  commentId: string | null;
  promotedDemandId: number | null;
  judgments: CandidateJudgment[];
  signals: CandidateSignalView[];
  href?: string;
  sourceLabel?: string;
}

export interface OpenDemandCard {
  id: number;
  title: string;
  statement: string | null;
  problem: string | null;
  targetUser: string | null;
  scenario: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  researchStatus: string;
  lastResearchedAt: string | null;
  evidenceCount: number;
  sourceCount: number;
}

export interface MergeSuggestionCard {
  id: number;
  recommendation: "merge" | "separate";
  status: string;
  statement: string | null;
  targetUser: string | null;
  scenario: string | null;
  desiredOutcome: string | null;
  similarities: string | null;
  disagreements: string | null;
  reason: string | null;
  notMergeReason: string | null;
  confidence: string | null;
  extractionIds: number[];
  quotes: string[];
}

/** Group stored judgments into candidates. One source stays one candidate. */
export function planCandidateDrafts(rows: readonly SourceExtraction[]): CandidateDraft[] {
  const groups = new Map<string, SourceExtraction[]>();
  for (const row of rows) {
    if (row.origin !== "rule" && row.origin !== "ai") continue;
    const key = sourceKey(row.sourceKind, row.notePk, row.commentPk);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  const drafts: CandidateDraft[] = [];
  for (const [key, group] of groups) {
    const draft = draftFor(key, group);
    if (draft) drafts.push(draft);
  }
  return drafts.sort((a, b) => a.sourceKey.localeCompare(b.sourceKey));
}

export function sourceKey(sourceKind: "note" | "comment", notePk: number, commentPk: number | null): string {
  return sourceKind === "comment" ? `comment:${commentPk}` : `note:${notePk}`;
}

export async function reconcileCandidates(conn: Connection, now: () => string = () => new Date().toISOString()): Promise<{ candidates: number; signals: number }> {
  const stamped = now();
  const rows = await loadSourceExtractions(conn);
  const drafts = planCandidateDrafts(rows);
  let signals = 0;
  let candidates = 0;
  await withTransaction(conn, async () => {
    for (const row of rows) {
      if (row.origin !== "rule" && row.origin !== "ai") continue;
      for (const signal of signalsFor(row)) {
        const inserted = await insertSignal(conn, row.id, row.origin, signal, stamped);
        if (inserted) signals += 1;
      }
    }
    for (const draft of drafts) {
      const id = await upsertCandidate(conn, draft, stamped);
      if (id != null) candidates += 1;
    }
    await recordBackfill(conn, stamped);
  });
  return { candidates, signals };
}

function sourceExcerpt(row: { comment_content: string | null; note_title: string | null; note_body: string | null }): string {
  const comment = row.comment_content?.trim();
  if (comment) return comment;
  return [row.note_title, row.note_body].map((value) => value?.trim() ?? "").filter(Boolean).join("\n");
}

export async function loadCandidateCards(conn: Connection): Promise<CandidateCard[]> {
  const [rows] = await conn.query<CandidateSql[]>(
    `SELECT c.id, c.note_pk, c.evidence_role, c.author_expression, c.strength, c.review_status,
            c.problem, c.ai_problem, c.ai_demand_judgment, c.rule_judgment,
            c.target_user, c.scenario, c.desired_outcome, c.current_solution, c.solution_gap,
            c.extraction_confidence, c.promoted_demand_id,
            n.note_id, n.title AS note_title, n.body AS note_body,
            cm.comment_id, cm.content AS comment_content
     FROM demand_candidates c
     INNER JOIN notes n ON n.id = c.note_pk
     LEFT JOIN comments cm ON cm.id = c.comment_pk
     ORDER BY c.id`
  );
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const marks = ids.map(() => "?").join(", ");
  const [links] = await conn.query<JudgmentSql[]>(
    `SELECT ce.candidate_id, e.id AS extraction_id, e.origin, e.status, e.problem
     FROM candidate_extractions ce
     INNER JOIN extractions e ON e.id = ce.extraction_id
     WHERE ce.candidate_id IN (${marks})
     ORDER BY e.id`,
    ids
  );
  const [signals] = await conn.query<SignalSql[]>(
    `SELECT ce.candidate_id, s.origin, s.kind, s.detail
     FROM candidate_extractions ce
     INNER JOIN demand_signals s ON s.extraction_id = ce.extraction_id
     WHERE ce.candidate_id IN (${marks})
     ORDER BY s.id`,
    ids
  );
  const judgments = new Map<number, CandidateJudgment[]>();
  for (const link of links) {
    const list = judgments.get(link.candidate_id) ?? [];
    list.push({
      extractionId: link.extraction_id,
      origin: link.origin,
      status: link.status,
      problem: link.problem,
    });
    judgments.set(link.candidate_id, list);
  }
  const byCandidate = new Map<number, CandidateSignalView[]>();
  for (const signal of signals) {
    const list = byCandidate.get(signal.candidate_id) ?? [];
    if (!list.some((item) => item.origin === signal.origin && item.kind === signal.kind && item.detail === signal.detail)) {
      list.push({ origin: signal.origin === "ai" ? "ai" : "rule", kind: signal.kind, detail: signal.detail });
    }
    byCandidate.set(signal.candidate_id, list);
  }
  return rows.map((row) => ({
    id: row.id,
    notePk: row.note_pk,
    evidenceRole: row.evidence_role as EvidenceRole,
    authorExpression: row.author_expression,
    strength: row.strength as CandidateStrength,
    reviewStatus: row.review_status,
    problem: row.problem,
    aiProblem: row.ai_problem,
    aiDemandJudgment: row.ai_demand_judgment,
    ruleJudgment: row.rule_judgment,
    targetUser: row.target_user,
    scenario: row.scenario,
    desiredOutcome: row.desired_outcome,
    currentSolution: row.current_solution,
    solutionGap: row.solution_gap,
    confidence: row.extraction_confidence,
    sourceText: sourceExcerpt(row),
    noteId: row.note_id,
    commentId: row.comment_id,
    promotedDemandId: row.promoted_demand_id,
    judgments: judgments.get(row.id) ?? [],
    signals: byCandidate.get(row.id) ?? [],
  }));
}

export async function loadOpenDemandCards(conn: Connection): Promise<OpenDemandCard[]> {
  const [rows] = await conn.query<OpenDemandSql[]>(
    `SELECT d.id, d.title, d.statement, d.problem, d.target_user, d.scenario, d.current_solution,
            d.solution_gap, d.research_status, d.last_researched_at,
            COUNT(DISTINCT de.extraction_id) AS evidence_count,
            COUNT(DISTINCT CASE
              WHEN e.comment_pk IS NOT NULL THEN CONCAT('c', e.comment_pk)
              WHEN e.note_pk IS NOT NULL THEN CONCAT('n', e.note_pk)
              ELSE NULL
            END) AS source_count
     FROM demands d
     LEFT JOIN demand_evidence de ON de.demand_id = d.id AND de.linked_by = 'human'
     LEFT JOIN extractions e ON e.id = de.extraction_id
     WHERE d.status = 'open'
     GROUP BY d.id
     ORDER BY d.id`
  );
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    statement: row.statement,
    problem: row.problem,
    targetUser: row.target_user,
    scenario: row.scenario,
    currentSolution: row.current_solution,
    solutionGap: row.solution_gap,
    researchStatus: row.research_status,
    lastResearchedAt: row.last_researched_at,
    evidenceCount: Number(row.evidence_count),
    sourceCount: Number(row.source_count),
  }));
}

export async function loadMergeSuggestionCards(conn: Connection): Promise<MergeSuggestionCard[]> {
  const [rows] = await conn.query<SuggestionSql[]>(
    `SELECT id, recommendation, status, statement, target_user, scenario, desired_outcome,
            similarities, disagreements, reason, not_merge_reason, confidence
     FROM merge_suggestions
     ORDER BY id`
  );
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const [members] = await conn.query<MemberSql[]>(
    `SELECT m.suggestion_id, m.extraction_id, e.quote
     FROM merge_suggestion_members m
     INNER JOIN extractions e ON e.id = m.extraction_id
     WHERE m.suggestion_id IN (${ids.map(() => "?").join(", ")})
     ORDER BY m.extraction_id`,
    ids
  );
  const grouped = new Map<number, MemberSql[]>();
  for (const member of members) {
    const list = grouped.get(member.suggestion_id) ?? [];
    list.push(member);
    grouped.set(member.suggestion_id, list);
  }
  return rows.map((row) => {
    const list = grouped.get(row.id) ?? [];
    return {
      id: row.id,
      recommendation: row.recommendation === "separate" ? "separate" : "merge",
      status: row.status,
      statement: row.statement,
      targetUser: row.target_user,
      scenario: row.scenario,
      desiredOutcome: row.desired_outcome,
      similarities: row.similarities,
      disagreements: row.disagreements,
      reason: row.reason,
      notMergeReason: row.not_merge_reason,
      confidence: row.confidence,
      extractionIds: list.map((item) => item.extraction_id),
      quotes: list.map((item) => item.quote ?? "").filter((quote) => quote.length > 0),
    };
  });
}

/** Human confirmation. Does not run from model output. */
export async function promoteCandidate(
  conn: Connection,
  input: { candidateId: number; title: string; problem: string; statement?: string | null; now?: () => string }
): Promise<{ demandId: number }> {
  const title = requireText(input.title, "请填写需求标题。");
  const problem = requireText(input.problem, "请填写问题描述。");
  const stamped = (input.now ?? (() => new Date().toISOString()))();
  return withTransaction(conn, async () => {
    const candidate = await lockCandidate(conn, input.candidateId);
    if (candidate.review_status === "rejected") throw new Error("这条候选已经人工排除。");
    if (candidate.review_status === "promoted" && candidate.promoted_demand_id != null) {
      throw new Error(`这条候选已经建成需求 ${candidate.promoted_demand_id}。`);
    }
    const extractionIds = await extractionIdsFor(conn, candidate.id);
    if (extractionIds.length === 0) throw new Error("这条候选没有可追溯的抽取。");
    const demandId = await insertOpenDemand(conn, {
      title,
      statement: clean(input.statement),
      problem,
      targetUser: candidate.target_user,
      scenario: candidate.scenario,
      desiredOutcome: candidate.desired_outcome,
      currentSolution: candidate.current_solution,
      solutionGap: candidate.solution_gap,
      stamped,
    });
    await linkExtractions(conn, demandId, extractionIds, stamped);
    await markPromoted(conn, [candidate.id], demandId, stamped);
    return { demandId };
  });
}

/** Human merge. Model suggestions never call this. */
export async function mergeCandidates(
  conn: Connection,
  input: { candidateIds: number[]; title: string; problem: string; now?: () => string }
): Promise<{ demandId: number; linked: number }> {
  const ids = [...new Set(input.candidateIds)];
  if (ids.length < 2) throw new Error("请至少选择两条候选。");
  const title = requireText(input.title, "请填写需求标题。");
  const problem = requireText(input.problem, "请填写问题描述。");
  const stamped = (input.now ?? (() => new Date().toISOString()))();
  return withTransaction(conn, async () => {
    const candidates = [];
    for (const id of ids) candidates.push(await lockCandidate(conn, id));
    if (candidates.some((row) => row.review_status === "rejected")) throw new Error("已排除的候选不能合并。");
    const promoted = [...new Set(candidates.map((row) => row.promoted_demand_id).filter((id): id is number => id != null))];
    if (promoted.length > 1) throw new Error("这些候选已经分属不同需求。");
    const extractionIds = [...new Set((await Promise.all(candidates.map((row) => extractionIdsFor(conn, row.id)))).flat())];
    if (extractionIds.length === 0) throw new Error("这些候选没有可追溯的抽取。");
    let demandId = promoted[0];
    if (demandId == null) {
      demandId = await insertOpenDemand(conn, {
        title,
        statement: null,
        problem,
        targetUser: null,
        scenario: null,
        desiredOutcome: null,
        currentSolution: null,
        solutionGap: null,
        stamped,
      });
    }
    const linked = await linkExtractions(conn, demandId, extractionIds, stamped);
    await markPromoted(conn, ids, demandId, stamped);
    return { demandId, linked };
  });
}

export async function linkCandidateToDemand(
  conn: Connection,
  candidateId: number,
  demandId: number,
  now: () => string = () => new Date().toISOString()
): Promise<void> {
  const stamped = now();
  await withTransaction(conn, async () => {
    const candidate = await lockCandidate(conn, candidateId);
    if (candidate.review_status === "rejected") throw new Error("已排除的候选不能关联。");
    const demand = await lockOpenDemand(conn, demandId);
    const extractionIds = await extractionIdsFor(conn, candidate.id);
    await linkExtractions(conn, demand.id, extractionIds, stamped);
    await markPromoted(conn, [candidate.id], demand.id, stamped);
  });
}

export async function setCandidateReview(
  conn: Connection,
  candidateId: number,
  status: "deferred" | "rejected",
  now: () => string = () => new Date().toISOString()
): Promise<void> {
  const stamped = now();
  await withTransaction(conn, async () => {
    const candidate = await lockCandidate(conn, candidateId);
    if (candidate.review_status === "promoted") throw new Error("已经建成需求的候选不能再排除。");
    await conn.query(`UPDATE demand_candidates SET review_status = ?, updated_at = ? WHERE id = ?`, [status, stamped, candidateId]);
  });
}

export async function editCandidate(
  conn: Connection,
  input: {
    candidateId: number;
    problem: string | null;
    targetUser: string | null;
    scenario: string | null;
    desiredOutcome: string | null;
    currentSolution: string | null;
    solutionGap: string | null;
    now?: () => string;
  }
): Promise<void> {
  const stamped = (input.now ?? (() => new Date().toISOString()))();
  await withTransaction(conn, async () => {
    await lockCandidate(conn, input.candidateId);
    await conn.query(
      `UPDATE demand_candidates
       SET problem = ?, target_user = ?, scenario = ?, desired_outcome = ?, current_solution = ?, solution_gap = ?, updated_at = ?
       WHERE id = ?`,
      [
        clean(input.problem),
        clean(input.targetUser),
        clean(input.scenario),
        clean(input.desiredOutcome),
        clean(input.currentSolution),
        clean(input.solutionGap),
        stamped,
        input.candidateId,
      ]
    );
  });
}

export async function setAuthorExpression(
  conn: Connection,
  candidateId: number,
  expression: AuthorExpression,
  now: () => string = () => new Date().toISOString()
): Promise<void> {
  if (!AUTHOR_EXPRESSIONS.includes(expression)) throw new Error("请选择作者表达类型。");
  const stamped = now();
  await withTransaction(conn, async () => {
    const candidate = await lockCandidate(conn, candidateId);
    if (candidate.evidence_role !== "author_voice") throw new Error("只有作者正文需要区分表达类型。");
    await conn.query(`UPDATE demand_candidates SET author_expression = ?, updated_at = ? WHERE id = ?`, [expression, stamped, candidateId]);
  });
}

export async function setResearchStatus(
  conn: Connection,
  demandId: number,
  status: ResearchStatus,
  now: () => string = () => new Date().toISOString()
): Promise<void> {
  if (!RESEARCH_STATUSES.includes(status)) throw new Error("研究状态不正确。");
  const stamped = now();
  await withTransaction(conn, async () => {
    const demand = await lockOpenDemand(conn, demandId);
    await conn.query(
      `UPDATE demands SET research_status = ?, last_researched_at = ?, updated_at = ? WHERE id = ?`,
      [status, stamped, stamped, demand.id]
    );
  });
}

/** Accepting a suggestion is a separate human step. Separate recommendations do not create a demand. */
export async function decideMergeSuggestion(
  conn: Connection,
  input: { suggestionId: number; decision: "accept" | "reject" | "defer"; title?: string | null; problem?: string | null; now?: () => string }
): Promise<{ demandId: number | null }> {
  const stamped = (input.now ?? (() => new Date().toISOString()))();
  const [rows] = await conn.query<Array<RowDataPacket & SuggestionSql>>(`SELECT * FROM merge_suggestions WHERE id = ?`, [input.suggestionId]);
  const suggestion = rows[0];
  if (!suggestion) throw new Error("没有找到这条归并建议。");
  if (suggestion.status !== "pending" && suggestion.status !== "deferred") throw new Error("这条建议已经处理过。");
  if (input.decision === "reject" || input.decision === "defer") {
    await conn.query(`UPDATE merge_suggestions SET status = ?, updated_at = ? WHERE id = ?`, [
      input.decision === "reject" ? "rejected" : "deferred",
      stamped,
      suggestion.id,
    ]);
    return { demandId: null };
  }
  if (suggestion.recommendation === "separate") {
    await conn.query(`UPDATE merge_suggestions SET status = 'accepted', updated_at = ? WHERE id = ?`, [stamped, suggestion.id]);
    return { demandId: null };
  }
  const title = requireText(input.title ?? suggestion.statement ?? "", "请填写需求标题。");
  const problem = requireText(input.problem ?? suggestion.statement ?? "", "请填写问题描述。");
  const [members] = await conn.query<MemberSql[]>(
    `SELECT suggestion_id, extraction_id, NULL AS quote FROM merge_suggestion_members WHERE suggestion_id = ? ORDER BY extraction_id`,
    [suggestion.id]
  );
  const extractionIds = members.map((member) => member.extraction_id);
  if (extractionIds.length < 2) throw new Error("归并建议至少要有两条抽取。");
  const [promoted] = await conn.query<Array<RowDataPacket & { promoted_demand_id: number }>>(
    `SELECT DISTINCT c.promoted_demand_id
     FROM demand_candidates c
     INNER JOIN candidate_extractions ce ON ce.candidate_id = c.id
     WHERE ce.extraction_id IN (${extractionIds.map(() => "?").join(", ")}) AND c.promoted_demand_id IS NOT NULL`,
    extractionIds
  );
  if (promoted.length > 0) throw new Error("这些抽取已经挂在开放需求上。");
  const linked = await linkDemand(conn, { title, statement: suggestion.statement, extractionIds, now: () => stamped });
  await conn.query(
    `UPDATE demands
     SET problem = ?, target_user = ?, scenario = ?, desired_outcome = ?, updated_at = ?
     WHERE id = ?`,
    [problem, suggestion.target_user, suggestion.scenario, suggestion.desired_outcome, stamped, linked.demandId]
  );
  await conn.query(`UPDATE merge_suggestions SET status = 'accepted', accepted_demand_id = ?, updated_at = ? WHERE id = ?`, [
    linked.demandId,
    stamped,
    suggestion.id,
  ]);
  await conn.query(
    `UPDATE demand_candidates c
     INNER JOIN candidate_extractions ce ON ce.candidate_id = c.id
     SET c.review_status = 'promoted', c.promoted_demand_id = ?, c.updated_at = ?
     WHERE ce.extraction_id IN (${extractionIds.map(() => "?").join(", ")}) AND c.review_status <> 'rejected'`,
    [linked.demandId, stamped, ...extractionIds]
  );
  return { demandId: linked.demandId };
}

export function parseAuthorExpression(value: string | null | undefined): AuthorExpression | null {
  if (value == null) return null;
  return AUTHOR_EXPRESSIONS.includes(value as AuthorExpression) ? (value as AuthorExpression) : null;
}

export function parseResearchStatus(value: string | null | undefined): ResearchStatus | null {
  if (value == null) return null;
  return RESEARCH_STATUSES.includes(value as ResearchStatus) ? (value as ResearchStatus) : null;
}

function draftFor(key: string, group: SourceExtraction[]): CandidateDraft | null {
  const rules = group.filter((row) => row.origin === "rule");
  const ais = group.filter((row) => row.origin === "ai");
  const adopted = rules.some((row) => row.signals.some((signal) => ADOPTED.has(signal.kind)));
  const affirming = ais.filter((row) => row.status === "unconfirmed" && nonempty(row.problem));
  const latestAi = ais.length === 0 ? null : ais[ais.length - 1]!;
  const aiProblem = [...affirming, ...ais].map((row) => nonempty(row.problem)).find((problem): problem is string => problem != null) ?? null;
  const strength = strengthOf(adopted, affirming, latestAi);
  if (strength === "none") return null;
  const sample = group[0]!;
  const structured = affirming.length > 0 ? affirming[affirming.length - 1]! : null;
  const signals = [
    ...rules.flatMap((row) => row.signals.map((signal) => ({ ...signal, extractionId: row.id, origin: "rule" as const }))),
    ...ais.flatMap((row) => signalsFor(row).map((signal) => ({ ...signal, extractionId: row.id, origin: "ai" as const }))),
  ];
  return {
    sourceKey: key,
    sourceKind: sample.sourceKind,
    notePk: sample.notePk,
    commentPk: sample.commentPk,
    evidenceRole: sample.sourceKind === "note" ? "author_voice" : sample.reply ? "reply" : "commenter",
    strength,
    ruleJudgment: rules.length === 0 ? "none" : rules.some((row) => row.status === "unconfirmed") ? "unconfirmed" : "not_a_demand",
    aiDemandJudgment: latestAi?.status ?? null,
    aiProblem,
    problem: structured ? nonempty(structured.problem) : null,
    targetUser: structured ? nonempty(structured.persona) : null,
    scenario: structured ? nonempty(structured.scene) : null,
    desiredOutcome: structured ? nonempty(structured.desiredOutcome) : null,
    currentSolution: structured ? nonempty(structured.currentSolution) : null,
    solutionGap: structured ? nonempty(structured.solutionGap) : null,
    confidence: structured ? nonempty(structured.confidence) : null,
    ruleIds: rules.map((row) => row.id),
    aiIds: ais.map((row) => row.id),
    signals,
  };
}

function strengthOf(
  adopted: boolean,
  affirming: readonly SourceExtraction[],
  latestAi: SourceExtraction | null
): CandidateStrength {
  if (adopted) return "clear";
  if (affirming.length > 0) return affirming.some((row) => row.confidence === "high") ? "clear" : "possible";
  if (latestAi?.status === "not_a_demand" && nonempty(latestAi.problem)) return "weak";
  return "none";
}

function signalsFor(row: SourceExtraction): PlannedSignal[] {
  if (row.origin === "rule") return row.signals.filter((signal) => SIGNAL_SET.has(signal.kind));
  if (row.paymentSignal === "paid") return [{ kind: "payment", detail: null, quote: row.quote }];
  if (row.paymentSignal === "seeking_paid") return [{ kind: "purchase_intent", detail: null, quote: row.quote }];
  if (row.paymentSignal === "seeking_free") return [{ kind: "seeking_free", detail: null, quote: row.quote }];
  return [];
}

async function loadSourceExtractions(conn: Connection): Promise<SourceExtraction[]> {
  const [rows] = await conn.query<SourceSql[]>(
    `SELECT e.id, e.origin, e.status, e.source_kind, e.note_pk, e.comment_pk,
            e.problem, e.persona, e.scene, e.desired_outcome, e.current_solution, e.solution_gap,
            e.confidence, e.payment_signal, e.quote, e.raw_result,
            c.parent_platform_comment_id AS parent_id
     FROM extractions e
     LEFT JOIN comments c ON c.id = e.comment_pk
     WHERE e.note_pk IS NOT NULL
     ORDER BY e.id`
  );
  return rows.map((row) => ({
    id: row.id,
    origin: row.origin === "ai" || row.origin === "human" ? row.origin : "rule",
    status: row.status,
    sourceKind: row.source_kind === "comment" ? "comment" : "note",
    notePk: row.note_pk,
    commentPk: row.comment_pk,
    reply: row.parent_id != null && String(row.parent_id).trim() !== "",
    problem: row.problem,
    persona: row.persona,
    scene: row.scene,
    desiredOutcome: row.desired_outcome,
    currentSolution: row.current_solution,
    solutionGap: row.solution_gap,
    confidence: row.confidence,
    paymentSignal: row.payment_signal,
    quote: row.quote,
    signals: parseRuleSignals(row.origin === "rule" ? row.raw_result : null),
  }));
}

function parseRuleSignals(raw: string | null): PlannedSignal[] {
  if (!raw) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (value == null || typeof value !== "object" || Array.isArray(value)) return [];
  const signals = (value as { signals?: unknown }).signals;
  if (!Array.isArray(signals)) return [];
  const parsed: PlannedSignal[] = [];
  for (const signal of signals) {
    if (signal == null || typeof signal !== "object") continue;
    const kind = (signal as { kind?: unknown }).kind;
    if (typeof kind !== "string" || !SIGNAL_SET.has(kind)) continue;
    const detailRaw = (signal as { detail?: unknown }).detail;
    const detail = detailRaw === "inquiry" || detailRaw === "intent" ? detailRaw : null;
    const quoteRaw = (signal as { quote?: unknown }).quote;
    parsed.push({ kind: kind as SignalKind, detail, quote: typeof quoteRaw === "string" && quoteRaw.trim() ? quoteRaw : null });
  }
  return parsed;
}

async function insertSignal(
  conn: Connection,
  extractionId: number,
  origin: "rule" | "ai",
  signal: PlannedSignal,
  createdAt: string
): Promise<boolean> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT IGNORE INTO demand_signals (extraction_id, origin, kind, detail, quote, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [extractionId, origin, signal.kind, signal.detail, signal.quote, createdAt]
  );
  return result.affectedRows > 0;
}

async function upsertCandidate(conn: Connection, draft: CandidateDraft, stamped: string): Promise<number | null> {
  const [existing] = await conn.query<IdSql[]>(`SELECT id FROM demand_candidates WHERE source_key = ? FOR UPDATE`, [draft.sourceKey]);
  let id = existing[0]?.id ?? null;
  let created = false;
  if (id == null) {
    const [inserted] = await conn.query<ResultSetHeader>(
      `INSERT INTO demand_candidates (
         source_kind, note_pk, comment_pk, source_key, evidence_role, author_expression,
         target_user, scenario, problem, desired_outcome, current_solution, solution_gap, extraction_confidence,
         ai_problem, ai_demand_judgment, rule_judgment, strength, review_status, promoted_demand_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
      [
        draft.sourceKind,
        draft.notePk,
        draft.commentPk,
        draft.sourceKey,
        draft.evidenceRole,
        draft.evidenceRole === "author_voice" ? "unclassified" : null,
        draft.targetUser,
        draft.scenario,
        draft.problem,
        draft.desiredOutcome,
        draft.currentSolution,
        draft.solutionGap,
        draft.confidence,
        draft.aiProblem,
        draft.aiDemandJudgment,
        draft.ruleJudgment,
        draft.strength,
        stamped,
        stamped,
      ]
    );
    id = inserted.insertId;
    created = true;
  } else {
    await conn.query(
      `UPDATE demand_candidates
       SET ai_problem = ?, ai_demand_judgment = ?, rule_judgment = ?, strength = ?, updated_at = ?
       WHERE id = ? AND review_status = 'pending'`,
      [draft.aiProblem, draft.aiDemandJudgment, draft.ruleJudgment, draft.strength, stamped, id]
    );
  }
  for (const extractionId of draft.ruleIds) await linkJudgment(conn, id, extractionId, "rule", stamped);
  for (const extractionId of draft.aiIds) await linkJudgment(conn, id, extractionId, "ai", stamped);
  return created ? id : null;
}

async function linkJudgment(
  conn: Connection,
  candidateId: number,
  extractionId: number,
  role: "rule" | "ai",
  createdAt: string
): Promise<void> {
  await conn.query(
    `INSERT IGNORE INTO candidate_extractions (candidate_id, extraction_id, judgment_role, created_at) VALUES (?, ?, ?, ?)`,
    [candidateId, extractionId, role, createdAt]
  );
}

async function recordBackfill(conn: Connection, stamped: string): Promise<void> {
  await conn.query(`INSERT IGNORE INTO data_migrations (name, applied_at) VALUES (?, ?)`, [BACKFILL_NAME, stamped]);
}

async function insertOpenDemand(
  conn: Connection,
  input: {
    title: string;
    statement: string | null;
    problem: string;
    targetUser: string | null;
    scenario: string | null;
    desiredOutcome: string | null;
    currentSolution: string | null;
    solutionGap: string | null;
    stamped: string;
  }
): Promise<number> {
  const [created] = await conn.query<ResultSetHeader>(
    `INSERT INTO demands (
       title, statement, domain, status, merged_into_id,
       target_user, scenario, problem, desired_outcome, current_solution, solution_gap,
       research_status, last_researched_at, created_at, updated_at
     ) VALUES (?, ?, NULL, 'open', NULL, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`,
    [
      input.title,
      input.statement,
      input.targetUser,
      input.scenario,
      input.problem,
      input.desiredOutcome,
      input.currentSolution,
      input.solutionGap,
      input.stamped,
      input.stamped,
    ]
  );
  return created.insertId;
}

async function linkExtractions(conn: Connection, demandId: number, extractionIds: number[], stamped: string): Promise<number> {
  let linked = 0;
  for (const extractionId of extractionIds) {
    const [result] = await conn.query<ResultSetHeader>(
      `INSERT IGNORE INTO demand_evidence (demand_id, extraction_id, linked_by, created_at) VALUES (?, ?, 'human', ?)`,
      [demandId, extractionId, stamped]
    );
    if (result.affectedRows > 0) linked += 1;
  }
  return linked;
}

async function markPromoted(conn: Connection, candidateIds: number[], demandId: number, stamped: string): Promise<void> {
  await conn.query(
    `UPDATE demand_candidates
     SET review_status = 'promoted', promoted_demand_id = ?, updated_at = ?
     WHERE id IN (${candidateIds.map(() => "?").join(", ")})`,
    [demandId, stamped, ...candidateIds]
  );
}

async function extractionIdsFor(conn: Connection, candidateId: number): Promise<number[]> {
  const [rows] = await conn.query<IdSql[]>(`SELECT extraction_id AS id FROM candidate_extractions WHERE candidate_id = ? ORDER BY extraction_id`, [
    candidateId,
  ]);
  return rows.map((row) => row.id);
}

async function lockCandidate(conn: Connection, candidateId: number): Promise<CandidateLock> {
  const [rows] = await conn.query<CandidateLock[]>(
    `SELECT id, review_status, promoted_demand_id, evidence_role, target_user, scenario, desired_outcome, current_solution, solution_gap
     FROM demand_candidates WHERE id = ? FOR UPDATE`,
    [candidateId]
  );
  const row = rows[0];
  if (!row) throw new Error("没有找到这条候选。");
  return row;
}

async function lockOpenDemand(conn: Connection, demandId: number): Promise<{ id: number }> {
  const [rows] = await conn.query<Array<RowDataPacket & { id: number; status: string }>>(
    `SELECT id, status FROM demands WHERE id = ? FOR UPDATE`,
    [demandId]
  );
  const row = rows[0];
  if (!row) throw new Error("没有找到这条需求。");
  if (row.status !== "open") throw new Error("这条需求不是开放状态。");
  return { id: row.id };
}

async function withTransaction<T>(conn: Connection, fn: () => Promise<T>): Promise<T> {
  await conn.beginTransaction();
  try {
    const value = await fn();
    await conn.commit();
    return value;
  } catch (err) {
    await conn.rollback();
    throw err;
  }
}

function nonempty(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function clean(value: string | null | undefined): string | null {
  return nonempty(value);
}

function requireText(value: string, message: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(message);
  return trimmed;
}

interface SourceSql extends RowDataPacket {
  id: number;
  origin: string;
  status: string;
  source_kind: string;
  note_pk: number;
  comment_pk: number | null;
  problem: string | null;
  persona: string | null;
  scene: string | null;
  desired_outcome: string | null;
  current_solution: string | null;
  solution_gap: string | null;
  confidence: string | null;
  payment_signal: string | null;
  quote: string | null;
  raw_result: string | null;
  parent_id: string | null;
}

interface IdSql extends RowDataPacket {
  id: number;
}

interface CandidateLock extends RowDataPacket {
  id: number;
  review_status: string;
  promoted_demand_id: number | null;
  evidence_role: string;
  target_user: string | null;
  scenario: string | null;
  desired_outcome: string | null;
  current_solution: string | null;
  solution_gap: string | null;
}

interface CandidateSql extends RowDataPacket {
  id: number;
  note_pk: number;
  evidence_role: string;
  author_expression: string | null;
  strength: string;
  review_status: string;
  problem: string | null;
  ai_problem: string | null;
  ai_demand_judgment: string | null;
  rule_judgment: string | null;
  target_user: string | null;
  scenario: string | null;
  desired_outcome: string | null;
  current_solution: string | null;
  solution_gap: string | null;
  extraction_confidence: string | null;
  promoted_demand_id: number | null;
  note_id: string | null;
  note_title: string | null;
  note_body: string | null;
  comment_id: string | null;
  comment_content: string | null;
}

interface JudgmentSql extends RowDataPacket {
  candidate_id: number;
  extraction_id: number;
  origin: string;
  status: string;
  problem: string | null;
}

interface SignalSql extends RowDataPacket {
  candidate_id: number;
  origin: string;
  kind: string;
  detail: string | null;
}

interface OpenDemandSql extends RowDataPacket {
  id: number;
  title: string;
  statement: string | null;
  problem: string | null;
  target_user: string | null;
  scenario: string | null;
  current_solution: string | null;
  solution_gap: string | null;
  research_status: string;
  last_researched_at: string | null;
  evidence_count: number;
  source_count: number;
}

interface SuggestionSql extends RowDataPacket {
  id: number;
  recommendation: string;
  status: string;
  statement: string | null;
  target_user: string | null;
  scenario: string | null;
  desired_outcome: string | null;
  similarities: string | null;
  disagreements: string | null;
  reason: string | null;
  not_merge_reason: string | null;
  confidence: string | null;
}

interface MemberSql extends RowDataPacket {
  suggestion_id: number;
  extraction_id: number;
  quote: string | null;
}
