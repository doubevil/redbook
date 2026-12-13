import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { countDemandSignals } from "./stats.js";

/**
 * Research note for one demand.
 * Objective drafts exist only for authenticity and payment, and they stop at 2.
 * delivery and viability stay empty until a person writes them.
 * A validation row records what happened. It does not change a score.
 * Marking an opportunity promising is a separate status update, and it needs both of those scores.
 */

export const DIMENSIONS = [
  "authenticity",
  "intensity",
  "audience",
  "payment",
  "competition",
  "gap",
  "delivery",
  "viability",
] as const;

export type Dimension = (typeof DIMENSIONS)[number];

export const DIMENSION_LABELS: Record<Dimension, string> = {
  authenticity: "需求真实性",
  intensity: "需求强度",
  audience: "用户规模",
  payment: "付费信号",
  competition: "现有竞争",
  gap: "解决方案缺口",
  delivery: "交付可行性",
  viability: "商业可行性",
};

export const OPPORTUNITY_STATUSES = ["researching", "validating", "paused", "dropped", "promising", "not_viable"] as const;
export type OpportunityStatus = (typeof OPPORTUNITY_STATUSES)[number];

export const VALIDATION_KINDS = ["interview", "prototype", "feedback", "transaction", "note"] as const;
export type ValidationKind = (typeof VALIDATION_KINDS)[number];

export const VALIDATION_OUTCOMES = ["supports", "weakens", "mixed"] as const;
export type ValidationOutcome = (typeof VALIDATION_OUTCOMES)[number];

export interface ObjectiveDraft {
  score: number | null;
  rationale: string;
}

export interface StoredScore {
  id: number;
  origin: "objective" | "ai" | "human";
  score: number | null;
  rationale: string;
  isCurrent: boolean;
}

export interface ScoreView {
  dimension: Dimension;
  label: string;
  adopted: { score: number | null; origin: StoredScore["origin"] | null; rationale: string | null };
  objective: { score: number | null; rationale: string } | null;
  model: { score: number | null; rationale: string } | null;
  history: Array<{ origin: StoredScore["origin"]; score: number | null; rationale: string }>;
}

export interface ValidationView {
  id: number;
  kind: string;
  happenedAt: string;
  summary: string;
  outcome: string | null;
}

export interface OpportunityView {
  id: number;
  demandId: number;
  title: string;
  status: string;
  summary: string | null;
  dimensions: ScoreView[];
  validations: ValidationView[];
}

/** No commenter evidence stays unknown. One comment is a low score. Two or more stop at 2. */
export function objectiveAuthenticity(commenterProblems: number): ObjectiveDraft {
  assertCount(commenterProblems, "Commenter problem count");
  if (commenterProblems === 0) {
    return { score: null, rationale: "没有评论者证据，不足以判断需求真实性。" };
  }
  if (commenterProblems === 1) {
    return { score: 1, rationale: "有 1 条不同评论写出了具体问题。单条评论记 1 分。客观规则最高记 2 分。" };
  }
  return {
    score: 2,
    rationale: `有 ${commenterProblems} 条不同评论写出了具体问题。客观规则最高记 2 分，3 分只来自人工填写。`,
  };
}

/** Payment evidence is commenter seeking_paid or paid. A transaction log does not raise this draft. */
export function objectivePayment(paymentComments: number): ObjectiveDraft {
  assertCount(paymentComments, "Payment comment count");
  if (paymentComments === 0) {
    return { score: null, rationale: "没有评论者付费信号。求推荐和收藏数不计，交易记录也不会自动记分。" };
  }
  if (paymentComments === 1) {
    return { score: 1, rationale: "有 1 条评论者付费信号。客观规则最高记 2 分。" };
  }
  return {
    score: 2,
    rationale: `有 ${paymentComments} 条评论者付费信号。客观规则最高记 2 分，3 分只来自人工填写。`,
  };
}

/** Human current score, else the latest objective row, else the latest model row. */
export function adoptedScore(rows: readonly StoredScore[]): StoredScore | null {
  const human = latest(rows.filter((row) => row.origin === "human" && row.isCurrent));
  if (human) return human;
  const objective = latest(rows.filter((row) => row.origin === "objective"));
  if (objective) return objective;
  return latest(rows.filter((row) => row.origin === "ai"));
}

/**
 * Null is unknown and is left out of the average.
 * Fewer than four known scores is 材料不足, which is five or more empty dimensions.
 */
export function formatScoreSummary(scores: readonly (number | null)[]): string {
  const known = scores.filter((score): score is number => score != null);
  if (known.length < 4) return "汇总: 材料不足";
  const average = known.reduce((sum, score) => sum + score, 0) / known.length;
  return `汇总: ${formatAverage(average)}\n说明: 这是已填写维度的平均，不是市场预测`;
}

/** Promising needs a written delivery score and a written viability score. Zero counts as written. */
export function canMarkPromising(delivery: number | null, viability: number | null): boolean {
  return delivery != null && viability != null;
}

export function formatOpportunity(view: OpportunityView): string {
  const lines = [
    `opportunity: ${view.id}`,
    `demand: ${view.demandId}`,
    `title: ${oneLine(view.title)}`,
    `status: ${view.status}`,
    `summary: ${view.summary ? oneLine(view.summary) : ""}`,
    ...view.dimensions.map(formatDimension),
    formatScoreSummary(view.dimensions.map((dimension) => dimension.adopted.score)),
    "验证",
    view.validations.length === 0 ? "无" : view.validations.map(formatValidation).join("\n"),
  ];
  return lines.join("\n");
}

export async function createOpportunity(
  conn: Connection,
  input: { demandId: number; title: string; summary?: string | null; now?: () => string }
): Promise<number> {
  const title = requireText(input.title, "--title");
  const summary = cleanText(input.summary);
  const stamped = (input.now ?? defaultNow)();
  return withTransaction(conn, async () => {
    const demand = await lockDemand(conn, input.demandId);
    if (demand.status !== "open") throw new Error(`Demand ${demand.id} is not open.`);
    const signals = await countDemandSignals(conn, demand.id);
    if (signals.state !== "open") throw new Error(`Demand ${demand.id} is not open.`);
    const authenticity = checkedObjective(objectiveAuthenticity(signals.commentEvidence));
    const payment = checkedObjective(objectivePayment(signals.paymentComments));
    const [created] = await conn.query<ResultSetHeader>(
      `INSERT INTO opportunities (demand_id, title, status, summary, created_at, updated_at)
       VALUES (?, ?, 'researching', ?, ?, ?)`,
      [demand.id, title, summary, stamped, stamped]
    );
    const opportunityId = created.insertId;
    await insertCurrent(conn, opportunityId, "authenticity", authenticity.score, authenticity.rationale, "objective", stamped);
    await insertCurrent(conn, opportunityId, "payment", payment.score, payment.rationale, "objective", stamped);
    return opportunityId;
  });
}

export async function loadOpportunity(conn: Connection, opportunityId: number): Promise<OpportunityView> {
  const [found] = await conn.query<OpportunitySql[]>(
    `SELECT id, demand_id, title, status, summary FROM opportunities WHERE id = ?`,
    [opportunityId]
  );
  const row = found[0];
  if (!row) throw new Error(`Opportunity ${opportunityId} was not found.`);
  const scores = await loadScores(conn, opportunityId);
  const [validations] = await conn.query<ValidationSql[]>(
    `SELECT id, kind, happened_at, summary, outcome FROM validations WHERE opportunity_id = ? ORDER BY id`,
    [opportunityId]
  );
  return {
    id: asId(row.id),
    demandId: asId(row.demand_id),
    title: row.title,
    status: row.status,
    summary: row.summary,
    dimensions: DIMENSIONS.map((dimension) => toScoreView(dimension, scores.get(dimension) ?? [])),
    validations: validations.map((item) => ({
      id: asId(item.id),
      kind: item.kind,
      happenedAt: item.happened_at,
      summary: item.summary,
      outcome: item.outcome,
    })),
  };
}

export async function writeHumanScore(
  conn: Connection,
  input: { opportunityId: number; dimension: string; score: number; rationale: string; now?: () => string }
): Promise<void> {
  const dimension = parseDimension(input.dimension);
  const score = parseHumanScore(input.score);
  const rationale = requireText(input.rationale, "--rationale");
  const stamped = (input.now ?? defaultNow)();
  await withTransaction(conn, async () => {
    await lockOpportunity(conn, input.opportunityId);
    await insertCurrent(conn, input.opportunityId, dimension, score, rationale, "human", stamped);
  });
}

export async function setOpportunityStatus(
  conn: Connection,
  input: { opportunityId: number; status: string; now?: () => string }
): Promise<void> {
  const status = parseStatus(input.status);
  const stamped = (input.now ?? defaultNow)();
  await withTransaction(conn, async () => {
    await lockOpportunity(conn, input.opportunityId);
    if (status === "promising") {
      const view = await loadOpportunity(conn, input.opportunityId);
      const delivery = view.dimensions.find((dimension) => dimension.dimension === "delivery")?.adopted.score ?? null;
      const viability = view.dimensions.find((dimension) => dimension.dimension === "viability")?.adopted.score ?? null;
      if (!canMarkPromising(delivery, viability)) {
        throw new Error("Status promising needs a delivery score and a viability score.");
      }
    }
    await conn.query(`UPDATE opportunities SET status = ?, updated_at = ? WHERE id = ?`, [status, stamped, input.opportunityId]);
  });
}

export async function addValidation(
  conn: Connection,
  input: {
    opportunityId: number;
    kind: string;
    summary: string;
    happenedAt?: string | null;
    outcome?: string | null;
    now?: () => string;
  }
): Promise<number> {
  const kind = parseKind(input.kind);
  const summary = requireText(input.summary, "--summary");
  const outcome = input.outcome == null || input.outcome === "" ? null : parseOutcome(input.outcome);
  const stamped = (input.now ?? defaultNow)();
  const happenedAt = cleanText(input.happenedAt) ?? stamped;
  return withTransaction(conn, async () => {
    await lockOpportunity(conn, input.opportunityId);
    const [created] = await conn.query<ResultSetHeader>(
      `INSERT INTO validations (opportunity_id, kind, happened_at, summary, outcome, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [input.opportunityId, kind, happenedAt, summary, outcome, stamped]
    );
    return created.insertId;
  });
}

function toScoreView(dimension: Dimension, rows: readonly StoredScore[]): ScoreView {
  const adopted = adoptedScore(rows);
  const objective = latest(rows.filter((row) => row.origin === "objective"));
  const model = latest(rows.filter((row) => row.origin === "ai"));
  return {
    dimension,
    label: DIMENSION_LABELS[dimension],
    adopted: {
      score: adopted?.score ?? null,
      origin: adopted?.origin ?? null,
      rationale: adopted?.rationale ?? null,
    },
    objective: objective ? { score: objective.score, rationale: objective.rationale } : null,
    model: model ? { score: model.score, rationale: model.rationale } : null,
    history: rows
      .filter((row) => !row.isCurrent)
      .map((row) => ({ origin: row.origin, score: row.score, rationale: row.rationale })),
  };
}

function formatDimension(view: ScoreView): string {
  const fallback = view.dimension === "authenticity" || view.dimension === "payment" ? "没有记录。" : "没有客观规则，未人工填写。";
  return [
    `${view.dimension} ${view.label}`,
    `采用: ${scoreText(view.adopted.score)}`,
    `来源: ${view.adopted.origin ?? ""}`,
    `理由: ${view.adopted.rationale ?? fallback}`,
    view.objective ? `规则: ${scoreText(view.objective.score)} ${oneLine(view.objective.rationale)}` : "规则: 无",
    view.model ? `模型: ${scoreText(view.model.score)} ${oneLine(view.model.rationale)}` : "模型: 无",
    formatHistory(view.history),
  ].join("\n");
}

function formatHistory(rows: ScoreView["history"]): string {
  if (rows.length === 0) return "历史: 无";
  return `历史: ${rows.map((row) => `${row.origin} ${scoreText(row.score)} ${oneLine(row.rationale)}`).join("；")}`;
}

function formatValidation(row: ValidationView): string {
  return [
    `validation: ${row.id}`,
    `kind: ${row.kind}`,
    `happened_at: ${row.happenedAt}`,
    `summary: ${oneLine(row.summary)}`,
    `outcome: ${row.outcome ?? ""}`,
  ].join("\n");
}

function checkedObjective(draft: ObjectiveDraft): ObjectiveDraft {
  if (draft.score != null && (!Number.isInteger(draft.score) || draft.score < 0 || draft.score > 2)) {
    throw new Error("Objective scores stop at 2.");
  }
  return draft;
}

async function insertCurrent(
  conn: Connection,
  opportunityId: number,
  dimension: Dimension,
  score: number | null,
  rationale: string,
  origin: "objective" | "human",
  stamped: string
): Promise<void> {
  await conn.query(
    `UPDATE opportunity_scores SET is_current = 0 WHERE opportunity_id = ? AND dimension = ? AND is_current = 1`,
    [opportunityId, dimension]
  );
  try {
    await conn.query(
      `INSERT INTO opportunity_scores
         (opportunity_id, dimension, score, rationale, origin, is_current, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)`,
      [opportunityId, dimension, score, rationale, origin, stamped]
    );
  } catch (err) {
    if (isDuplicate(err)) throw new Error(`Opportunity ${opportunityId} already has a current ${dimension} score.`);
    throw err;
  }
}

async function loadScores(conn: Connection, opportunityId: number): Promise<Map<Dimension, StoredScore[]>> {
  const [rows] = await conn.query<ScoreSql[]>(
    `SELECT id, dimension, score, rationale, origin, is_current
     FROM opportunity_scores WHERE opportunity_id = ? ORDER BY id`,
    [opportunityId]
  );
  const grouped = new Map<Dimension, StoredScore[]>();
  for (const row of rows) {
    const dimension = parseDimension(row.dimension);
    const origin = parseOrigin(row.origin);
    const list = grouped.get(dimension) ?? [];
    list.push({
      id: asId(row.id),
      origin,
      score: row.score == null ? null : Number(row.score),
      rationale: row.rationale,
      isCurrent: Number(row.is_current) === 1,
    });
    grouped.set(dimension, list);
  }
  return grouped;
}

async function lockDemand(conn: Connection, demandId: number): Promise<{ id: number; status: string }> {
  const [rows] = await conn.query<DemandSql[]>(`SELECT id, status FROM demands WHERE id = ? FOR UPDATE`, [demandId]);
  const row = rows[0];
  if (!row) throw new Error(`Demand ${demandId} was not found.`);
  return { id: asId(row.id), status: row.status };
}

async function lockOpportunity(conn: Connection, opportunityId: number): Promise<void> {
  const [rows] = await conn.query<IdSql[]>(`SELECT id FROM opportunities WHERE id = ? FOR UPDATE`, [opportunityId]);
  if (!rows[0]) throw new Error(`Opportunity ${opportunityId} was not found.`);
}

function parseDimension(value: string): Dimension {
  if ((DIMENSIONS as readonly string[]).includes(value)) return value as Dimension;
  throw new Error("--dimension must be one of authenticity, intensity, audience, payment, competition, gap, delivery, viability.");
}

function parseStatus(value: string): OpportunityStatus {
  if ((OPPORTUNITY_STATUSES as readonly string[]).includes(value)) return value as OpportunityStatus;
  throw new Error("--status must be researching, validating, paused, dropped, promising, or not_viable.");
}

function parseKind(value: string): ValidationKind {
  if ((VALIDATION_KINDS as readonly string[]).includes(value)) return value as ValidationKind;
  throw new Error("--kind must be interview, prototype, feedback, transaction, or note.");
}

function parseOutcome(value: string): ValidationOutcome {
  if ((VALIDATION_OUTCOMES as readonly string[]).includes(value)) return value as ValidationOutcome;
  throw new Error("--outcome must be supports, weakens, or mixed.");
}

function parseOrigin(value: string): StoredScore["origin"] {
  if (value === "objective" || value === "ai" || value === "human") return value;
  throw new Error(`Unknown score origin ${value}.`);
}

function parseHumanScore(score: number): number {
  if (!Number.isInteger(score) || score < 0 || score > 3) throw new Error("--score must be an integer from 0 to 3.");
  return score;
}

function assertCount(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer.`);
}

function latest<T extends { id: number }>(rows: readonly T[]): T | null {
  let found: T | null = null;
  for (const row of rows) {
    if (!found || row.id > found.id) found = row;
  }
  return found;
}

function formatAverage(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return String(rounded);
}

function scoreText(score: number | null): string {
  return score == null ? "空" : String(score);
}

function requireText(value: string, flag: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${flag} must not be empty.`);
  return trimmed;
}

function cleanText(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

function asId(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

function defaultNow(): string {
  return new Date().toISOString();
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

function isDuplicate(err: unknown): boolean {
  return typeof err === "object" && err !== null && "errno" in err && (err as { errno?: unknown }).errno === 1062;
}

interface OpportunitySql extends RowDataPacket {
  id: number;
  demand_id: number;
  title: string;
  status: string;
  summary: string | null;
}

interface ScoreSql extends RowDataPacket {
  id: number;
  dimension: string;
  score: number | null;
  rationale: string;
  origin: string;
  is_current: number;
}

interface ValidationSql extends RowDataPacket {
  id: number;
  kind: string;
  happened_at: string;
  summary: string;
  outcome: string | null;
}

interface DemandSql extends RowDataPacket {
  id: number;
  status: string;
}

interface IdSql extends RowDataPacket {
  id: number;
}
