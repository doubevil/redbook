import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { RULE_PROMPT_VERSION } from "../analysis/lexicon.js";
import { reconcileCandidates } from "../analysis/candidates.js";
import {
  SIGNAL_KINDS,
  classifyComment,
  classifyNote,
  quoteMatches,
  type PaymentSignal,
  type RuleHit,
  type RuleSignal,
  type SignalKind,
} from "../analysis/rules.js";

const PAYMENT_SIGNALS = new Set<PaymentSignal>(["seeking_free", "seeking_paid", "paid"]);

export interface RuleSignalResult {
  runId: number;
  status: "succeeded" | "partial" | "failed";
  inserted: number;
  skipped: number;
  rejected: number;
  report: RulePassReport;
}

/** One clue kept or set aside, with the words that decided it. */
export interface RulePassClue {
  label: string;
  quote: string;
  phrase: string;
  question: boolean;
}

/** One source examined in a rule pass. Shown on the research page as the pass itself. */
export interface RulePassItem {
  sourceKind: "note" | "comment";
  outcome: "wrote" | "skipped" | "rejected";
  role: "author_voice" | "commenter";
  labels: string[];
  quote: string;
  quotes: string[];
  clues: RulePassClue[];
  extra: number;
  question: boolean;
  /** Filled when the page can point this source at a search result. Not stored. */
  href?: string;
  /** Note heading for that search result. Not stored. */
  sourceLabel?: string;
}

export interface RulePassReport {
  version: string;
  notes: number;
  comments: number;
  inserted: number;
  skipped: number;
  rejected: number;
  hidden: number;
  tally: { wrote: Record<string, number>; skipped: Record<string, number> };
  items: RulePassItem[];
}

export interface RuleSignalOptions {
  now?: () => string;
  classifyNote?: (title: string | null, body: string | null) => RuleHit[];
  classifyComment?: (content: string) => RuleHit[];
  /** When set, only these comments are labeled. Notes and other comments stay as they are. */
  commentPks?: number[];
}

interface NoteRow extends RowDataPacket {
  id: number;
  title: string | null;
  body: string | null;
  content_hash: string;
}

interface CommentRow extends RowDataPacket {
  id: number;
  note_pk: number;
  content: string;
  content_hash: string;
}

/**
 * Offline rule pass. Writes analysis_runs and extractions only.
 * One source may produce several rows, one clue each.
 * The same source_kind + content_hash + rule version is not labeled again.
 * Older versions and their reviews are left in place.
 */
export async function runRuleSignals(conn: Connection, options: RuleSignalOptions = {}): Promise<RuleSignalResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const labelNote = options.classifyNote ?? classifyNote;
  const labelComment = options.classifyComment ?? classifyComment;
  const startedAt = now();
  const runId = await insertRun(conn, startedAt);

  let inserted = 0;
  let skipped = 0;
  let rejected = 0;
  const seen = new Set<string>();
  const report: RulePassReport = {
    version: RULE_PROMPT_VERSION,
    notes: 0,
    comments: 0,
    inserted: 0,
    skipped: 0,
    rejected: 0,
    hidden: 0,
    tally: { wrote: {}, skipped: {} },
    items: [],
  };

  try {
    const onlyComments = options.commentPks;
    const notes = onlyComments
      ? []
      : (
          await conn.query<NoteRow[]>(
            `SELECT id, title, body, content_hash FROM notes ORDER BY id`
          )
        )[0];
    const comments = onlyComments
      ? onlyComments.length === 0
        ? []
        : (
            await conn.query<CommentRow[]>(
              `SELECT id, note_id AS note_pk, content, content_hash
               FROM comments WHERE id IN (${onlyComments.map(() => "?").join(",")}) ORDER BY id`,
              onlyComments
            )
          )[0]
      : (
          await conn.query<CommentRow[]>(
            `SELECT id, note_id AS note_pk, content, content_hash FROM comments ORDER BY id`
          )
        )[0];
    report.notes = notes.length;
    report.comments = comments.length;
    const prior = await loadPriorPass(conn);
    const described = new Map<string, RulePassItem>();

    const examine = async (
      sourceKind: "note" | "comment",
      notePk: number,
      commentPk: number | null,
      contentHash: string,
      speakerRole: "author_voice" | "commenter",
      hits: () => RuleHit[],
      parts: Array<string | null | undefined>
    ) => {
      const key = `${sourceKind}\0${contentHash}`;
      if (seen.has(key) || prior.has(key)) {
        seen.add(key);
        const known = described.get(key) ?? itemFromStored(sourceKind, speakerRole, prior.get(key) ?? []);
        report.items.push({ ...known, outcome: "skipped" });
        described.set(key, known);
        skipped += 1;
        return;
      }
      const outcome = await labelSource(conn, {
        runId,
        seen,
        sourceKind,
        notePk,
        commentPk,
        contentHash,
        speakerRole,
        hits,
        parts,
        createdAt: now(),
      });
      inserted += outcome.inserted;
      rejected += outcome.rejected;
      if (outcome.inserted > 0) {
        const item = itemFromHits(sourceKind, speakerRole, outcome.saved, "wrote");
        report.items.push(item);
        described.set(key, item);
        return;
      }
      report.items.push({
        sourceKind,
        outcome: "rejected",
        role: speakerRole,
        labels: ["rejected"],
        quote: "",
        quotes: [],
        clues: [{ label: "rejected", quote: "", phrase: "", question: false }],
        extra: 0,
        question: false,
      });
    };

    for (const note of notes) {
      await examine(
        "note",
        note.id,
        null,
        note.content_hash,
        "author_voice",
        () => labelNote(note.title, note.body),
        [note.title, note.body]
      );
    }
    for (const comment of comments) {
      await examine(
        "comment",
        comment.note_pk,
        comment.id,
        comment.content_hash,
        "commenter",
        () => labelComment(comment.content),
        [comment.content]
      );
    }

    report.inserted = inserted;
    report.skipped = skipped;
    report.rejected = rejected;
    const status = rejected > 0 ? "partial" : "succeeded";
    await finishRun(conn, runId, status, inserted, rejectionMessage(rejected), packReport(report), now());
    await reconcileCandidates(conn, now);
    return { runId, status, inserted, skipped, rejected, report };
  } catch (err) {
    report.inserted = inserted;
    report.skipped = skipped;
    report.rejected = rejected;
    await finishRun(
      conn,
      runId,
      "failed",
      inserted,
      err instanceof Error ? err.message : String(err),
      packReport(report),
      now()
    ).catch(() => undefined);
    throw err;
  }
}

const PASS_LABELS = new Set<string>([
  ...SIGNAL_KINDS,
  "purchase_intent:inquiry",
  "purchase_intent:intent",
  "seeking_paid",
  "emotion",
  "solution_share",
  "positive_feedback",
  "empty",
  "not_a_demand",
  "unconfirmed",
  "rejected",
]);

interface StoredPassRow extends RowDataPacket {
  source_kind: string;
  content_hash: string;
  speaker_role: string;
  status: string;
  quote: string | null;
  seeking_solution: string | null;
  payment_signal: string | null;
  raw_result: string | null;
}

async function loadPriorPass(conn: Connection): Promise<Map<string, StoredPassRow[]>> {
  const [rows] = await conn.query<StoredPassRow[]>(
    `SELECT e.source_kind, e.content_hash, e.speaker_role, e.status, e.quote,
            e.seeking_solution, e.payment_signal, e.raw_result
     FROM extractions e
     INNER JOIN analysis_runs r ON r.id = e.run_id
     WHERE e.origin = 'rule' AND r.prompt_version = ?
     ORDER BY e.id`,
    [RULE_PROMPT_VERSION]
  );
  const grouped = new Map<string, StoredPassRow[]>();
  for (const row of rows) {
    const key = `${row.source_kind}\0${row.content_hash}`;
    const list = grouped.get(key);
    if (list) list.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

function itemFromStored(
  sourceKind: "note" | "comment",
  role: "author_voice" | "commenter",
  rows: StoredPassRow[]
): RulePassItem {
  const clues: RulePassClue[] = [];
  for (const row of rows) {
    for (const clue of cluesFromStored(row)) {
      if (!clues.some((kept) => kept.label === clue.label && kept.quote === clue.quote)) clues.push(clue);
    }
  }
  const storedRole = rows[0]?.speaker_role === "author_voice" || rows[0]?.speaker_role === "commenter" ? rows[0].speaker_role : role;
  return itemFromClues(sourceKind, storedRole, clues.length > 0 ? clues : [{ label: "unconfirmed", quote: "", phrase: "", question: false }], "skipped");
}

function cluesFromStored(row: StoredPassRow): RulePassClue[] {
  const parsed = parseObject(row.raw_result);
  const signals = Array.isArray(parsed.signals) ? parsed.signals : [];
  const clues: RulePassClue[] = [];
  const questionOnRow = parsed.question === true;
  for (const signal of signals) {
    if (!signal || typeof signal !== "object") continue;
    const kind = "kind" in signal && typeof signal.kind === "string" ? signal.kind : "";
    const detail = "detail" in signal && typeof signal.detail === "string" ? signal.detail : "";
    const phrase = "phrase" in signal && typeof signal.phrase === "string" ? signal.phrase : "";
    const quote = "quote" in signal && typeof signal.quote === "string" ? signal.quote : row.quote ?? "";
    const question = "question" in signal && signal.question === true;
    const label = kind === "purchase_intent" && (detail === "inquiry" || detail === "intent") ? `${kind}:${detail}` : kind;
    if (!PASS_LABELS.has(label)) continue;
    clues.push({ label, quote: clipQuote(quote), phrase: clipPhrase(phrase), question });
  }
  if (clues.length > 0) return clues;
  let label = "unconfirmed";
  if (row.status === "not_a_demand") {
    const nonDemand = typeof parsed.nonDemand === "string" ? parsed.nonDemand : "";
    label = nonDemand === "emotion" || nonDemand === "solution_share" || nonDemand === "positive_feedback" || nonDemand === "empty" ? nonDemand : "not_a_demand";
  } else if (row.payment_signal === "paid") label = "payment";
  else if (row.payment_signal === "seeking_paid") label = "seeking_paid";
  else if (row.payment_signal === "seeking_free") label = "seeking_free";
  else if (row.seeking_solution === "yes") label = "help";
  return [{ label, quote: clipQuote(row.quote ?? ""), phrase: "", question: questionOnRow }];
}

function itemFromHits(
  sourceKind: "note" | "comment",
  role: "author_voice" | "commenter",
  hits: RuleHit[],
  outcome: RulePassItem["outcome"]
): RulePassItem {
  const clues = hits.map((hit) => {
    const signal = hit.signals[0];
    if (!signal) {
      const label = hit.nonDemand ? hit.nonDemand : hit.status === "not_a_demand" ? "not_a_demand" : "unconfirmed";
      return { label, quote: clipQuote(hit.quote), phrase: "", question: hit.question };
    }
    const label = signal.kind === "purchase_intent" && signal.detail ? `${signal.kind}:${signal.detail}` : signal.kind;
    return { label, quote: clipQuote(signal.quote), phrase: clipPhrase(signal.phrase), question: signal.question };
  });
  return itemFromClues(sourceKind, role, clues, outcome);
}

function itemFromClues(
  sourceKind: "note" | "comment",
  role: "author_voice" | "commenter",
  clues: RulePassClue[],
  outcome: RulePassItem["outcome"]
): RulePassItem {
  const kept = clues.length > 0 ? clues : [{ label: "unconfirmed", quote: "", phrase: "", question: false }];
  const labels = [...new Set(kept.map((clue) => clue.label))];
  const signalCount = kept.filter((clue) => ADOPTED_LABELS.has(clue.label)).length;
  return {
    sourceKind,
    outcome,
    role,
    labels,
    quote: kept.find((clue) => clue.quote)?.quote ?? "",
    quotes: quotesFrom(kept.map((clue) => clue.quote)),
    clues: kept,
    extra: Math.max(0, signalCount - 1),
    question: kept.some((clue) => clue.question),
  };
}

function quotesFrom(quotes: string[]): string[] {
  const kept: string[] = [];
  for (const quote of quotes) {
    const clipped = clipQuote(quote);
    if (!clipped || kept.includes(clipped)) continue;
    kept.push(clipped);
    if (kept.length === 3) break;
  }
  return kept;
}

const PASS_NOTE_LIMIT = 60_000;

function packReport(report: RulePassReport): string {
  const tally = {
    wrote: countLabels(report.items, "wrote"),
    skipped: countLabels(report.items, "skipped"),
  };
  report.tally = tally;
  const preferred = [...report.items].sort((left, right) => Number(isDiscarded(left)) - Number(isDiscarded(right)));
  let take = preferred.length;
  let packed = "";
  for (;;) {
    report.hidden = preferred.length - take;
    packed = JSON.stringify({ ...report, items: preferred.slice(0, take).map(packItem) });
    if (Buffer.byteLength(packed, "utf8") <= PASS_NOTE_LIMIT || take === 0) return packed;
    const over = Buffer.byteLength(packed, "utf8") - PASS_NOTE_LIMIT;
    take = Math.max(0, take - Math.max(1, Math.ceil(over / 180)));
  }
}

const ADOPTED_LABELS = new Set<string>([
  ...SIGNAL_KINDS,
  "purchase_intent:inquiry",
  "purchase_intent:intent",
  "seeking_paid",
]);

function isDiscarded(item: RulePassItem): boolean {
  return !item.clues.some((clue) => ADOPTED_LABELS.has(clue.label)) && !item.labels.some((label) => ADOPTED_LABELS.has(label));
}

function packItem(item: RulePassItem): { k: "n" | "c"; o: "w" | "s" | "r"; r: "a" | "m"; c: Array<Record<string, string | number>> } {
  return {
    k: item.sourceKind === "note" ? "n" : "c",
    o: item.outcome === "wrote" ? "w" : item.outcome === "skipped" ? "s" : "r",
    r: item.role === "author_voice" ? "a" : "m",
    c: item.clues.map((clue) => {
      const packed: Record<string, string | number> = { l: clue.label, q: clipQuote(clue.quote) };
      const phrase = clipPhrase(clue.phrase);
      if (phrase) packed.p = phrase;
      if (clue.question) packed.u = 1;
      return packed;
    }),
  };
}

function countLabels(items: RulePassItem[], outcome: "wrote" | "skipped"): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    if (item.outcome !== outcome) continue;
    for (const label of new Set(item.labels)) counts[label] = (counts[label] ?? 0) + 1;
  }
  return counts;
}

function clipQuote(quote: string): string {
  const flat = quote.replace(/\s+/g, " ").trim();
  return flat.length > 36 ? `${flat.slice(0, 36)}…` : flat;
}

function clipPhrase(phrase: string): string {
  const flat = phrase.replace(/\s+/g, " ").trim();
  return flat.length > 24 ? `${flat.slice(0, 24)}…` : flat;
}

function parseObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function readRulePass(raw: unknown): RulePassReport | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const notes = countField(record.notes);
  const comments = countField(record.comments);
  const inserted = countField(record.inserted);
  const skipped = countField(record.skipped);
  const rejected = countField(record.rejected);
  const hidden = countField(record.hidden ?? 0);
  const tally = readTally(record.tally);
  if (
    typeof record.version !== "string" ||
    notes == null ||
    comments == null ||
    inserted == null ||
    skipped == null ||
    rejected == null ||
    hidden == null ||
    tally == null
  ) {
    return null;
  }
  if (!Array.isArray(record.items)) return null;
  const items: RulePassItem[] = [];
  for (const item of record.items) {
    const parsed = readPassItem(item);
    if (!parsed) return null;
    items.push(parsed);
  }
  return {
    version: record.version,
    notes: notes.value,
    comments: comments.value,
    inserted: inserted.value,
    skipped: skipped.value,
    rejected: rejected.value,
    hidden: hidden.value,
    tally,
    items,
  };
}

function readTally(value: unknown): RulePassReport["tally"] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const wrote = readCounts(record.wrote);
  const skipped = readCounts(record.skipped);
  if (!wrote || !skipped) return null;
  return { wrote, skipped };
}

function readCounts(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const counts: Record<string, number> = {};
  for (const [label, count] of Object.entries(value)) {
    const parsed = countField(count);
    if (!parsed) return null;
    counts[label] = parsed.value;
  }
  return counts;
}

function readPassItem(value: unknown): RulePassItem | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (item.k === "n" || item.k === "c") return readCompactItem(item);
  if (item.sourceKind !== "note" && item.sourceKind !== "comment") return null;
  if (item.outcome !== "wrote" && item.outcome !== "skipped" && item.outcome !== "rejected") return null;
  if (item.role !== "author_voice" && item.role !== "commenter") return null;
  if (typeof item.quote !== "string" || typeof item.question !== "boolean") return null;
  const extra = countField(item.extra);
  const quotes = Array.isArray(item.quotes) ? item.quotes : item.quote ? [item.quote] : [];
  const clues = readClues(item.clues);
  if (
    extra == null ||
    clues == null ||
    !Array.isArray(item.labels) ||
    !item.labels.every((label) => typeof label === "string") ||
    !quotes.every((quote) => typeof quote === "string")
  ) {
    return null;
  }
  return {
    sourceKind: item.sourceKind,
    outcome: item.outcome,
    role: item.role,
    labels: item.labels,
    quote: item.quote,
    quotes: quotes.slice(0, 3),
    clues,
    extra: extra.value,
    question: item.question,
  };
}

function readCompactItem(item: Record<string, unknown>): RulePassItem | null {
  if (item.o !== "w" && item.o !== "s" && item.o !== "r") return null;
  if (item.r !== "a" && item.r !== "m") return null;
  if (!Array.isArray(item.c)) return null;
  const clues: RulePassClue[] = [];
  for (const entry of item.c) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const clue = entry as Record<string, unknown>;
    if (typeof clue.l !== "string" || typeof clue.q !== "string") return null;
    clues.push({
      label: clue.l,
      quote: clue.q,
      phrase: typeof clue.p === "string" ? clue.p : "",
      question: clue.u === 1,
    });
  }
  return itemFromClues(
    item.k === "n" ? "note" : "comment",
    item.r === "a" ? "author_voice" : "commenter",
    clues,
    item.o === "w" ? "wrote" : item.o === "s" ? "skipped" : "rejected"
  );
}

function readClues(value: unknown): RulePassClue[] | null {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  const clues: RulePassClue[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const clue = entry as Record<string, unknown>;
    if (typeof clue.label !== "string" || typeof clue.quote !== "string" || typeof clue.phrase !== "string" || typeof clue.question !== "boolean") {
      return null;
    }
    clues.push({ label: clue.label, quote: clue.quote, phrase: clue.phrase, question: clue.question });
  }
  return clues;
}

function countField(value: unknown): { value: number } | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return { value };
}

async function labelSource(
  conn: Connection,
  args: {
    runId: number;
    seen: Set<string>;
    sourceKind: "note" | "comment";
    notePk: number;
    commentPk: number | null;
    contentHash: string;
    speakerRole: "author_voice" | "commenter";
    hits: () => RuleHit[];
    parts: Array<string | null | undefined>;
    createdAt: string;
  }
): Promise<{ inserted: number; rejected: number; saved: RuleHit[] }> {
  const key = `${args.sourceKind}\0${args.contentHash}`;
  const hits = args.hits();
  if (hits.length === 0) return { inserted: 0, rejected: 1, saved: [] };

  await conn.beginTransaction();
  try {
    let inserted = 0;
    let rejected = 0;
    const saved: RuleHit[] = [];
    for (const hit of hits) {
      if (!acceptable(hit, args.parts)) {
        rejected += 1;
        continue;
      }
      await insertHit(conn, args, hit);
      saved.push(hit);
      inserted += 1;
    }
    await conn.commit();
    if (inserted > 0) args.seen.add(key);
    return { inserted, rejected, saved };
  } catch (err) {
    await conn.rollback().catch(() => undefined);
    throw err;
  }
}

async function insertHit(
  conn: Connection,
  args: {
    runId: number;
    sourceKind: "note" | "comment";
    notePk: number;
    commentPk: number | null;
    contentHash: string;
    speakerRole: "author_voice" | "commenter";
    createdAt: string;
  },
  hit: RuleHit
): Promise<void> {
  await conn.query(
    `INSERT INTO extractions (
       run_id, source_kind, note_pk, comment_pk, speaker_role, content_hash,
       persona, problem, scene, desired_outcome, frequency_hint, severity_hint,
       current_solution, solution_gap, seeking_solution, payment_signal,
       quote, status, origin, confidence, raw_result, created_at
     ) VALUES (
       ?, ?, ?, ?, ?, ?,
       NULL, NULL, NULL, NULL, NULL, NULL,
       NULL, NULL, ?, ?,
       ?, ?, 'rule', NULL, ?, ?
     )`,
    [
      args.runId,
      args.sourceKind,
      args.notePk,
      args.commentPk,
      args.speakerRole,
      args.contentHash,
      hit.seekingSolution,
      hit.paymentSignal,
      hit.quote,
      hit.status,
      JSON.stringify({
        lexicon: RULE_PROMPT_VERSION,
        intents: hit.intents,
        question: hit.question,
        nonDemand: hit.nonDemand,
        signals: hit.signals,
        also: hit.also,
        covered: hit.covered,
      }),
      args.createdAt,
    ]
  );
}

function acceptable(hit: RuleHit, parts: Array<string | null | undefined>): boolean {
  if (hit.status !== "not_a_demand" && hit.status !== "unconfirmed") return false;
  if (hit.seekingSolution !== null && hit.seekingSolution !== "yes") return false;
  if (hit.paymentSignal !== null && !PAYMENT_SIGNALS.has(hit.paymentSignal)) return false;
  if (!quoteMatches(hit.quote, parts)) return false;
  if (hit.signals.length > 1) return false;
  if (hit.signals.length === 1) {
    const signal = hit.signals[0]!;
    if (hit.status !== "unconfirmed" || signal.quote !== hit.quote) return false;
    if (!SIGNAL_KINDS.includes(signal.kind)) return false;
    if (signal.kind === "purchase_intent") {
      if (signal.detail !== "inquiry" && signal.detail !== "intent") return false;
    } else if (signal.detail !== null) return false;
    if (paymentFor(signal.kind) !== hit.paymentSignal) return false;
    const seeks = signal.kind === "help" || signal.kind === "solution_search";
    if (seeks !== (hit.seekingSolution === "yes")) return false;
    if (!spanMatches(signal, parts)) return false;
    if (signal.contextBefore && !quoteMatches(signal.contextBefore, parts)) return false;
    if (signal.contextAfter && !quoteMatches(signal.contextAfter, parts)) return false;
  }
  for (const other of hit.also) {
    if (!quoteMatches(other.quote, parts)) return false;
  }
  for (const clause of hit.covered) {
    if (!parts.some((part) => part != null && part.slice(clause.start, clause.end) === clause.text)) return false;
  }
  return true;
}

function paymentFor(kind: SignalKind): PaymentSignal {
  if (kind === "payment") return "paid";
  if (kind === "purchase_intent") return "seeking_paid";
  if (kind === "seeking_free") return "seeking_free";
  return null;
}

function spanMatches(signal: RuleSignal, parts: Array<string | null | undefined>): boolean {
  return parts.some((part) => {
    if (part == null) return false;
    return (
      part.slice(signal.start, signal.end) === signal.quote &&
      part.slice(signal.phraseStart, signal.phraseEnd) === signal.phrase &&
      signal.start <= signal.phraseStart &&
      signal.phraseEnd <= signal.end &&
      signal.quote.includes(signal.phrase)
    );
  });
}

async function insertRun(conn: Connection, startedAt: string): Promise<number> {
  const [result] = await conn.query<ResultSetHeader>(
    `INSERT INTO analysis_runs
       (kind, provider, model, prompt_version, status, item_count, input_note, error_message, started_at, finished_at)
     VALUES ('rule_signal', NULL, NULL, ?, 'running', 0, NULL, NULL, ?, NULL)`,
    [RULE_PROMPT_VERSION, startedAt]
  );
  return result.insertId;
}

async function finishRun(
  conn: Connection,
  runId: number,
  status: "succeeded" | "partial" | "failed",
  itemCount: number,
  errorMessage: string | null,
  inputNote: string,
  finishedAt: string
): Promise<void> {
  await conn.query(
    `UPDATE analysis_runs
     SET status = ?, item_count = ?, input_note = ?, error_message = ?, finished_at = ?
     WHERE id = ?`,
    [status, itemCount, inputNote, errorMessage, finishedAt, runId]
  );
}

function rejectionMessage(count: number): string | null {
  if (count === 0) return null;
  return `rejected ${count} item(s): quote was not a contiguous substring of the source, the evidence span did not match, or the label was not a rule status`;
}
