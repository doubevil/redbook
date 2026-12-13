import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { RULE_PROMPT_VERSION } from "../analysis/lexicon.js";
import { classifyComment, classifyNote, quoteMatches, type PaymentSignal, type RuleHit } from "../analysis/rules.js";

const PAYMENT_SIGNALS = new Set<PaymentSignal>(["seeking_free", "seeking_paid", "paid"]);

export interface RuleSignalResult {
  runId: number;
  status: "succeeded" | "partial" | "failed";
  inserted: number;
  skipped: number;
  rejected: number;
}

export interface RuleSignalOptions {
  now?: () => string;
  classifyNote?: (title: string | null, body: string | null) => RuleHit;
  classifyComment?: (content: string) => RuleHit;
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
 * The same source_kind + content_hash + lexicon version is not inserted twice.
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

  try {
    const [notes] = await conn.query<NoteRow[]>(
      `SELECT id, title, body, content_hash FROM notes ORDER BY id`
    );
    const [comments] = await conn.query<CommentRow[]>(
      `SELECT id, note_id AS note_pk, content, content_hash FROM comments ORDER BY id`
    );

    for (const note of notes) {
      const outcome = await labelOne(conn, {
        runId,
        seen,
        sourceKind: "note",
        notePk: note.id,
        commentPk: null,
        contentHash: note.content_hash,
        speakerRole: "author_voice",
        hit: labelNote(note.title, note.body),
        parts: [note.title, note.body],
        createdAt: now(),
      });
      if (outcome === "inserted") inserted += 1;
      else if (outcome === "skipped") skipped += 1;
      else rejected += 1;
    }

    for (const comment of comments) {
      const outcome = await labelOne(conn, {
        runId,
        seen,
        sourceKind: "comment",
        notePk: comment.note_pk,
        commentPk: comment.id,
        contentHash: comment.content_hash,
        speakerRole: "commenter",
        hit: labelComment(comment.content),
        parts: [comment.content],
        createdAt: now(),
      });
      if (outcome === "inserted") inserted += 1;
      else if (outcome === "skipped") skipped += 1;
      else rejected += 1;
    }

    const status = rejected > 0 ? "partial" : "succeeded";
    await finishRun(conn, runId, status, inserted, rejectionMessage(rejected), now());
    return { runId, status, inserted, skipped, rejected };
  } catch (err) {
    await finishRun(conn, runId, "failed", inserted, err instanceof Error ? err.message : String(err), now()).catch(
      () => undefined
    );
    throw err;
  }
}

async function labelOne(
  conn: Connection,
  args: {
    runId: number;
    seen: Set<string>;
    sourceKind: "note" | "comment";
    notePk: number;
    commentPk: number | null;
    contentHash: string;
    speakerRole: "author_voice" | "commenter";
    hit: RuleHit;
    parts: Array<string | null | undefined>;
    createdAt: string;
  }
): Promise<"inserted" | "skipped" | "rejected"> {
  const key = `${args.sourceKind}\0${args.contentHash}`;
  if (args.seen.has(key) || (await alreadyLabeled(conn, args.sourceKind, args.contentHash))) {
    args.seen.add(key);
    return "skipped";
  }
  if (!acceptable(args.hit, args.parts)) return "rejected";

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
      args.hit.seekingSolution,
      args.hit.paymentSignal,
      args.hit.quote,
      args.hit.status,
      JSON.stringify({ lexicon: RULE_PROMPT_VERSION, intents: args.hit.intents }),
      args.createdAt,
    ]
  );
  args.seen.add(key);
  return "inserted";
}

function acceptable(hit: RuleHit, parts: Array<string | null | undefined>): boolean {
  if (hit.status !== "not_a_demand" && hit.status !== "unconfirmed") return false;
  if (hit.seekingSolution !== null && hit.seekingSolution !== "yes") return false;
  if (hit.paymentSignal !== null && !PAYMENT_SIGNALS.has(hit.paymentSignal)) return false;
  return quoteMatches(hit.quote, parts);
}

async function alreadyLabeled(conn: Connection, sourceKind: string, contentHash: string): Promise<boolean> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT e.id
     FROM extractions e
     INNER JOIN analysis_runs r ON r.id = e.run_id
     WHERE e.origin = 'rule'
       AND e.source_kind = ?
       AND e.content_hash = ?
       AND r.prompt_version = ?
     LIMIT 1`,
    [sourceKind, contentHash, RULE_PROMPT_VERSION]
  );
  return rows.length > 0;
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
  finishedAt: string
): Promise<void> {
  await conn.query(
    `UPDATE analysis_runs
     SET status = ?, item_count = ?, error_message = ?, finished_at = ?
     WHERE id = ?`,
    [status, itemCount, errorMessage, finishedAt, runId]
  );
}

function rejectionMessage(count: number): string | null {
  if (count === 0) return null;
  return `rejected ${count} item(s): quote was not a contiguous substring of the source, or the label was not a rule status`;
}
