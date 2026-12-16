import type { Connection } from "mysql2/promise";
import {
  loadCandidateCards,
  loadMergeSuggestionCards,
  loadOpenDemandCards,
} from "../analysis/candidates.js";
import { listDemandBoard, showDemand } from "../analysis/cluster.js";
import { loadAiResearchView } from "../analysis/extract.js";
import { DIMENSIONS, DIMENSION_LABELS, formatScoreSummary, loadOpportunity } from "../analysis/opportunity.js";
import { readAiConfig } from "../analysis/provider.js";
import { loadStats } from "../analysis/stats.js";
import type { RulePassReport } from "../db/analysis-repo.js";
import { buildRulePassView } from "./rule-pass-view.js";
import {
  leadingLine,
  loadDemandTitle,
  loadNoteLabels,
  loadOpportunitySummaries,
  loadSearchBatch,
  loadSearchBatches,
  loadSearchTargets,
  matchSearchHref,
  type SearchBatchDetail,
  type SearchTargetIndex,
} from "./read.js";
import { publicWebUrl, scrubUrls, type ResearchAiReady } from "./pages.js";

export interface ResearchModel {
  notice: string | null;
  ai: ResearchAiReady | { ok: false; message: string };
  aiView: Awaited<ReturnType<typeof loadAiResearchView>> | null;
  pass: RulePassReport | null;
  board: Awaited<ReturnType<typeof listDemandBoard>>;
  candidates: Awaited<ReturnType<typeof loadCandidateCards>>;
  suggestions: Awaited<ReturnType<typeof loadMergeSuggestionCards>>;
  openDemands: Awaited<ReturnType<typeof loadOpenDemandCards>>;
  demands: Awaited<ReturnType<typeof loadStats>>["demands"];
  opportunities: Awaited<ReturnType<typeof loadOpportunitySummaries>>;
}

export async function loadResearchModel(
  conn: Connection,
  notice: string | null,
  pass: RulePassReport | null
): Promise<ResearchModel> {
  const report = await loadStats(conn);
  const ai = aiReady();
  const targets = await loadSearchTargets(conn);
  const headings = noteHeadings(targets);
  const board = await listDemandBoard(conn);
  const candidates = await loadCandidateCards(conn);
  const suggestions = await loadMergeSuggestionCards(conn);
  const openDemands = await loadOpenDemandCards(conn);
  const aiView = ai.ok ? await loadAiResearchView(conn, ai.model, ai.promptVersion) : null;
  if (pass) attachRuleLinks(pass, targets, headings);
  return {
    notice,
    ai,
    board: {
      groups: board.groups.map((group) => ({
        ...group,
        sourceHrefs: uniqueSources(group.extractionIds.map((id) => targets.byExtraction.get(id)), headings),
      })),
      singles: board.singles.map((item) => ({ ...item, ...labeledSource(targets.byExtraction.get(item.id), headings) })),
    },
    candidates: candidates.map((item) => ({ ...item, ...labeledSource(lookupNote(targets, item.notePk), headings) })),
    suggestions,
    openDemands,
    demands: report.demands,
    opportunities: await loadOpportunitySummaries(conn),
    aiView: aiView ? attachAiLinks(aiView, targets, headings) : null,
    pass,
  };
}

export async function researchDocument(conn: Connection, notice: string | null, pass: RulePassReport | null) {
  const model = await loadResearchModel(conn, notice, pass);
  return {
    notice: model.notice,
    ai: model.ai,
    aiView: model.aiView,
    pass: model.pass ? buildRulePassView(model.pass) : null,
    board: model.board,
    candidates: model.candidates,
    suggestions: model.suggestions,
    openDemands: model.openDemands,
    demands: model.demands,
    opportunities: model.opportunities.map((item) => ({
      ...item,
      summaryText: formatScoreSummary(item.scores),
    })),
  };
}

export async function overviewDocument(conn: Connection) {
  const report = await loadStats(conn);
  const labels = await loadNoteLabels(conn);
  const titles = new Map(labels.map((note) => [note.noteId, leadingLine(note.title) || leadingLine(note.body)]));
  return {
    summary: report.summary,
    keywords: report.keywords,
    notes: report.notes.map((note) => ({ ...note, title: titles.get(note.noteId) ?? "" })),
    demands: report.demands,
    unmerged: report.unmerged.map((group) => ({ problem: group.problem, extractionIds: group.extractionIds })),
  };
}

export async function noteDocument(conn: Connection, noteId: string) {
  const report = await loadStats(conn);
  const labels = await loadNoteLabels(conn);
  const note = labels.find((item) => item.noteId === noteId);
  const stat = report.notes.find((item) => item.noteId === noteId);
  if (!note || !stat) return null;
  return {
    noteId: note.noteId,
    title: leadingLine(note.title) || leadingLine(note.body) || note.noteId,
    body: note.body,
    webUrl: publicWebUrl(note.webUrl),
    stat,
  };
}

export async function demandDocument(conn: Connection, id: number) {
  const detail = await showDemand(conn, id);
  const notes = await loadNoteLabels(conn);
  const titles = new Map(notes.map((note) => [note.noteId, leadingLine(note.title) || leadingLine(note.body)]));
  return {
    ...detail,
    evidence: detail.evidence.map((item) => ({
      ...item,
      webUrl: publicWebUrl(item.webUrl),
      noteTitle: item.noteId ? titles.get(item.noteId) || item.noteId : null,
    })),
  };
}

export async function opportunityListDocument(conn: Connection) {
  const items = await loadOpportunitySummaries(conn);
  return {
    dimensions: DIMENSIONS.map((dimension) => ({ key: dimension, label: DIMENSION_LABELS[dimension] })),
    items: items.map((item) => ({ ...item, summaryText: formatScoreSummary(item.scores) })),
  };
}

export async function opportunityDocument(conn: Connection, id: number) {
  const view = await loadOpportunity(conn, id);
  return {
    view,
    demandTitle: await loadDemandTitle(conn, view.demandId),
    summaryText: formatScoreSummary(view.dimensions.map((dimension) => dimension.adopted.score)),
  };
}

export async function searchListDocument(conn: Connection) {
  const items = await loadSearchBatches(conn);
  return {
    items: items.map((item) => ({ ...item, stopReason: scrubText(item.stopReason) })),
  };
}

export async function searchDocument(conn: Connection, id: number) {
  const detail = await loadSearchBatch(conn, id);
  if (!detail) return null;
  return presentSearch(detail);
}

export function presentSearch(batch: SearchBatchDetail) {
  return {
    ...batch,
    stopReason: scrubText(batch.stopReason),
    events: batch.events.map((event) => ({
      ...event,
      requestKey: scrubText(event.requestKey),
      errorMessage: scrubText(event.errorMessage),
    })),
    notes: batch.notes.map((note) => ({
      noteId: note.noteId,
      title: note.title,
      body: note.body,
      author: note.author,
      webUrl: publicWebUrl(note.webUrl),
      liked: note.liked,
      collected: note.collected,
      commentCount: note.commentCount,
      shares: note.shares,
    })),
  };
}

function scrubText(value: string | null): string | null {
  if (!value) return null;
  return scrubUrls(value);
}

function aiReady(): ResearchModel["ai"] {
  try {
    const config = readAiConfig();
    return { ok: true, baseUrl: config.baseUrl, local: config.local, model: config.model, promptVersion: config.promptVersion };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "模型尚未配置。" };
  }
}

function noteHeadings(targets: SearchTargetIndex): Map<string, string> {
  const headings = new Map<string, string>();
  for (const note of targets.notes) {
    if (!headings.has(note.href)) headings.set(note.href, leadingLine(note.text));
  }
  return headings;
}

function labeledSource(href: string | undefined, headings: Map<string, string>): { href?: string; sourceLabel?: string } {
  if (!href) return {};
  const sourceLabel = headings.get(href);
  return sourceLabel ? { href, sourceLabel } : { href };
}

function attachRuleLinks(pass: RulePassReport, targets: SearchTargetIndex, headings: Map<string, string>): void {
  for (const item of pass.items) {
    const quote = item.quote || item.clues.find((clue) => clue.quote)?.quote || "";
    Object.assign(item, labeledSource(matchSearchHref(item.sourceKind, quote, targets) ?? undefined, headings));
  }
}

function attachAiLinks(
  view: Awaited<ReturnType<typeof loadAiResearchView>>,
  targets: SearchTargetIndex,
  headings: Map<string, string>
): Awaited<ReturnType<typeof loadAiResearchView>> {
  return {
    ...view,
    pending: view.pending.map((item) => ({
      ...item,
      ...labeledSource(lookupNote(targets, item.notePk), headings),
    })),
    results: view.results.map((item) => ({
      ...item,
      ...labeledSource(lookupNote(targets, item.notePk) ?? targets.byExtraction.get(Number(item.id)), headings),
    })),
  };
}

function lookupNote(targets: SearchTargetIndex, notePk: number | null | undefined): string | undefined {
  if (notePk == null) return undefined;
  const id = Number(notePk);
  return Number.isFinite(id) ? targets.byNotePk.get(id) : undefined;
}

function uniqueSources(
  values: Array<string | undefined>,
  headings: Map<string, string>
): Array<{ href: string; label?: string }> {
  const kept: Array<{ href: string; label?: string }> = [];
  for (const value of values) {
    if (!value || kept.some((item) => item.href === value)) continue;
    const label = headings.get(value);
    kept.push(label ? { href: value, label } : { href: value });
  }
  return kept;
}
