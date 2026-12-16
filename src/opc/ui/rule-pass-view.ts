import type { RulePassClue, RulePassItem, RulePassReport } from "../db/analysis-repo.js";

const PASS_LABELS: Record<string, string> = {
  pain: "痛点",
  help: "求助",
  solution_search: "找方案",
  payment: "已付费",
  "purchase_intent:inquiry": "询价",
  "purchase_intent:intent": "想买",
  purchase_intent: "想买或询价",
  seeking_paid: "想买或询价",
  seeking_free: "找免费资源",
  failure: "效果不佳",
  emotion: "夸奖或寒暄",
  solution_share: "在分享做法",
  positive_feedback: "觉得有用",
  empty: "没有正文",
  not_a_demand: "不是需求",
  unconfirmed: "还不能归类",
  rejected: "没采用",
};

const PASS_LABEL_ORDER = Object.keys(PASS_LABELS);

const ADOPTED_LABELS = new Set([
  "pain",
  "help",
  "solution_search",
  "payment",
  "purchase_intent",
  "purchase_intent:inquiry",
  "purchase_intent:intent",
  "seeking_paid",
  "seeking_free",
  "failure",
]);

const DISCARD_WHY: Record<string, string> = {
  emotion: "整段是夸奖或寒暄，没有需求。",
  solution_share: "这是在分享做法，不是在提需求。",
  positive_feedback: "觉得已经有用，不记成新的需求。",
  empty: "没有正文。",
  not_a_demand: "没有需求信号。",
  unconfirmed: "没有对上痛点、求助、找方案、付费、询价、想买、找免费或效果不佳，所以不记成线索。",
  "unconfirmed:question": "这是在提问，但没有对上具体的需求说法，所以不记成线索。",
  rejected: "引用对不上原文，没有写入。",
};

const DISCARD_ORDER = Object.keys(DISCARD_WHY);

export interface RulePassRow {
  role: string;
  quote: string;
  why: string;
  href?: string;
  sourceLabel?: string;
  pair: number | null;
}

export interface RulePassDiscardGroup {
  why: string;
  items: RulePassRow[];
}

/** Structured rule-pass result. Quotes stay plain text; the page renders them as text. */
export interface RulePassView {
  version: string;
  notes: number;
  comments: number;
  inserted: number;
  skipped: number;
  hidden: number;
  summary: string;
  emptyLibrary: boolean;
  alreadyJudged: boolean;
  adoptedHeading: string;
  adoptedEmpty: string;
  adoptedNote: string;
  adopted: RulePassRow[];
  discardedHeading: string;
  discardedEmpty: string;
  discarded: RulePassDiscardGroup[];
}

export function buildRulePassView(report: RulePassReport): RulePassView {
  const adopted: Array<{ item: RulePassItem; clue: RulePassClue }> = [];
  const discarded = new Map<string, RulePassItem[]>();
  for (const item of report.items) {
    const clues = adoptedClues(item);
    if (clues.length > 0) {
      for (const clue of clues) adopted.push({ item, clue });
      continue;
    }
    const key = discardKey(item);
    const group = discarded.get(key);
    if (group) group.push(item);
    else discarded.set(key, [item]);
  }
  adopted.sort((left, right) => labelRank(left.clue.label) - labelRank(right.clue.label));
  const repeats = new Map<RulePassItem, number>();
  for (const row of adopted) repeats.set(row.item, (repeats.get(row.item) ?? 0) + 1);
  const pairOf = new Map<RulePassItem, number>();
  for (const row of adopted) {
    if ((repeats.get(row.item) ?? 0) < 2 || pairOf.has(row.item)) continue;
    pairOf.set(row.item, pairOf.size);
  }
  const sources = new Set(adopted.map((row) => row.item)).size;
  const discardedCount = [...discarded.values()].reduce((sum, group) => sum + group.length, 0);
  return {
    version: report.version,
    notes: report.notes,
    comments: report.comments,
    inserted: report.inserted,
    skipped: report.skipped,
    hidden: report.hidden,
    summary: `读入笔记 ${report.notes} 篇、评论 ${report.comments} 条，用规则 ${report.version}。`,
    emptyLibrary: report.notes === 0 && report.comments === 0,
    alreadyJudged: report.inserted === 0 && report.skipped > 0,
    adoptedHeading: `被采用 ${adopted.length} 条`,
    adoptedEmpty: "没有留下线索。",
    adoptedNote: sources > 0 && sources !== adopted.length ? `来自 ${sources} 段原文。同一段里的多条线索分开列出。` : "",
    adopted: adopted.map((row) => ({
      role: row.item.role === "author_voice" ? "作者正文" : "评论",
      quote: row.clue.quote,
      why: adoptedWhy(row.clue),
      href: internalHref(row.item.href),
      sourceLabel: row.item.sourceLabel,
      pair: pairOf.get(row.item) ?? null,
    })),
    discardedHeading: `被抛弃 ${discardedCount} 段`,
    discardedEmpty: "没有抛开的原文。",
    discarded: DISCARD_ORDER.filter((key) => discarded.has(key)).map((key) => ({
      why: (DISCARD_WHY[key] ?? "没有记成线索。").replace(/。$/, ""),
      items: (discarded.get(key) ?? []).map((item) => ({
        role: item.role === "author_voice" ? "作者正文" : "评论",
        quote: itemClues(item).find((clue) => clue.quote)?.quote ?? item.quote,
        why: "",
        href: internalHref(item.href),
        sourceLabel: item.sourceLabel,
        pair: null,
      })),
    })),
  };
}

function adoptedWhy(clue: RulePassClue): string {
  const name = PASS_LABELS[clue.label] ?? clue.label;
  const because = clue.phrase ? `因为出现「${clue.phrase}」，记为${name}` : `这句话对上了${name}`;
  return clue.question ? `${because}。提问只是附带标记。` : `${because}。`;
}

function adoptedClues(item: RulePassItem): RulePassClue[] {
  return itemClues(item).filter((clue) => ADOPTED_LABELS.has(clue.label));
}

function discardKey(item: RulePassItem): string {
  const labels = itemClues(item).map((clue) => clue.label);
  if (labels.includes("unconfirmed") && item.question && !labels.some((label) => ADOPTED_LABELS.has(label))) {
    return "unconfirmed:question";
  }
  for (const key of DISCARD_ORDER) {
    if (labels.includes(key)) return key;
  }
  return "unconfirmed";
}

function itemClues(item: RulePassItem): RulePassClue[] {
  if (item.clues.length > 0) return item.clues;
  const quotes = shownQuotes(item);
  const labels = item.labels.length > 0 ? item.labels : ["unconfirmed"];
  return labels.map((label, index) => ({
    label,
    quote: quotes[index] ?? quotes[0] ?? item.quote,
    phrase: "",
    question: item.question,
  }));
}

function shownQuotes(item: RulePassItem): string[] {
  const kept: string[] = [];
  for (const quote of [item.quote, ...item.quotes]) {
    if (!quote || kept.includes(quote)) continue;
    kept.push(quote);
    if (kept.length === 3) break;
  }
  return kept;
}

function labelRank(label: string): number {
  const rank = PASS_LABEL_ORDER.indexOf(label);
  return rank === -1 ? PASS_LABEL_ORDER.length : rank;
}

function internalHref(href: string | undefined): string | undefined {
  return href?.startsWith("/") ? href : undefined;
}
