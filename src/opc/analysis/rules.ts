import {
  HELP_PHRASES,
  NOT_A_DEMAND_PHRASES,
  PAID_PHRASES,
  SEEKING_FREE_PHRASES,
  SEEKING_PAID_PHRASES,
} from "./lexicon.js";

export type RuleStatus = "not_a_demand" | "unconfirmed";
export type SeekingSolution = "yes" | null;
export type PaymentSignal = "seeking_free" | "seeking_paid" | "paid" | null;

export interface RuleHit {
  speakerRole: "author_voice" | "commenter";
  status: RuleStatus;
  seekingSolution: SeekingSolution;
  paymentSignal: PaymentSignal;
  /** Contiguous slice of the source sentence. */
  quote: string;
  intents: string[];
}

const QUESTION_MARK = /[？?]/;

/**
 * One label for a comment. Rules never set confirmed, and they leave persona,
 * severity, and solution-gap empty — those fields are not on RuleHit.
 */
export function classifyComment(content: string): RuleHit {
  return classifyParts([content], "commenter");
}

/** Note title and body are the author's voice, even when they mention price. */
export function classifyNote(title: string | null, body: string | null): RuleHit {
  return classifyParts([title, body], "author_voice");
}

/** Quote must be a contiguous substring of the title, body, or comment. */
export function quoteMatches(quote: string, parts: Array<string | null | undefined>): boolean {
  const texts = parts.map((part) => part ?? "");
  if (quote.length === 0) return texts.every((text) => text.trim().length === 0);
  return texts.some((text) => text.includes(quote));
}

interface Judgement {
  score: number;
  status: RuleStatus;
  seekingSolution: SeekingSolution;
  paymentSignal: PaymentSignal;
  quote: string;
  intents: string[];
}

function classifyParts(parts: Array<string | null | undefined>, speakerRole: RuleHit["speakerRole"]): RuleHit {
  const sentences = parts.flatMap((part) => splitSentences(part ?? ""));
  if (sentences.length === 0) {
    return {
      speakerRole,
      status: "not_a_demand",
      seekingSolution: null,
      paymentSignal: null,
      quote: "",
      intents: ["not_a_demand"],
    };
  }

  let best = judgeSentence(sentences[0]!);
  for (const sentence of sentences.slice(1)) {
    const next = judgeSentence(sentence);
    if (next.score > best.score) best = next;
  }

  return {
    speakerRole,
    status: best.status,
    seekingSolution: best.seekingSolution,
    paymentSignal: best.paymentSignal,
    quote: best.quote,
    intents: best.intents,
  };
}

function judgeSentence(sentence: string): Judgement {
  const intents: string[] = [];
  let payment: PaymentSignal = null;
  if (includesAny(sentence, PAID_PHRASES)) {
    payment = "paid";
    intents.push("paid");
  } else if (includesAny(sentence, SEEKING_PAID_PHRASES)) {
    payment = "seeking_paid";
    intents.push("seeking_paid");
  } else if (includesAny(sentence, SEEKING_FREE_PHRASES)) {
    payment = "seeking_free";
    intents.push("seeking_free");
  }

  const seeking: SeekingSolution = includesAny(sentence, HELP_PHRASES) ? "yes" : null;
  if (seeking) intents.push("help");
  const question = QUESTION_MARK.test(sentence);
  if (question) intents.push("question");

  let score = 0;
  if (payment === "paid") score += 400;
  else if (payment === "seeking_paid") score += 300;
  else if (payment === "seeking_free") score += 200;
  if (seeking) score += 100;
  if (question) score += 10;

  if (score > 0) {
    return {
      score,
      status: "unconfirmed",
      seekingSolution: seeking,
      paymentSignal: payment,
      quote: sentence,
      intents,
    };
  }

  if (isObviousNonDemand(sentence)) {
    return {
      score: 0,
      status: "not_a_demand",
      seekingSolution: null,
      paymentSignal: null,
      quote: sentence,
      intents: ["not_a_demand"],
    };
  }

  return {
    score: 1,
    status: "unconfirmed",
    seekingSolution: null,
    paymentSignal: null,
    quote: sentence,
    intents: ["unspecified"],
  };
}

function includesAny(text: string, phrases: readonly string[]): boolean {
  return phrases.some((phrase) => phrase.length > 0 && text.includes(phrase));
}

/** Praise, emoji, or a very short remark with nothing else in it. */
function isObviousNonDemand(sentence: string): boolean {
  if (residual(sentence).length === 0) return true;
  return sentence.replace(/\s+/g, "").length <= 4;
}

function residual(sentence: string): string {
  let text = sentence;
  const phrases = [...NOT_A_DEMAND_PHRASES].sort((a, b) => b.length - a.length);
  for (const phrase of phrases) text = text.split(phrase).join("");
  return text.replace(/[\s\p{Extended_Pictographic}\u200d\uFE0F\p{P}\p{S}]/gu, "");
}

function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch !== "。" && ch !== "！" && ch !== "!" && ch !== "？" && ch !== "?" && ch !== "\n") continue;
    const sentence = text.slice(start, i + 1).trim();
    if (sentence) sentences.push(sentence);
    start = i + 1;
  }
  const tail = text.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}
