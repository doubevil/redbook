import {
  FAILURE_PHRASES,
  HELP_PHRASES,
  NOT_A_DEMAND_PHRASES,
  OFFER_VERBS,
  PAIN_PHRASES,
  PAYMENT_PHRASES,
  POSITIVE_FEEDBACK_PHRASES,
  PURCHASE_INQUIRY_PHRASES,
  PURCHASE_INTENT_PHRASES,
  SEEKING_FREE_PHRASES,
  SOLUTION_SEARCH_PHRASES,
  SOLUTION_SHARE_PHRASES,
} from "./lexicon.js";

export const SIGNAL_KINDS = [
  "pain",
  "help",
  "solution_search",
  "payment",
  "purchase_intent",
  "seeking_free",
  "failure",
] as const;

export type SignalKind = (typeof SIGNAL_KINDS)[number];
export type PurchaseDetail = "inquiry" | "intent";
export type RuleStatus = "not_a_demand" | "unconfirmed";
export type SeekingSolution = "yes" | null;
export type PaymentSignal = "seeking_free" | "seeking_paid" | "paid" | null;
export type TextPart = "title" | "body" | "comment";
export type NonDemandLabel = "emotion" | "solution_share" | "positive_feedback" | "empty";
export type ClauseLabel = "emotion" | "solution_share" | "positive_feedback" | "unclear";

/** One demand clue. quote is the clause; the phrase is the trigger inside that clause. */
export interface RuleSignal {
  kind: SignalKind;
  detail: PurchaseDetail | null;
  quote: string;
  part: TextPart;
  start: number;
  end: number;
  phrase: string;
  phraseStart: number;
  phraseEnd: number;
  contextBefore: string | null;
  contextAfter: string | null;
  question: boolean;
}

export interface CoveredClause {
  part: TextPart;
  start: number;
  end: number;
  text: string;
  label: ClauseLabel;
}

export interface AlsoSignal {
  kind: SignalKind;
  quote: string;
}

/**
 * One stored rule row. A source with several clues returns several hits.
 * Rules never set status to confirmed.
 */
export interface RuleHit {
  speakerRole: "author_voice" | "commenter";
  status: RuleStatus;
  seekingSolution: SeekingSolution;
  paymentSignal: PaymentSignal;
  quote: string;
  intents: string[];
  question: boolean;
  nonDemand: NonDemandLabel | null;
  signals: RuleSignal[];
  also: AlsoSignal[];
  covered: CoveredClause[];
}

const KIND_ORDER = new Map<SignalKind, number>(SIGNAL_KINDS.map((kind, index) => [kind, index]));
const QUESTION_MARK = /[？?]|吗[。！!？?\s]*$/;
const ATTACHED = new Set(["。", "！", "!", "？", "?", "；", ";"]);
const SPLIT = new Set([...ATTACHED, "，", ",", "\n", "\r"]);

/**
 * Every demand clue in a comment. Praise in another clause becomes context,
 * not a second demand and not part of the quote.
 */
export function classifyComment(content: string): RuleHit[] {
  return classifyParts([{ part: "comment", text: content }], "commenter");
}

/** Title and body are the author's voice. A price in the body is not rewritten as a commenter. */
export function classifyNote(title: string | null, body: string | null): RuleHit[] {
  return classifyParts(
    [
      { part: "title", text: title ?? "" },
      { part: "body", text: body ?? "" },
    ],
    "author_voice"
  );
}

/** Quote must be a contiguous substring of the title, body, or comment. */
export function quoteMatches(quote: string, parts: Array<string | null | undefined>): boolean {
  const texts = parts.map((part) => part ?? "");
  if (quote.length === 0) return texts.every((text) => text.trim().length === 0);
  return texts.some((text) => text.includes(quote));
}

interface PartText {
  part: TextPart;
  text: string;
}

interface Clause {
  part: TextPart;
  text: string;
  start: number;
  end: number;
}

interface PhraseHit {
  kind: SignalKind;
  detail: PurchaseDetail | null;
  phrase: string;
  index: number;
}

function classifyParts(parts: PartText[], speakerRole: RuleHit["speakerRole"]): RuleHit[] {
  const clauses = parts.flatMap((part) => splitClauses(part.text, part.part));
  if (clauses.length === 0) {
    return [summaryHit(speakerRole, "not_a_demand", "empty", "", false, [])];
  }

  const labeled = clauses.map((clause) => ({
    clause,
    signals: detectSignals(clause.text),
    label: "unclear" as ClauseLabel,
  }));
  for (const item of labeled) {
    if (item.signals.length === 0) item.label = clauseLabel(item.clause.text);
  }

  const signalClauses = labeled.filter((item) => item.signals.length > 0);
  if (signalClauses.length > 0) {
    const rows: Array<{ hit: PhraseHit; clause: Clause; before: string | null; after: string | null }> = [];
    for (const item of labeled) {
      if (item.signals.length === 0) continue;
      const index = labeled.indexOf(item);
      const before = index > 0 ? labeled[index - 1]!.clause.text : null;
      const after = index + 1 < labeled.length ? labeled[index + 1]!.clause.text : null;
      const ordered = [...item.signals].sort(
        (a, b) => (KIND_ORDER.get(a.kind) ?? 0) - (KIND_ORDER.get(b.kind) ?? 0)
      );
      for (const hit of ordered) rows.push({ hit, clause: item.clause, before, after });
    }
    return rows.map((row, index) =>
      signalHit(speakerRole, row, rows.filter((_, other) => other !== index).map((other) => ({
        kind: other.hit.kind,
        quote: other.clause.text,
      })))
    );
  }

  const labels = labeled.map((item) => item.label);
  const unclear = labels.some((label) => label === "unclear");
  const question = labeled.some((item) => isQuestion(item.clause.text));
  const covered = labeled.map((item) => ({
    part: item.clause.part,
    start: item.clause.start,
    end: item.clause.end,
    text: item.clause.text,
    label: item.label,
  }));
  return [
    summaryHit(
      speakerRole,
      unclear ? "unconfirmed" : "not_a_demand",
      unclear ? null : sameLabel(labels),
      summaryQuote(parts, clauses),
      question,
      covered
    ),
  ];
}

function signalHit(
  speakerRole: RuleHit["speakerRole"],
  row: { hit: PhraseHit; clause: Clause; before: string | null; after: string | null },
  also: AlsoSignal[]
): RuleHit {
  const question = isQuestion(row.clause.text);
  const signal: RuleSignal = {
    kind: row.hit.kind,
    detail: row.hit.detail,
    quote: row.clause.text,
    part: row.clause.part,
    start: row.clause.start,
    end: row.clause.end,
    phrase: row.hit.phrase,
    phraseStart: row.clause.start + row.hit.index,
    phraseEnd: row.clause.start + row.hit.index + row.hit.phrase.length,
    contextBefore: row.before,
    contextAfter: row.after,
    question,
  };
  return {
    speakerRole,
    status: "unconfirmed",
    seekingSolution: signal.kind === "help" || signal.kind === "solution_search" ? "yes" : null,
    paymentSignal: paymentFor(signal.kind),
    quote: signal.quote,
    intents: intentNames(signal.kind, signal.detail, question),
    question,
    nonDemand: null,
    signals: [signal],
    also,
    covered: [],
  };
}

function summaryHit(
  speakerRole: RuleHit["speakerRole"],
  status: RuleStatus,
  nonDemand: NonDemandLabel | null,
  quote: string,
  question: boolean,
  covered: CoveredClause[]
): RuleHit {
  return {
    speakerRole,
    status,
    seekingSolution: null,
    paymentSignal: null,
    quote,
    intents: question ? [status === "not_a_demand" ? "not_a_demand" : "unconfirmed", "question"] : [status === "not_a_demand" ? "not_a_demand" : "unconfirmed"],
    question,
    nonDemand,
    signals: [],
    also: [],
    covered,
  };
}

function paymentFor(kind: SignalKind): PaymentSignal {
  if (kind === "payment") return "paid";
  if (kind === "purchase_intent") return "seeking_paid";
  if (kind === "seeking_free") return "seeking_free";
  return null;
}

function intentNames(kind: SignalKind, detail: PurchaseDetail | null, question: boolean): string[] {
  const names: string[] = [kind];
  if (detail) names.push(detail);
  if (question) names.push("question");
  return names;
}

function sameLabel(labels: ClauseLabel[]): NonDemandLabel | null {
  const first = labels[0];
  if (!first || first === "unclear") return null;
  if (labels.every((label) => label === first)) return first;
  return null;
}

function summaryQuote(parts: PartText[], clauses: Clause[]): string {
  const usable = parts.filter((part) => part.text.trim().length > 0);
  if (usable.length === 1) return usable[0]!.text.trim();
  const longest = [...usable].sort((a, b) => b.text.trim().length - a.text.trim().length)[0];
  return longest ? longest.text.trim() : (clauses[0]?.text ?? "");
}

function detectSignals(text: string): PhraseHit[] {
  const found: PhraseHit[] = [];
  const relieved = !isQuestion(text) && findBest(text, POSITIVE_FEEDBACK_PHRASES, { guard: true }) !== null;
  const pain = relieved ? null : findBest(text, PAIN_PHRASES, { guard: true, suppressOffer: true });
  if (pain) found.push({ kind: "pain", detail: null, ...pain });

  const help = findBest(text, HELP_PHRASES, { guard: true });
  if (help) found.push({ kind: "help", detail: null, ...help });

  const solution = findBest(text, SOLUTION_SEARCH_PHRASES, { guard: true });
  if (solution) found.push({ kind: "solution_search", detail: null, ...solution });

  const failure = findFailure(text);
  if (failure) found.push({ kind: "failure", detail: null, ...failure });

  const free = findBest(text, SEEKING_FREE_PHRASES, { guard: true });
  if (free) found.push({ kind: "seeking_free", detail: null, ...free });

  const inquiry = findBest(text, PURCHASE_INQUIRY_PHRASES, { guard: true });
  if (inquiry) found.push({ kind: "purchase_intent", detail: "inquiry", ...inquiry });
  const intent = findBest(text, PURCHASE_INTENT_PHRASES, { guard: true });
  if (intent) found.push({ kind: "purchase_intent", detail: "intent", ...intent });

  const paid = findPayment(text);
  if (paid) found.push({ kind: "payment", detail: null, ...paid });
  return found;
}

function findPayment(text: string): PhraseAt | null {
  const listed = findBest(text, PAYMENT_PHRASES, { guard: true, rejectNext: "吗么" });
  const bought = findBought(text);
  if (listed && (bought === null || listed.index <= bought.index)) return listed;
  return bought ?? listed;
}

/** "买了" after 哪里/想/不 is not an actual payment. */
function findBought(text: string): PhraseAt | null {
  const phrase = "买了";
  let from = 0;
  while (from <= text.length - phrase.length) {
    const index = text.indexOf(phrase, from);
    if (index < 0) return null;
    from = index + phrase.length;
    const prev = text[index - 1] ?? "";
    const window = text.slice(Math.max(0, index - 3), index);
    const next = text[index + phrase.length] ?? "";
    if ("想要别没不".includes(prev)) continue;
    if (/哪里|哪儿|怎么|不是|没有|并未|不想|不要/.test(window)) continue;
    if (next === "吗" || next === "么") continue;
    return { phrase, index };
  }
  return null;
}

function findFailure(text: string): PhraseAt | null {
  const plain = FAILURE_PHRASES.filter((phrase) => phrase.startsWith("不") || phrase.startsWith("没"));
  const guarded = FAILURE_PHRASES.filter((phrase) => !phrase.startsWith("不") && !phrase.startsWith("没"));
  return earlier(findBest(text, plain, {}), findBest(text, guarded, { guard: true }));
}

interface PhraseAt {
  phrase: string;
  index: number;
}

function earlier(left: PhraseAt | null, right: PhraseAt | null): PhraseAt | null {
  if (!left) return right;
  if (!right) return left;
  if (left.index < right.index) return left;
  if (right.index < left.index) return right;
  return left.phrase.length >= right.phrase.length ? left : right;
}

function findBest(
  text: string,
  phrases: readonly string[],
  options: { guard?: boolean; rejectNext?: string; suppressOffer?: boolean }
): PhraseAt | null {
  let best: PhraseAt | null = null;
  for (const phrase of phrases) {
    let from = 0;
    while (from <= text.length - phrase.length) {
      const index = text.indexOf(phrase, from);
      if (index < 0) break;
      from = index + phrase.length;
      if (options.guard && negated(text, index)) continue;
      if (options.suppressOffer && offerBefore(text, index)) continue;
      const next = text[index + phrase.length] ?? "";
      if (options.rejectNext && options.rejectNext.includes(next)) continue;
      if (!best || index < best.index || (index === best.index && phrase.length > best.phrase.length)) {
        best = { phrase, index };
      }
      break;
    }
  }
  return best;
}

function negated(text: string, index: number): boolean {
  const prev = text.slice(Math.max(0, index - 3), index);
  // "有没有平替" ends with 没有 only because 有没有 is one word.
  if (prev === "有没有") return false;
  if (/(?:没有|不再|不会|不是|不太|不怎么)$/.test(prev)) return true;
  return index > 0 && "不没别".includes(text[index - 1]!);
}

function offerBefore(text: string, index: number): boolean {
  const prev = text.slice(Math.max(0, index - 4), index);
  return OFFER_VERBS.some((verb) => prev.endsWith(verb));
}

function clauseLabel(text: string): ClauseLabel {
  if (isQuestion(text)) return residual(text).length === 0 ? "emotion" : "unclear";
  if (includesAny(text, SOLUTION_SHARE_PHRASES)) return "solution_share";
  if (findBest(text, POSITIVE_FEEDBACK_PHRASES, { guard: true })) return "positive_feedback";
  if (residual(text).length === 0) return "emotion";
  return "unclear";
}

function isQuestion(text: string): boolean {
  return QUESTION_MARK.test(text);
}

function includesAny(text: string, phrases: readonly string[]): boolean {
  return phrases.some((phrase) => phrase.length > 0 && text.includes(phrase));
}

/** Praise, emoji, and punctuation. Particles such as 啊 do not keep a praise clause alive. */
function residual(sentence: string): string {
  let text = sentence;
  const phrases = [...NOT_A_DEMAND_PHRASES].sort((a, b) => b.length - a.length);
  for (const phrase of phrases) text = text.split(phrase).join("");
  return text.replace(/[\s\p{Extended_Pictographic}\u200d\uFE0F\p{P}\p{S}啊呀呢吧嘛喔哇啦呗]/gu, "");
}

function splitClauses(text: string, part: TextPart): Clause[] {
  const clauses: Clause[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (!SPLIT.has(ch)) continue;
    const end = ATTACHED.has(ch) ? i + 1 : i;
    pushClause(text, start, end, part, clauses);
    start = i + 1;
  }
  pushClause(text, start, text.length, part, clauses);
  return clauses;
}

function pushClause(text: string, from: number, to: number, part: TextPart, out: Clause[]): void {
  if (to <= from) return;
  const raw = text.slice(from, to);
  const lead = raw.length - raw.trimStart().length;
  const trail = raw.length - raw.trimEnd().length;
  if (raw.trim().length === 0) return;
  out.push({ part, text: raw.trim(), start: from + lead, end: to - trail });
}
