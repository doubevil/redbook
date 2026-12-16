import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import type { ModelProvider } from "./provider.js";

export const CLUSTER_PROMPT_VERSION = "cluster-2";
export const CLUSTER_SCHEMA_NAME = "cluster_suggestion";

const CLUSTER_STATUSES = new Set(["unconfirmed", "confirmed"]);

export interface ExtractionSnapshot {
  id: number;
  status: string;
  problem: string | null;
  quote: string | null;
}

export interface ReviewSnapshot {
  action: "confirm" | "reject" | "edit";
  editedJson: string | null;
}

export interface ClusterCandidate {
  id: number;
  problem: string;
  quote: string | null;
  targetUser?: string | null;
  scenario?: string | null;
  desiredOutcome?: string | null;
  currentSolution?: string | null;
  /** Filled by the research page when this extraction can open a search result. */
  href?: string;
  /** Note heading for that search result. Filled by the research page. */
  sourceLabel?: string;
}

export interface IdenticalProblemGroup {
  /** Problem text after whitespace removal and fullwidth folding. */
  problem: string;
  extractionIds: number[];
  /** Search-result links for the extractions in this group. Filled by the research page. */
  sourceHrefs?: Array<{ href: string; label?: string }>;
}

export interface ClusterSuggestion {
  extractionIds: number[];
  statement: string | null;
  recommendation?: "merge" | "separate";
  targetUser?: string | null;
  scenario?: string | null;
  desiredOutcome?: string | null;
  similarities?: string | null;
  disagreements?: string | null;
  reason?: string | null;
  notMergeReason?: string | null;
  confidence?: "low" | "medium" | "high";
}

export interface SuggestionParse {
  suggestions: ClusterSuggestion[];
  separated: ClusterSuggestion[];
  rejected: number;
}

export interface ClusterSuggestResult {
  runId: number | null;
  status: "succeeded" | "partial" | "failed";
  suggestions: ClusterSuggestion[];
  /** False when fewer than two candidates exist, so no model request and no run are created. */
  sent: boolean;
  candidates: number;
}

export interface DemandEvidenceView {
  extractionId: number;
  quote: string | null;
  webUrl: string | null;
  noteId: string | null;
  commentId: string | null;
  linkedBy: string;
}

export interface DemandDetail {
  id: number;
  title: string;
  statement: string | null;
  domain: string | null;
  status: string;
  mergedIntoId: number | null;
  targetUser: string | null;
  scenario: string | null;
  problem: string | null;
  desiredOutcome: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  researchStatus: string;
  lastResearchedAt: string | null;
  sourceCount: number;
  evidence: DemandEvidenceView[];
}

export interface RetainedDemandTally {
  demandId: number;
  evidenceCount: number;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Fold fullwidth characters and remove whitespace so identical sentences can be listed.
 * This is exact text matching, not a judgement that two wordings are the same demand.
 */
export function normalizeProblem(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, "");
}

/** Latest review wins. Confirm and reject change status; an edit overlays the fields it names. */
export function effectiveExtraction(extraction: ExtractionSnapshot, reviews: readonly ReviewSnapshot[]): ExtractionSnapshot {
  let status = extraction.status;
  let problem = extraction.problem;
  let quote = extraction.quote;
  for (const review of reviews) {
    if (review.action === "reject") {
      status = "rejected";
      continue;
    }
    if (review.action === "confirm") {
      status = "confirmed";
      continue;
    }
    const edited = parseEditedObject(review.editedJson);
    if (!edited) continue;
    if (typeof edited.status === "string") status = edited.status;
    if (Object.prototype.hasOwnProperty.call(edited, "problem")) problem = textOrNull(edited.problem);
    if (Object.prototype.hasOwnProperty.call(edited, "quote")) quote = typeof edited.quote === "string" && edited.quote.length > 0 ? edited.quote : null;
  }
  return { id: extraction.id, status, problem, quote };
}

/** Groups of two or more extractions whose normalized problem text is the same. */
export function groupIdenticalProblems(items: readonly ClusterCandidate[]): IdenticalProblemGroup[] {
  const groups = new Map<string, number[]>();
  for (const item of items) {
    const key = normalizeProblem(item.problem);
    if (!key) continue;
    const ids = groups.get(key);
    if (ids) ids.push(item.id);
    else groups.set(key, [item.id]);
  }
  const listed: IdenticalProblemGroup[] = [];
  for (const [problem, extractionIds] of groups) {
    if (extractionIds.length < 2) continue;
    listed.push({ problem, extractionIds: [...extractionIds].sort((a, b) => a - b) });
  }
  return listed;
}

export function formatIdenticalProblems(groups: readonly IdenticalProblemGroup[]): string {
  if (groups.length === 0) return "No identical problem sentences.";
  return groups.map((group) => `problem: ${group.problem}\nextractions: ${group.extractionIds.join(", ")}`).join("\n");
}

export function clusterSystemPrompt(): string {
  return [
    `只根据给定抽取列表作答，并且只输出一个 JSON 对象（${CLUSTER_SCHEMA_NAME}）。`,
    "归并要同时看目标用户、使用场景、问题本质、期望结果和当前解决方式。",
    "都提到工具、APP 或软件，不能单独作为归并理由。拿不准就不要放进任何 group。",
    "groups 是建议归并。separations 是建议保持独立。extraction_ids 必须来自输入，而且至少两个。",
    "statement 用一句话写出共同的问题本质，无法概括时返回 null。",
    "reason 写建议归并的理由。not_merge_reason 写不建议归并的理由。similarities 和 disagreements 分别写相似和不一致。",
    "这只是建议。不要声称已经写入需求或证据。",
    "不要输出市场容量、收入预测或总分。",
    '形状：{"groups":[{"extraction_ids":[1,2],"statement":null,"target_user":null,"scenario":null,"desired_outcome":null,"similarities":null,"disagreements":null,"reason":null,"not_merge_reason":null,"confidence":null}],"separations":[]}。',
  ].join("\n");
}

export function clusterUserPrompt(candidates: readonly ClusterCandidate[]): string {
  return candidates
    .map((item) =>
      [
        `extraction_id: ${item.id}`,
        `problem: ${item.problem}`,
        `quote: ${item.quote ?? ""}`,
        `target_user: ${item.targetUser ?? ""}`,
        `scenario: ${item.scenario ?? ""}`,
        `desired_outcome: ${item.desiredOutcome ?? ""}`,
        `current_solution: ${item.currentSolution ?? ""}`,
      ].join("\n")
    )
    .join("\n\n");
}

export function formatClusterPlan(args: { baseUrl: string; candidates: number }): string {
  return `将向 ${args.baseUrl} 发送 ${args.candidates} 条抽取，只请求配对建议。\n没有 --yes，尚未发送。`;
}

export function formatClusterResult(result: ClusterSuggestResult): string {
  if (!result.sent || result.runId == null) {
    return "Fewer than 2 extractions have a problem sentence. No request was sent.";
  }
  const lines = [`run ${result.runId} ${result.status} suggestions=${result.suggestions.length} linked=0`];
  for (const suggestion of result.suggestions) {
    lines.push(`extractions: ${suggestion.extractionIds.join(", ")}`);
    if (suggestion.statement) lines.push(`statement: ${suggestion.statement}`);
  }
  return lines.join("\n");
}

export function formatDemandDetail(detail: DemandDetail): string {
  const lines = [
    `demand ${detail.id} ${detail.status}`,
    `title: ${detail.title}`,
    `statement: ${detail.statement ?? ""}`,
    `problem: ${detail.problem ?? ""}`,
    `research_status: ${detail.researchStatus}`,
    `domain: ${detail.domain ?? ""}`,
    `merged_into: ${detail.mergedIntoId ?? ""}`,
    `sources: ${detail.sourceCount}`,
  ];
  for (const item of detail.evidence) {
    lines.push(`extraction ${item.extractionId}`);
    lines.push(`quote: ${item.quote ?? ""}`);
    lines.push(`web_url: ${item.webUrl ?? ""}`);
    lines.push(`note_id: ${item.noteId ?? ""}`);
    lines.push(`comment_id: ${item.commentId ?? ""}`);
    lines.push(`linked_by: ${item.linkedBy}`);
  }
  return lines.join("\n");
}

/** Read groups from model JSON. Extra keys, including any evidence payload, are ignored. */
export function parseClusterSuggestion(raw: string, allowedIds: ReadonlySet<number>): Parsed<SuggestionParse> {
  const obj = readModelObject(raw);
  if (!obj.ok) return obj;
  if (!Object.prototype.hasOwnProperty.call(obj.value, "groups") || !Array.isArray(obj.value.groups)) {
    return { ok: false, reason: "model output has no groups array" };
  }
  const suggestions: ClusterSuggestion[] = [];
  let rejected = 0;
  for (const group of obj.value.groups) {
    const parsed = parseGroup(group, allowedIds, "merge");
    if (!parsed) {
      rejected += 1;
      continue;
    }
    suggestions.push(parsed);
  }
  const separated: ClusterSuggestion[] = [];
  if (Object.prototype.hasOwnProperty.call(obj.value, "separations")) {
    if (!Array.isArray(obj.value.separations)) return { ok: false, reason: "separations is not an array" };
    for (const group of obj.value.separations) {
      const parsed = parseGroup(group, allowedIds, "separate");
      if (!parsed) {
        rejected += 1;
        continue;
      }
      separated.push(parsed);
    }
  }
  return { ok: true, value: { suggestions, separated, rejected } };
}

export interface DemandBoard {
  groups: IdenticalProblemGroup[];
  singles: ClusterCandidate[];
}

export async function listIdenticalProblems(conn: Connection): Promise<IdenticalProblemGroup[]> {
  return groupIdenticalProblems(await loadClusterCandidates(conn));
}

/** Identical sentences can be linked. A single problem sentence is listed so the page can say why it is not linked yet. */
export async function listDemandBoard(conn: Connection): Promise<DemandBoard> {
  const candidates = await loadClusterCandidates(conn);
  const groups = groupIdenticalProblems(candidates);
  const grouped = new Set(groups.flatMap((group) => group.extractionIds));
  return { groups, singles: candidates.filter((item) => !grouped.has(item.id)) };
}

export async function countClusterCandidates(conn: Connection): Promise<number> {
  return (await loadClusterCandidates(conn)).length;
}

/**
 * Ask the model for pairs. The run is recorded as cluster_suggest.
 * This function does not insert demands or demand_evidence.
 */
export async function suggestClusters(
  conn: Connection,
  provider: ModelProvider,
  options: { promptVersion?: string; now?: () => string } = {}
): Promise<ClusterSuggestResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const promptVersion = options.promptVersion?.trim() || CLUSTER_PROMPT_VERSION;
  const candidates = await loadClusterCandidates(conn);
  if (candidates.length < 2) {
    return { runId: null, status: "succeeded", suggestions: [], sent: false, candidates: candidates.length };
  }

  const runId = await insertClusterRun(conn, provider, promptVersion, candidates.length, now());
  try {
    const raw = await provider.completeJson({
      system: clusterSystemPrompt(),
      user: clusterUserPrompt(candidates),
      schemaName: CLUSTER_SCHEMA_NAME,
    });
    const parsed = parseClusterSuggestion(raw, new Set(candidates.map((item) => item.id)));
    if (!parsed.ok) {
      await finishClusterRun(conn, runId, "partial", 0, parsed.reason, now());
      return { runId, status: "partial", suggestions: [], sent: true, candidates: candidates.length };
    }
    const stored = await persistClusterSuggestions(conn, runId, [...parsed.value.suggestions, ...parsed.value.separated], now());
    const status = parsed.value.rejected > 0 ? "partial" : "succeeded";
    const reason =
      parsed.value.rejected > 0 ? `rejected ${parsed.value.rejected} group(s) that did not cite input extraction ids` : null;
    await finishClusterRun(conn, runId, status, stored, reason, now());
    return {
      runId,
      status,
      suggestions: parsed.value.suggestions,
      sent: true,
      candidates: candidates.length,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("Model request failed")) {
      await finishClusterRun(conn, runId, "partial", 0, message.slice(0, 200), now()).catch(() => undefined);
      return { runId, status: "partial", suggestions: [], sent: true, candidates: candidates.length };
    }
    await finishClusterRun(conn, runId, "failed", 0, message, now()).catch(() => undefined);
    throw err;
  }
}

export async function linkDemand(
  conn: Connection,
  input: {
    demandId?: number;
    title?: string;
    statement?: string | null;
    domain?: string | null;
    extractionIds: number[];
    now?: () => string;
  }
): Promise<{ demandId: number; linked: number }> {
  const extractionIds = [...new Set(input.extractionIds)];
  if (extractionIds.length === 0) throw new Error("Pass at least one --extraction.");
  const creating = input.demandId == null;
  const title = cleanText(input.title);
  if (creating && !title) throw new Error("--title must not be empty.");
  const now = input.now ?? (() => new Date().toISOString());
  const stamped = now();

  return withTransaction(conn, async () => {
    let demandId: number;
    if (creating) {
      const [created] = await conn.query<ResultSetHeader>(
        `INSERT INTO demands (title, statement, domain, status, merged_into_id, created_at, updated_at)
         VALUES (?, ?, ?, 'open', NULL, ?, ?)`,
        [title, cleanText(input.statement), cleanText(input.domain), stamped, stamped]
      );
      demandId = created.insertId;
    } else {
      const demand = await lockDemand(conn, input.demandId!);
      requireOpen(demand);
      demandId = demand.id;
      await conn.query(`UPDATE demands SET updated_at = ? WHERE id = ?`, [stamped, demandId]);
    }

    const [found] = await conn.query<IdRow[]>(
      `SELECT id FROM extractions WHERE id IN (${extractionIds.map(() => "?").join(", ")})`,
      extractionIds
    );
    const have = new Set(found.map((row) => row.id));
    const missing = extractionIds.find((id) => !have.has(id));
    if (missing != null) throw new Error(`Extraction ${missing} was not found.`);

    for (const extractionId of extractionIds) {
      try {
        await conn.query(
          `INSERT INTO demand_evidence (demand_id, extraction_id, linked_by, created_at)
           VALUES (?, ?, 'human', ?)`,
          [demandId, extractionId, stamped]
        );
      } catch (err) {
        if (isDuplicate(err)) throw new Error(`Extraction ${extractionId} is already linked to demand ${demandId}.`);
        throw err;
      }
    }
    return { demandId, linked: extractionIds.length };
  });
}

export async function showDemand(conn: Connection, demandId: number): Promise<DemandDetail> {
  const demands = await loadDemandNodes(conn);
  const demand = demands.get(demandId);
  if (!demand) throw new Error(`Demand ${demandId} was not found.`);
  const evidenceRows = await loadEvidence(conn);
  const quotes = await loadEffectiveQuotes(conn);
  const included = evidenceRows.filter((row) =>
    demand.status === "open" ? retainedId(row.demandId, demands) === demandId : row.demandId === demandId
  );
  const evidence = dedupeEvidence(included, quotes);
  const profile = await loadDemandProfile(conn, demand.id);
  const sources = new Set(evidence.map((item) => (item.commentId ? `c:${item.commentId}` : `n:${item.noteId ?? ""}`)));
  return {
    id: demand.id,
    title: demand.title,
    statement: demand.statement,
    domain: demand.domain,
    status: demand.status,
    mergedIntoId: demand.mergedIntoId,
    targetUser: profile.targetUser,
    scenario: profile.scenario,
    problem: profile.problem,
    desiredOutcome: profile.desiredOutcome,
    currentSolution: profile.currentSolution,
    solutionGap: profile.solutionGap,
    researchStatus: profile.researchStatus,
    lastResearchedAt: profile.lastResearchedAt,
    sourceCount: sources.size,
    evidence,
  };
}

async function loadDemandProfile(
  conn: Connection,
  demandId: number
): Promise<{
  targetUser: string | null;
  scenario: string | null;
  problem: string | null;
  desiredOutcome: string | null;
  currentSolution: string | null;
  solutionGap: string | null;
  researchStatus: string;
  lastResearchedAt: string | null;
}> {
  const [rows] = await conn.query<
    Array<
      RowDataPacket & {
        target_user: string | null;
        scenario: string | null;
        problem: string | null;
        desired_outcome: string | null;
        current_solution: string | null;
        solution_gap: string | null;
        research_status: string | null;
        last_researched_at: string | null;
      }
    >
  >(
    `SELECT target_user, scenario, problem, desired_outcome, current_solution, solution_gap, research_status, last_researched_at
     FROM demands WHERE id = ?`,
    [demandId]
  );
  const row = rows[0];
  return {
    targetUser: row?.target_user ?? null,
    scenario: row?.scenario ?? null,
    problem: row?.problem ?? null,
    desiredOutcome: row?.desired_outcome ?? null,
    currentSolution: row?.current_solution ?? null,
    solutionGap: row?.solution_gap ?? null,
    researchStatus: row?.research_status ?? "pending",
    lastResearchedAt: row?.last_researched_at ?? null,
  };
}

export async function mergeDemand(
  conn: Connection,
  sourceId: number,
  intoId: number,
  now: () => string = () => new Date().toISOString()
): Promise<{ retainedId: number; evidenceCount: number }> {
  if (sourceId === intoId) throw new Error("A demand cannot be merged into itself.");
  const stamped = now();
  await withTransaction(conn, async () => {
    const source = await lockDemand(conn, sourceId);
    const into = await lockDemand(conn, intoId);
    requireOpen(source);
    requireOpen(into);
    await conn.query(
      `UPDATE demands SET status = 'merged', merged_into_id = ?, updated_at = ? WHERE id = ? AND status = 'open'`,
      [intoId, stamped, sourceId]
    );
  });
  const tally = await tallyRetainedDemands(conn);
  const kept = tally.find((row) => row.demandId === intoId);
  return { retainedId: intoId, evidenceCount: kept?.evidenceCount ?? 0 };
}

/** Sets status to dropped. The demand row and its evidence stay. */
export async function dropDemand(conn: Connection, demandId: number, now: () => string = () => new Date().toISOString()): Promise<void> {
  await withTransaction(conn, async () => {
    const demand = await lockDemand(conn, demandId);
    if (demand.status === "dropped") throw new Error(`Demand ${demandId} is already dropped.`);
    requireOpen(demand);
    await conn.query(`UPDATE demands SET status = 'dropped', updated_at = ? WHERE id = ? AND status = 'open'`, [now(), demandId]);
  });
}

/**
 * One row per open demand. Evidence on a merged demand is counted on the demand it points at.
 * linked_by other than human is not counted. Rows are not moved or copied.
 */
export async function tallyRetainedDemands(conn: Connection): Promise<RetainedDemandTally[]> {
  const demands = await loadDemandNodes(conn);
  const evidence = await loadEvidence(conn);
  const sets = new Map<number, Set<number>>();
  for (const demand of demands.values()) {
    if (demand.status === "open") sets.set(demand.id, new Set());
  }
  for (const row of evidence) {
    if (row.linkedBy !== "human") continue;
    const root = retainedId(row.demandId, demands);
    if (root == null) continue;
    sets.get(root)?.add(row.extractionId);
  }
  return [...sets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([demandId, ids]) => ({ demandId, evidenceCount: ids.size }));
}

interface DemandNode {
  id: number;
  title: string;
  statement: string | null;
  domain: string | null;
  status: string;
  mergedIntoId: number | null;
}

interface EvidenceRow {
  id: number;
  demandId: number;
  extractionId: number;
  linkedBy: string;
  quote: string | null;
  webUrl: string | null;
  noteId: string | null;
  commentId: string | null;
}

interface IdRow extends RowDataPacket {
  id: number;
}

interface ExtractionRow extends RowDataPacket {
  id: number;
  status: string;
  problem: string | null;
  quote: string | null;
}

interface ReviewRow extends RowDataPacket {
  extraction_id: number;
  action: string;
  edited_json: string | null;
}

interface DemandRow extends RowDataPacket {
  id: number;
  title: string;
  statement: string | null;
  domain: string | null;
  status: string;
  merged_into_id: number | null;
}

interface EvidenceSqlRow extends RowDataPacket {
  id: number;
  demand_id: number;
  extraction_id: number;
  linked_by: string;
  quote: string | null;
  web_url: string | null;
  note_id: string | null;
  comment_id: string | null;
}

async function loadClusterCandidates(conn: Connection): Promise<ClusterCandidate[]> {
  const extractions = await loadExtractionSnapshots(conn);
  const reviews = await loadReviews(conn);
  const context = await loadExtractionContext(conn);
  const candidates: ClusterCandidate[] = [];
  for (const extraction of extractions) {
    const effective = effectiveExtraction(extraction, reviews.get(extraction.id) ?? []);
    if (!CLUSTER_STATUSES.has(effective.status)) continue;
    const problem = effective.problem?.trim() ?? "";
    if (!normalizeProblem(problem)) continue;
    const extra = context.get(extraction.id);
    candidates.push({
      id: extraction.id,
      problem,
      quote: effective.quote,
      targetUser: extra?.targetUser ?? null,
      scenario: extra?.scenario ?? null,
      desiredOutcome: extra?.desiredOutcome ?? null,
      currentSolution: extra?.currentSolution ?? null,
    });
  }
  return candidates;
}

async function loadExtractionContext(
  conn: Connection
): Promise<Map<number, { targetUser: string | null; scenario: string | null; desiredOutcome: string | null; currentSolution: string | null }>> {
  const [rows] = await conn.query<Array<RowDataPacket & { id: number; persona: string | null; scene: string | null; desired_outcome: string | null; current_solution: string | null }>>(
    `SELECT id, persona, scene, desired_outcome, current_solution FROM extractions`
  );
  const context = new Map<number, { targetUser: string | null; scenario: string | null; desiredOutcome: string | null; currentSolution: string | null }>();
  for (const row of rows) {
    context.set(row.id, {
      targetUser: row.persona,
      scenario: row.scene,
      desiredOutcome: row.desired_outcome,
      currentSolution: row.current_solution,
    });
  }
  return context;
}

async function loadEffectiveQuotes(conn: Connection): Promise<Map<number, string | null>> {
  const extractions = await loadExtractionSnapshots(conn);
  const reviews = await loadReviews(conn);
  const quotes = new Map<number, string | null>();
  for (const extraction of extractions) {
    quotes.set(extraction.id, effectiveExtraction(extraction, reviews.get(extraction.id) ?? []).quote);
  }
  return quotes;
}

async function loadExtractionSnapshots(conn: Connection): Promise<ExtractionSnapshot[]> {
  const [rows] = await conn.query<ExtractionRow[]>(`SELECT id, status, problem, quote FROM extractions ORDER BY id`);
  return rows.map((row) => ({ id: row.id, status: row.status, problem: row.problem, quote: row.quote }));
}

async function loadReviews(conn: Connection): Promise<Map<number, ReviewSnapshot[]>> {
  const [rows] = await conn.query<ReviewRow[]>(
    `SELECT extraction_id, action, edited_json FROM extraction_reviews ORDER BY id`
  );
  const byExtraction = new Map<number, ReviewSnapshot[]>();
  for (const row of rows) {
    if (row.action !== "confirm" && row.action !== "reject" && row.action !== "edit") continue;
    const list = byExtraction.get(row.extraction_id) ?? [];
    list.push({ action: row.action, editedJson: row.edited_json });
    byExtraction.set(row.extraction_id, list);
  }
  return byExtraction;
}

async function loadDemandNodes(conn: Connection): Promise<Map<number, DemandNode>> {
  const [rows] = await conn.query<DemandRow[]>(
    `SELECT id, title, statement, domain, status, merged_into_id FROM demands ORDER BY id`
  );
  const demands = new Map<number, DemandNode>();
  for (const row of rows) {
    demands.set(row.id, {
      id: row.id,
      title: row.title,
      statement: row.statement,
      domain: row.domain,
      status: row.status,
      mergedIntoId: row.merged_into_id,
    });
  }
  return demands;
}

async function loadEvidence(conn: Connection): Promise<EvidenceRow[]> {
  const [rows] = await conn.query<EvidenceSqlRow[]>(
    `SELECT de.id, de.demand_id, de.extraction_id, de.linked_by,
            e.quote, n.web_url, n.note_id, c.comment_id
     FROM demand_evidence de
     INNER JOIN extractions e ON e.id = de.extraction_id
     LEFT JOIN notes n ON n.id = e.note_pk
     LEFT JOIN comments c ON c.id = e.comment_pk
     ORDER BY de.id`
  );
  return rows.map((row) => ({
    id: row.id,
    demandId: row.demand_id,
    extractionId: row.extraction_id,
    linkedBy: row.linked_by,
    quote: row.quote,
    webUrl: row.web_url,
    noteId: row.note_id,
    commentId: row.comment_id,
  }));
}

function dedupeEvidence(rows: EvidenceRow[], quotes: Map<number, string | null>): DemandEvidenceView[] {
  const byExtraction = new Map<number, EvidenceRow>();
  for (const row of rows) {
    const existing = byExtraction.get(row.extractionId);
    if (!existing || (existing.linkedBy !== "human" && row.linkedBy === "human")) byExtraction.set(row.extractionId, row);
  }
  return [...byExtraction.values()]
    .sort((a, b) => a.extractionId - b.extractionId)
    .map((row) => ({
      extractionId: row.extractionId,
      quote: quotes.get(row.extractionId) ?? row.quote,
      webUrl: row.webUrl,
      noteId: row.noteId,
      commentId: row.commentId,
      linkedBy: row.linkedBy,
    }));
}

/** Follow merged_into_id. Only an open demand is a retained id. */
function retainedId(start: number, demands: Map<number, DemandNode>): number | null {
  const seen = new Set<number>();
  let current = start;
  while (!seen.has(current)) {
    seen.add(current);
    const node = demands.get(current);
    if (!node) return null;
    if (node.status === "merged" && node.mergedIntoId != null) {
      current = node.mergedIntoId;
      continue;
    }
    return node.status === "open" ? node.id : null;
  }
  return null;
}

async function lockDemand(conn: Connection, demandId: number): Promise<DemandNode> {
  const [rows] = await conn.query<DemandRow[]>(
    `SELECT id, title, statement, domain, status, merged_into_id FROM demands WHERE id = ? FOR UPDATE`,
    [demandId]
  );
  const row = rows[0];
  if (!row) throw new Error(`Demand ${demandId} was not found.`);
  return {
    id: row.id,
    title: row.title,
    statement: row.statement,
    domain: row.domain,
    status: row.status,
    mergedIntoId: row.merged_into_id,
  };
}

function requireOpen(demand: DemandNode): void {
  if (demand.status === "open") return;
  if (demand.status === "merged") {
    throw new Error(demand.mergedIntoId != null ? `Demand ${demand.id} is merged into ${demand.mergedIntoId}.` : `Demand ${demand.id} is merged.`);
  }
  if (demand.status === "dropped") throw new Error(`Demand ${demand.id} is dropped.`);
  throw new Error(`Demand ${demand.id} is not open.`);
}

async function insertClusterRun(
  conn: Connection,
  provider: ModelProvider,
  promptVersion: string,
  candidates: number,
  startedAt: string
): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO analysis_runs
       (kind, provider, model, prompt_version, status, item_count, input_note, error_message, started_at, finished_at)
     VALUES ('cluster_suggest', ?, ?, ?, 'running', 0, ?, NULL, ?, NULL)`,
    [provider.id, provider.model, promptVersion, `candidates=${candidates}`, startedAt]
  );
  return result.insertId;
}

async function finishClusterRun(
  conn: Connection,
  runId: number,
  status: "succeeded" | "partial" | "failed",
  itemCount: number,
  errorMessage: string | null,
  finishedAt: string
): Promise<void> {
  await conn.query(
    `UPDATE analysis_runs
     SET status = ?, item_count = ?, error_message = ?, finished_at = ?
     WHERE id = ?`,
    [status, itemCount, errorMessage, finishedAt, runId]
  );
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

function parseGroup(
  value: unknown,
  allowedIds: ReadonlySet<number>,
  fallback: "merge" | "separate"
): ClusterSuggestion | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const group = value as Record<string, unknown>;
  if (!Array.isArray(group.extraction_ids) || group.extraction_ids.length < 2) return null;
  const extractionIds: number[] = [];
  for (const item of group.extraction_ids) {
    const id = parseId(item);
    if (id == null || !allowedIds.has(id) || extractionIds.includes(id)) return null;
    extractionIds.push(id);
  }
  let statement: string | null;
  if (!Object.prototype.hasOwnProperty.call(group, "statement") || group.statement == null || group.statement === "") {
    statement = null;
  } else if (typeof group.statement !== "string") return null;
  else statement = group.statement.trim() || null;
  const suggestion: ClusterSuggestion = { extractionIds, statement };
  const recommendation = group.recommendation ?? group.recommend;
  if (recommendation === "merge" || recommendation === "separate") suggestion.recommendation = recommendation;
  else if (fallback === "separate") suggestion.recommendation = "separate";
  assignText(suggestion, "targetUser", group.target_user);
  assignText(suggestion, "scenario", group.scenario);
  assignText(suggestion, "desiredOutcome", group.desired_outcome);
  assignText(suggestion, "similarities", group.similarities);
  assignText(suggestion, "disagreements", group.disagreements);
  assignText(suggestion, "reason", group.reason);
  assignText(suggestion, "notMergeReason", group.not_merge_reason);
  if (group.confidence === "low" || group.confidence === "medium" || group.confidence === "high") suggestion.confidence = group.confidence;
  return suggestion;
}

function assignText(
  suggestion: ClusterSuggestion,
  key: "targetUser" | "scenario" | "desiredOutcome" | "similarities" | "disagreements" | "reason" | "notMergeReason",
  value: unknown
): void {
  if (typeof value !== "string") return;
  const trimmed = value.trim();
  if (trimmed) suggestion[key] = trimmed;
}

async function persistClusterSuggestions(
  conn: Connection,
  runId: number,
  suggestions: readonly ClusterSuggestion[],
  stamped: string
): Promise<number> {
  let stored = 0;
  for (const suggestion of suggestions) {
    const [created] = await conn.query<ResultSetHeader>(
      `INSERT INTO merge_suggestions (
         run_id, recommendation, status, statement, target_user, scenario, desired_outcome,
         similarities, disagreements, reason, not_merge_reason, confidence, accepted_demand_id, created_at, updated_at
       ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      [
        runId,
        suggestion.recommendation ?? "merge",
        suggestion.statement,
        suggestion.targetUser ?? null,
        suggestion.scenario ?? null,
        suggestion.desiredOutcome ?? null,
        suggestion.similarities ?? null,
        suggestion.disagreements ?? null,
        suggestion.reason ?? null,
        suggestion.notMergeReason ?? null,
        suggestion.confidence ?? null,
        stamped,
        stamped,
      ]
    );
    for (const extractionId of suggestion.extractionIds) {
      await conn.query(
        `INSERT INTO merge_suggestion_members (suggestion_id, extraction_id, created_at) VALUES (?, ?, ?)`,
        [created.insertId, extractionId, stamped]
      );
    }
    stored += 1;
  }
  return stored;
}

function parseId(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647) return value;
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const id = Number(value);
    if (Number.isSafeInteger(id) && id <= 2147483647) return id;
  }
  return null;
}

function readModelObject(raw: string): Parsed<Record<string, unknown>> {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw.trim());
  const text = fenced ? fenced[1]!.trim() : raw.trim();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "model output was not JSON" };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "model output was not a JSON object" };
  }
  return { ok: true, value: value as Record<string, unknown> };
}

function parseEditedObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function cleanText(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function isDuplicate(err: unknown): boolean {
  return typeof err === "object" && err !== null && "errno" in err && (err as { errno?: unknown }).errno === 1062;
}
