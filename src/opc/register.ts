import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import type { CollectClient } from "./collect/collector.js";
import { opcDataDir } from "./paths.js";

export interface OpcDeps {
  getClient: (
    cookieSource: string,
    chromeProfile?: string,
    cookieString?: string,
    platform?: string
  ) => Promise<unknown>;
}

export function registerOpcCommands(program: Command, deps: OpcDeps): void {
  const opc = program.command("opc").description("Local demand-research database (MySQL)");

  opc
    .command("init")
    .description("Create the local MySQL database and apply migrations")
    .action(async () => {
      try {
        const { initDatabase } = await import("./db/migrate.js");
        const result = await initDatabase();
        if (result.applied) {
          console.log(`Database ${result.database} is ready. Applied schema version ${result.version}.`);
        } else {
          console.log(`Database ${result.database} is ready. Schema version ${result.version} was already applied.`);
        }
      } catch (err) {
        report(err);
      }
    });

  opc
    .command("backup")
    .description("Write a mysqldump SQL file under the OPC backup directory")
    .action(async () => {
      try {
        const { backupDatabase } = await import("./export.js");
        const path = await backupDatabase();
        console.log(path);
      } catch (err) {
        report(err);
      }
    });

  opc
    .command("export")
    .description("Write research tables to JSONL. Tokens and raw responses are omitted unless --full is set")
    .option("--out <dir>", "Directory to write JSONL files into")
    .option("--full", "Include raw_json and xsec_token")
    .action(async (opts: { out?: string; full?: boolean }) => {
      try {
        const { exportDatabase } = await import("./export.js");
        const outDir = opts.out ?? join(opcDataDir(), "exports", stamp());
        mkdirSync(outDir, { recursive: true });
        const files = await exportDatabase(outDir, { full: opts.full });
        for (const file of files) console.log(file);
      } catch (err) {
        report(err);
      }
    });

  const collect = opc
    .command("collect")
    .description("Collect a bounded set of notes into the local research database")
    .option("--keyword <text>", "Search keyword")
    .option("--note <url>", "One note URL or note id")
    .option("--topic <name>", "Topic name. Searches that name; does not open a topic feed")
    .option("--author <user>", "Author user id or profile URL")
    .option("--comments", "Also collect top-level comments (default 1 page)")
    .option("--pages <n>", "Search pages. Default 1; pass this flag to use another number")
    .option("--max-notes <n>", "Notes to store. Default 15, or 10 for --author")
    .option("--pace-ms <n>", "Wait between detail and comment requests. Default 20000")
    .option("--comment-pages <n>", "Comment pages when --comments is set. Default 1");
  addClientOptions(collect);
  collect.action(async (opts: CollectOpts) => {
    try {
      const choice = oneTarget(opts);
      const client = await deps.getClient(
        opts.cookieSource ?? "chrome",
        opts.chromeProfile,
        opts.cookieString,
        opts.global ? "rednote" : opts.platform
      );
      const { openDatabase } = await import("./db/connection.js");
      const { runCollect } = await import("./collect/collector.js");
      const conn = await openDatabase();
      try {
        const result = await runCollect(
          {
            client: client as CollectClient,
            conn,
            log: (line) => process.stderr.write(`${line}\n`),
          },
          {
            kind: choice.kind,
            target: choice.target,
            comments: Boolean(opts.comments),
            pageLimit: optionalInt("--pages", opts.pages, 1),
            maxNotes: optionalInt("--max-notes", opts.maxNotes, 1),
            paceMs: optionalInt("--pace-ms", opts.paceMs, 0),
            commentPages: optionalInt("--comment-pages", opts.commentPages, 1),
          }
        );
        console.log(`batch ${result.batchId} ${result.status} notes=${result.noteCount}`);
      } finally {
        await conn.end();
      }
    } catch (err) {
      report(explainCollectError(err));
    }
  });

  opc
    .command("signals")
    .description("Label stored notes and comments with offline demand rules")
    .action(async () => {
      try {
        const { openDatabase } = await import("./db/connection.js");
        const { runRuleSignals } = await import("./db/analysis-repo.js");
        const conn = await openDatabase();
        try {
          const result = await runRuleSignals(conn);
          console.log(
            `run ${result.runId} ${result.status} inserted=${result.inserted} skipped=${result.skipped} rejected=${result.rejected}`
          );
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainSignalsError(err));
      }
    });

  opc
    .command("analyze")
    .description("Send unconfirmed comments, and notes named with --note, to the configured model")
    .option("--limit <n>", "Maximum texts to send. Default 20")
    .option("--yes", "Send the planned texts. Without this flag, only print the plan")
    .option(
      "--note <id>",
      "Platform note id to send as author voice. Repeat to name more than one note",
      (value: string, previous: string[]) => {
        previous.push(value);
        return previous;
      },
      [] as string[]
    )
    .action(async (opts: AnalyzeOpts) => {
      try {
        const limit = optionalInt("--limit", opts.limit, 1);
        const noteIds = noteIdList(opts.note);
        const { readAiConfig } = await import("./analysis/provider.js");
        const config = readAiConfig();
        const { openDatabase } = await import("./db/connection.js");
        const { DEFAULT_ANALYZE_LIMIT, formatPlan, planAiExtract, runAiExtract } = await import("./analysis/extract.js");
        const conn = await openDatabase();
        try {
          const bounded = limit ?? DEFAULT_ANALYZE_LIMIT;
          if (!opts.yes) {
            const plan = await planAiExtract(conn, {
              noteIds,
              limit: bounded,
              model: config.model,
              promptVersion: config.promptVersion,
            });
            console.log(
              formatPlan({
                baseUrl: config.baseUrl,
                local: config.local,
                items: plan.items.length,
                charCount: plan.charCount,
                skipped: plan.skipped,
              })
            );
            return;
          }
          const { createHttpProvider } = await import("./analysis/provider.js");
          const result = await runAiExtract(conn, createHttpProvider(config), {
            noteIds,
            limit: bounded,
            promptVersion: config.promptVersion,
          });
          console.log(
            `run ${result.runId} ${result.status} inserted=${result.inserted} skipped=${result.skipped} rejected=${result.rejected}`
          );
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainAnalyzeError(err));
      }
    });

  opc
    .command("review")
    .argument("<extraction-id>", "Extraction to confirm, reject, or correct")
    .description("Record a human review without changing the extraction raw result")
    .option("--confirm", "Confirm this extraction")
    .option("--reject", "Reject this extraction")
    .option("--edit <json>", "JSON object of fields to overlay on display")
    .option("--note <text>", "Note stored with the review")
    .action(async (extractionId: string, opts: ReviewOpts) => {
      try {
        const id = positiveId("extraction-id", extractionId);
        const review = reviewRequest(opts);
        const { openDatabase } = await import("./db/connection.js");
        const { reviewExtraction } = await import("./analysis/extract.js");
        const conn = await openDatabase();
        try {
          const result = await reviewExtraction(conn, {
            extractionId: id,
            action: review.action,
            edit: review.edit,
            note: opts.note ?? null,
          });
          console.log(`review ${result.reviewId} extraction ${id} ${review.action}`);
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainReviewError(err));
      }
    });
}

interface AnalyzeOpts {
  limit?: string;
  yes?: boolean;
  note?: string[];
}

interface ReviewOpts {
  confirm?: boolean;
  reject?: boolean;
  edit?: string;
  note?: string;
}

interface CollectOpts {
  keyword?: string;
  note?: string;
  topic?: string;
  author?: string;
  comments?: boolean;
  pages?: string;
  maxNotes?: string;
  paceMs?: string;
  commentPages?: string;
  cookieSource?: string;
  chromeProfile?: string;
  cookieString?: string;
  platform?: string;
  global?: boolean;
}

function addClientOptions(cmd: Command): Command {
  return cmd
    .option("--cookie-source <browser>", "Browser to read cookies from (chrome, safari, firefox)", "chrome")
    .option("--chrome-profile <name>", 'Chrome profile directory name (e.g., "Profile 1")')
    .option("--cookie-string <cookies>", 'Manual cookie string: "a1=VALUE; web_session=VALUE"')
    .option("--platform <name>", "Force backend: 'xhs' or 'rednote'")
    .option("--global", "Force the global RedNote backend");
}

function oneTarget(opts: CollectOpts): { kind: "keyword_search" | "topic_name" | "note" | "author"; target: string } {
  const pairs: Array<["keyword_search" | "topic_name" | "note" | "author", string | undefined]> = [
    ["keyword_search", opts.keyword],
    ["topic_name", opts.topic],
    ["note", opts.note],
    ["author", opts.author],
  ];
  const chosen = pairs.filter((pair) => pair[1] != null && pair[1].trim() !== "");
  if (chosen.length !== 1) {
    throw new Error("Pass exactly one of --keyword, --note, --topic, or --author.");
  }
  return { kind: chosen[0][0], target: chosen[0][1]!.trim() };
}

function optionalInt(flag: string, value: string | undefined, min: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < min) {
    throw new Error(`${flag} must be an integer greater than or equal to ${min}.`);
  }
  return Number(value);
}

function explainCollectError(err: unknown): unknown {
  return explainMissingDatabase(err, "collect");
}

function explainSignalsError(err: unknown): unknown {
  return explainMissingDatabase(err, "signals");
}

function explainAnalyzeError(err: unknown): unknown {
  return explainMissingDatabase(err, "analyze");
}

function explainReviewError(err: unknown): unknown {
  return explainMissingDatabase(err, "review");
}

function noteIdList(values: string[] | undefined): string[] {
  const ids = (values ?? []).map((id) => id.trim());
  if (ids.some((id) => id.length === 0)) throw new Error("--note must be a note id.");
  return [...new Set(ids)];
}

function positiveId(flag: string, value: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${flag} must be a positive integer.`);
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id > 2147483647) throw new Error(`${flag} must be a positive integer.`);
  return id;
}

function reviewRequest(opts: ReviewOpts): { action: "confirm" | "reject" | "edit"; edit?: unknown } {
  const chosen: Array<"confirm" | "reject" | "edit"> = [];
  if (opts.confirm) chosen.push("confirm");
  if (opts.reject) chosen.push("reject");
  if (opts.edit !== undefined) chosen.push("edit");
  if (chosen.length !== 1) throw new Error("Pass exactly one of --confirm, --reject, or --edit.");
  const action = chosen[0]!;
  if (action !== "edit") return { action };
  let edit: unknown;
  try {
    edit = JSON.parse(opts.edit ?? "");
  } catch {
    throw new Error("--edit must be a JSON object.");
  }
  if (edit === null || typeof edit !== "object" || Array.isArray(edit)) {
    throw new Error("--edit must be a JSON object.");
  }
  return { action, edit };
}

function explainMissingDatabase(err: unknown, command: string): unknown {
  const message = err instanceof Error ? err.message : String(err);
  if (/Unknown database|doesn't exist/i.test(message)) {
    return new Error(`${message} Run \`redbook opc init\` before ${command}.`);
  }
  return err;
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function report(err: unknown): void {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
