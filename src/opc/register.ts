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

  const noteComments = opc
    .command("comments")
    .description("Collect a bounded comment sample for one note already stored by opc collect");

  noteComments
    .command("status")
    .description("Show the comment collection state for one stored note")
    .requiredOption("--note <id>", "Platform note id")
    .action(async (opts: { note?: string }) => {
      try {
        const noteId = requiredNote(opts.note);
        const { openDatabase } = await import("./db/connection.js");
        const { findStoredNoteById, loadCommentCollection } = await import("./db/comment-repo.js");
        const { formatCommentStatus } = await import("./collect/comments.js");
        const conn = await openDatabase();
        try {
          const note = await findStoredNoteById(conn, noteId);
          if (!note) throw new Error(missingNote(noteId));
          console.log(formatCommentStatus(await loadCommentCollection(conn, note.notePk), noteId));
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainCommentError(err));
      }
    });

  noteComments
    .command("runs")
    .description("Show comment collection attempts for one stored note")
    .requiredOption("--note <id>", "Platform note id")
    .action(async (opts: { note?: string }) => {
      try {
        const noteId = requiredNote(opts.note);
        const { openDatabase } = await import("./db/connection.js");
        const { findStoredNoteById, listCommentRuns } = await import("./db/comment-repo.js");
        const { formatCommentRuns } = await import("./collect/comments.js");
        const conn = await openDatabase();
        try {
          const note = await findStoredNoteById(conn, noteId);
          if (!note) throw new Error(missingNote(noteId));
          console.log(formatCommentRuns(await listCommentRuns(conn, note.notePk)));
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainCommentError(err));
      }
    });

  const collectComments = noteComments
    .command("collect")
    .description("Collect comments for one stored note. basic is the default and does not expand replies")
    .requiredOption("--note <id>", "Platform note id already stored by opc collect")
    .option("--mode <mode>", "basic, extended, or deep", "basic")
    .option("--limit <n>", "Maximum stored comments for this note in the chosen mode")
    .option("--reason <reason>", "manual_selection or opportunity_research. basic always records basic_collection")
    .option("--auto-extend", "If basic finds a demand signal, continue once into extended")
    .option("--pace-ms <n>", "Wait between comment requests. Default 20000, minimum 10000");
  addClientOptions(collectComments);
  collectComments.action(async (opts: CommentCollectOpts) => {
    try {
      const noteId = requiredNote(opts.note);
      const mode = commentMode(opts.mode ?? "basic");
      const reason = commentReason(mode, opts.reason);
      const limit = optionalInt("--limit", opts.limit, 1);
      const paceMs = optionalInt("--pace-ms", opts.paceMs, 10_000);
      const client = (await deps.getClient(
        opts.cookieSource ?? "chrome",
        opts.chromeProfile,
        opts.cookieString,
        opts.global ? "rednote" : opts.platform
      )) as import("./collect/comments.js").CommentPageClient;
      const { openDatabase } = await import("./db/connection.js");
      const { findStoredNoteById } = await import("./db/comment-repo.js");
      const { collectNoteComments, formatCommentStatus } = await import("./collect/comments.js");
      const { loadCommentCollection } = await import("./db/comment-repo.js");
      const conn = await openDatabase();
      try {
        const note = await findStoredNoteById(conn, noteId);
        if (!note) throw new Error(missingNote(noteId));
        const result = await collectNoteComments(
          {
            client,
            conn,
            ownBatch: true,
            paceMs: paceMs ?? 20_000,
            log: (line) => process.stderr.write(`${line}\n`),
          },
          {
            notePk: note.notePk,
            noteId: note.noteId,
            xsecToken: note.xsecToken ?? "",
            mode,
            reason,
            maxComments: limit,
            availableCount: note.availableCount,
            autoExtend: Boolean(opts.autoExtend),
          }
        );
        console.log(
          `batch ${result.batchId ?? "-"} ${result.status} new=${result.newCount} collected=${result.collectedCount}`
        );
        console.log(formatCommentStatus(await loadCommentCollection(conn, note.notePk), note.noteId));
      } finally {
        await conn.end();
      }
    } catch (err) {
      report(explainCommentError(err));
    }
  });

  const retryComments = noteComments
    .command("retry")
    .description("Retry a failed or interrupted comment collection, at most twice")
    .requiredOption("--note <id>", "Platform note id")
    .option("--pace-ms <n>", "Wait between comment requests. Default 20000, minimum 10000");
  addClientOptions(retryComments);
  retryComments.action(async (opts: CommentCollectOpts) => {
    try {
      const noteId = requiredNote(opts.note);
      const paceMs = optionalInt("--pace-ms", opts.paceMs, 10_000);
      const client = (await deps.getClient(
        opts.cookieSource ?? "chrome",
        opts.chromeProfile,
        opts.cookieString,
        opts.global ? "rednote" : opts.platform
      )) as import("./collect/comments.js").CommentPageClient;
      const { openDatabase } = await import("./db/connection.js");
      const { findStoredNoteById, loadCommentCollection } = await import("./db/comment-repo.js");
      const { formatCommentStatus, retryCommentCollection } = await import("./collect/comments.js");
      const conn = await openDatabase();
      try {
        const note = await findStoredNoteById(conn, noteId);
        if (!note) throw new Error(missingNote(noteId));
        const result = await retryCommentCollection(
          { client, conn, ownBatch: true, paceMs: paceMs ?? 20_000, log: (line) => process.stderr.write(`${line}\n`) },
          { notePk: note.notePk, noteId: note.noteId, xsecToken: note.xsecToken ?? "", availableCount: note.availableCount }
        );
        console.log(
          `batch ${result.batchId ?? "-"} ${result.status} new=${result.newCount} collected=${result.collectedCount}`
        );
        console.log(formatCommentStatus(await loadCommentCollection(conn, note.notePk), note.noteId));
      } finally {
        await conn.end();
      }
    } catch (err) {
      report(explainCommentError(err));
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

  const demand = opc.command("demand").description("Group extractions into a demand by hand");

  demand
    .command("suggest")
    .description("List extractions that share the same problem sentence")
    .option("--model", "Ask the configured model for pairing suggestions")
    .option("--yes", "Send the candidate list to the model. Without this flag, --model only prints the plan")
    .action(async (opts: DemandSuggestOpts) => {
      try {
        if (opts.yes && !opts.model) throw new Error("--yes applies to --model.");
        const { openDatabase } = await import("./db/connection.js");
        if (opts.model) {
          const { readAiConfig } = await import("./analysis/provider.js");
          const config = readAiConfig();
          const conn = await openDatabase();
          try {
            if (!opts.yes) {
              const { countClusterCandidates, formatClusterPlan } = await import("./analysis/cluster.js");
              const candidates = await countClusterCandidates(conn);
              console.log(formatClusterPlan({ baseUrl: config.baseUrl, candidates }));
              return;
            }
            const { createHttpProvider } = await import("./analysis/provider.js");
            const { CLUSTER_PROMPT_VERSION, formatClusterResult, suggestClusters } = await import("./analysis/cluster.js");
            const promptVersion = process.env.OPC_AI_PROMPT_VERSION?.trim() || CLUSTER_PROMPT_VERSION;
            const result = await suggestClusters(conn, createHttpProvider(config), { promptVersion });
            console.log(formatClusterResult(result));
          } finally {
            await conn.end();
          }
          return;
        }
        const conn = await openDatabase();
        try {
          const { formatIdenticalProblems, listIdenticalProblems } = await import("./analysis/cluster.js");
          console.log(formatIdenticalProblems(await listIdenticalProblems(conn)));
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainDemandError(err));
      }
    });

  demand
    .command("link")
    .description("Link extractions to one demand. --title creates the demand")
    .option("--demand <id>", "Existing demand to link")
    .option("--title <text>", "Title for a new demand")
    .option("--statement <text>", "One sentence for the new demand")
    .option("--domain <text>", "Domain for the new demand, such as 居住")
    .option(
      "--extraction <id>",
      "Extraction to link. Repeat to link more than one",
      (value: string, previous: string[]) => {
        previous.push(value);
        return previous;
      },
      [] as string[]
    )
    .action(async (opts: DemandLinkOpts) => {
      try {
        const choice = demandTarget(opts);
        const extractionIds = extractionIdList(opts.extraction);
        const { openDatabase } = await import("./db/connection.js");
        const { linkDemand } = await import("./analysis/cluster.js");
        const conn = await openDatabase();
        try {
          const result = await linkDemand(conn, {
            demandId: choice.demandId,
            title: choice.title,
            statement: opts.statement ?? null,
            domain: opts.domain ?? null,
            extractionIds,
          });
          console.log(`demand ${result.demandId} linked=${result.linked}`);
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainDemandError(err));
      }
    });

  demand
    .command("show")
    .argument("<demand-id>", "Demand to print")
    .description("Print a demand's quotes and note URLs, including evidence merged into it")
    .action(async (demandId: string) => {
      try {
        const id = positiveId("demand-id", demandId);
        const { openDatabase } = await import("./db/connection.js");
        const { formatDemandDetail, showDemand } = await import("./analysis/cluster.js");
        const conn = await openDatabase();
        try {
          console.log(formatDemandDetail(await showDemand(conn, id)));
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainDemandError(err));
      }
    });

  demand
    .command("merge")
    .argument("<demand-id>", "Demand to mark as merged")
    .description("Mark one demand as merged into another. Evidence rows stay where they are")
    .requiredOption("--into <id>", "Demand id to keep")
    .action(async (demandId: string, opts: { into?: string }) => {
      try {
        const sourceId = positiveId("demand-id", demandId);
        const intoId = positiveId("--into", opts.into ?? "");
        const { openDatabase } = await import("./db/connection.js");
        const { mergeDemand } = await import("./analysis/cluster.js");
        const conn = await openDatabase();
        try {
          const result = await mergeDemand(conn, sourceId, intoId);
          console.log(`demand ${sourceId} merged into ${result.retainedId}`);
          console.log(`retained ${result.retainedId} evidence=${result.evidenceCount}`);
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainDemandError(err));
      }
    });

  demand
    .command("drop")
    .argument("<demand-id>", "Demand to mark as dropped")
    .description("Set a demand to dropped. The row stays in the database")
    .action(async (demandId: string) => {
      try {
        const id = positiveId("demand-id", demandId);
        const { openDatabase } = await import("./db/connection.js");
        const { dropDemand } = await import("./analysis/cluster.js");
        const conn = await openDatabase();
        try {
          await dropDemand(conn, id);
          console.log(`demand ${id} dropped`);
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainDemandError(err));
      }
    });

  opc
    .command("stats")
    .description("Print heat and demand signals as separate counts")
    .action(async () => {
      try {
        const { openDatabase } = await import("./db/connection.js");
        const { formatStats, loadStats } = await import("./analysis/stats.js");
        const conn = await openDatabase();
        try {
          console.log(formatStats(await loadStats(conn)));
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainStatsError(err));
      }
    });

  const opportunity = opc
    .command("opportunity")
    .description("Record an eight-dimension research note for one demand");

  opportunity
    .command("new")
    .description("Create an opportunity in researching and store objective drafts for authenticity and payment")
    .option("--demand <id>", "Open demand this opportunity studies")
    .option("--title <text>", "Title of the opportunity")
    .option("--summary <text>", "Note stored on the opportunity")
    .action(async (opts: OpportunityNewOpts) => {
      try {
        const args = newOpportunityArgs(opts);
        const { openDatabase } = await import("./db/connection.js");
        const { createOpportunity } = await import("./analysis/opportunity.js");
        const conn = await openDatabase();
        try {
          const id = await createOpportunity(conn, args);
          console.log(`opportunity ${id} demand ${args.demandId} researching`);
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainOpportunityError(err));
      }
    });

  opportunity
    .command("show")
    .argument("<opportunity-id>", "Opportunity to print")
    .description("Print the eight scores, the summary line, and validation notes")
    .action(async (opportunityId: string) => {
      try {
        const id = positiveId("opportunity-id", opportunityId);
        const { openDatabase } = await import("./db/connection.js");
        const { formatOpportunity, loadOpportunity } = await import("./analysis/opportunity.js");
        const conn = await openDatabase();
        try {
          console.log(formatOpportunity(await loadOpportunity(conn, id)));
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainOpportunityError(err));
      }
    });

  opportunity
    .command("status")
    .argument("<opportunity-id>", "Opportunity to update")
    .description("Change status only. This command does not write scores")
    .option("--status <value>", "researching, validating, paused, dropped, promising, or not_viable")
    .action(async (opportunityId: string, opts: { status?: string }) => {
      try {
        const id = positiveId("opportunity-id", opportunityId);
        const status = opportunityStatus(opts.status);
        const { openDatabase } = await import("./db/connection.js");
        const { setOpportunityStatus } = await import("./analysis/opportunity.js");
        const conn = await openDatabase();
        try {
          await setOpportunityStatus(conn, { opportunityId: id, status });
          console.log(`opportunity ${id} status ${status}`);
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainOpportunityError(err));
      }
    });

  opc
    .command("score")
    .argument("<opportunity-id>", "Opportunity to show or score")
    .description("Show scores, or write one human score. This command does not change status")
    .option("--dimension <key>", "authenticity, intensity, audience, payment, competition, gap, delivery, or viability")
    .option("--score <n>", "Integer from 0 to 3")
    .option("--rationale <text>", "Why this score was chosen")
    .action(async (opportunityId: string, opts: ScoreOpts) => {
      try {
        const id = positiveId("opportunity-id", opportunityId);
        const write = scoreWrite(opts);
        const { openDatabase } = await import("./db/connection.js");
        const { formatOpportunity, loadOpportunity, writeHumanScore } = await import("./analysis/opportunity.js");
        const conn = await openDatabase();
        try {
          if (write) {
            await writeHumanScore(conn, { opportunityId: id, dimension: write.dimension, score: write.score, rationale: write.rationale });
          }
          console.log(formatOpportunity(await loadOpportunity(conn, id)));
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainScoreError(err));
      }
    });

  opc
    .command("validate")
    .argument("<opportunity-id>", "Opportunity the note belongs to")
    .description("Append an interview, prototype, feedback, transaction, or note. Scores stay unchanged")
    .option("--kind <kind>", "interview, prototype, feedback, transaction, or note")
    .option("--summary <text>", "What happened, in your own words")
    .option("--happened-at <time>", "When it happened. Defaults to the current time")
    .option("--outcome <value>", "supports, weakens, or mixed. Omit when you have not judged it")
    .action(async (opportunityId: string, opts: ValidateOpts) => {
      try {
        const id = positiveId("opportunity-id", opportunityId);
        const note = validationArgs(opts);
        const { openDatabase } = await import("./db/connection.js");
        const { addValidation } = await import("./analysis/opportunity.js");
        const conn = await openDatabase();
        try {
          const validationId = await addValidation(conn, { opportunityId: id, ...note });
          console.log(`validation ${validationId} opportunity ${id} ${note.kind}`);
        } finally {
          await conn.end();
        }
      } catch (err) {
        report(explainValidateError(err));
      }
    });

  opc
    .command("ui")
    .description("Replaced by collect-ui and research-ui")
    .action(() => {
      report(new Error("opc ui 已分成两个进程：采集用 opc collect-ui，研究用 opc research-ui。"));
    });

  const collectUi = opc
    .command("collect-ui")
    .description("Serve local collection pages on 127.0.0.1")
    .option("--port <n>", "Port. Default 4173")
    .option("--cookie-source <browser>", "Browser to read cookies from (chrome, safari, firefox)", "chrome")
    .option("--chrome-profile <name>", 'Chrome profile directory name (e.g., "Profile 1")')
    .option("--platform <name>", "Force backend: 'xhs' or 'rednote'")
    .option("--global", "Force the global RedNote backend");
  collectUi.action(async (opts: UiOpts) => {
    await serveConsole("collect", opts, deps);
  });

  opc
    .command("research-ui")
    .description("Serve local research pages on 127.0.0.1. Reads stored notes and does not collect.")
    .option("--port <n>", "Port. Default 4174")
    .action(async (opts: UiOpts) => {
      await serveConsole("research", opts, deps);
    });
}

async function serveConsole(
  role: "collect" | "research",
  opts: UiOpts,
  deps: OpcDeps
): Promise<void> {
  try {
    const port = uiPort(opts.port, role === "collect" ? 4173 : 4174);
    const { openDatabase } = await import("./db/connection.js");
    const { startUiServer } = await import("./ui/server.js");
    const ui = await startUiServer(
      port,
      openDatabase,
      role === "collect"
        ? {
            getClient: async () =>
              (await deps.getClient(
                opts.cookieSource ?? "chrome",
                opts.chromeProfile,
                undefined,
                opts.global ? "rednote" : opts.platform
              )) as CollectClient,
          }
        : undefined,
      role
    );
    console.log(ui.url);
    const stop = () => {
      void ui.close().finally(() => process.exit(0));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    await new Promise(() => undefined);
  } catch (err) {
    report(explainUiError(err));
  }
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

interface DemandSuggestOpts {
  model?: boolean;
  yes?: boolean;
}

interface DemandLinkOpts {
  demand?: string;
  title?: string;
  statement?: string;
  domain?: string;
  extraction?: string[];
}

interface OpportunityNewOpts {
  demand?: string;
  title?: string;
  summary?: string;
}

interface ScoreOpts {
  dimension?: string;
  score?: string;
  rationale?: string;
}

interface ValidateOpts {
  kind?: string;
  summary?: string;
  happenedAt?: string;
  outcome?: string;
}

interface UiOpts {
  port?: string;
  cookieSource?: string;
  chromeProfile?: string;
  platform?: string;
  global?: boolean;
}

interface CommentCollectOpts {
  note?: string;
  mode?: string;
  limit?: string;
  reason?: string;
  autoExtend?: boolean;
  paceMs?: string;
  cookieSource?: string;
  chromeProfile?: string;
  cookieString?: string;
  platform?: string;
  global?: boolean;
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

function requiredNote(value: string | undefined): string {
  const noteId = value?.trim() ?? "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(noteId)) throw new Error("--note must be a note id.");
  return noteId;
}

function missingNote(noteId: string): string {
  return `Note ${noteId} is not in the database. Collect it with \`redbook opc collect --note\` first.`;
}

function commentMode(value: string): "basic" | "extended" | "deep" {
  if (value === "basic" || value === "extended" || value === "deep") return value;
  throw new Error("--mode must be basic, extended, or deep.");
}

function commentReason(
  mode: "basic" | "extended" | "deep",
  value: string | undefined
): "basic_collection" | "demand_signal" | "manual_selection" | "opportunity_research" | "retry" {
  if (mode === "basic") {
    if (value != null && value !== "basic_collection") {
      throw new Error("basic mode records basic_collection. Omit --reason.");
    }
    return "basic_collection";
  }
  if (value == null || value === "manual_selection") return "manual_selection";
  if (value === "opportunity_research") return "opportunity_research";
  throw new Error("--reason must be manual_selection or opportunity_research.");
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

function explainCommentError(err: unknown): unknown {
  return explainMissingDatabase(err, "comments");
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

function explainDemandError(err: unknown): unknown {
  return explainMissingDatabase(err, "demand");
}

function explainStatsError(err: unknown): unknown {
  return explainMissingDatabase(err, "stats");
}

function explainOpportunityError(err: unknown): unknown {
  return explainMissingDatabase(err, "opportunity");
}

function explainScoreError(err: unknown): unknown {
  return explainMissingDatabase(err, "score");
}

function explainValidateError(err: unknown): unknown {
  return explainMissingDatabase(err, "validate");
}

function explainUiError(err: unknown): unknown {
  if (typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "EADDRINUSE") {
    return new Error("That port is already in use. Pass another --port.");
  }
  return explainMissingDatabase(err, "ui");
}

function uiPort(value: string | undefined, fallback = 4173): number {
  const port = optionalInt("--port", value, 1) ?? fallback;
  if (port > 65535) throw new Error("--port must be an integer from 1 to 65535.");
  return port;
}

const SCORE_DIMENSIONS = new Set([
  "authenticity",
  "intensity",
  "audience",
  "payment",
  "competition",
  "gap",
  "delivery",
  "viability",
]);

const OPPORTUNITY_STATUS_VALUES = new Set([
  "researching",
  "validating",
  "paused",
  "dropped",
  "promising",
  "not_viable",
]);

const VALIDATION_KIND_VALUES = new Set(["interview", "prototype", "feedback", "transaction", "note"]);
const VALIDATION_OUTCOME_VALUES = new Set(["supports", "weakens", "mixed"]);

function newOpportunityArgs(opts: OpportunityNewOpts): { demandId: number; title: string; summary: string | null } {
  if (opts.demand == null) throw new Error("--demand is required.");
  if (opts.title == null) throw new Error("--title is required.");
  const title = opts.title.trim();
  if (!title) throw new Error("--title must not be empty.");
  const summary = opts.summary?.trim() ?? "";
  return {
    demandId: positiveId("--demand", opts.demand),
    title,
    summary: summary.length === 0 ? null : summary,
  };
}

function opportunityStatus(value: string | undefined): string {
  if (value == null) throw new Error("--status is required.");
  if (!OPPORTUNITY_STATUS_VALUES.has(value)) {
    throw new Error("--status must be researching, validating, paused, dropped, promising, or not_viable.");
  }
  return value;
}

function scoreWrite(opts: ScoreOpts): { dimension: string; score: number; rationale: string } | null {
  const writing = opts.dimension !== undefined || opts.score !== undefined || opts.rationale !== undefined;
  if (!writing) return null;
  if (opts.dimension === undefined || opts.score === undefined || opts.rationale === undefined) {
    throw new Error("Writing a score needs --dimension, --score, and --rationale.");
  }
  const dimension = opts.dimension.trim();
  if (!SCORE_DIMENSIONS.has(dimension)) {
    throw new Error("--dimension must be one of authenticity, intensity, audience, payment, competition, gap, delivery, viability.");
  }
  if (!/^[0-3]$/.test(opts.score)) throw new Error("--score must be an integer from 0 to 3.");
  const rationale = opts.rationale.trim();
  if (!rationale) throw new Error("--rationale must not be empty.");
  return { dimension, score: Number(opts.score), rationale };
}

function validationArgs(opts: ValidateOpts): { kind: string; summary: string; happenedAt: string | null; outcome: string | null } {
  if (opts.kind == null) throw new Error("--kind is required.");
  if (!VALIDATION_KIND_VALUES.has(opts.kind)) {
    throw new Error("--kind must be interview, prototype, feedback, transaction, or note.");
  }
  if (opts.summary == null) throw new Error("--summary is required.");
  const summary = opts.summary.trim();
  if (!summary) throw new Error("--summary must not be empty.");
  if (opts.outcome != null && !VALIDATION_OUTCOME_VALUES.has(opts.outcome)) {
    throw new Error("--outcome must be supports, weakens, or mixed.");
  }
  const happenedAt = opts.happenedAt?.trim() ?? "";
  if (opts.happenedAt != null && happenedAt.length === 0) throw new Error("--happened-at must not be empty.");
  return { kind: opts.kind, summary, happenedAt: happenedAt.length === 0 ? null : happenedAt, outcome: opts.outcome ?? null };
}

function demandTarget(opts: DemandLinkOpts): { demandId?: number; title?: string } {
  const hasDemand = opts.demand != null;
  const hasTitle = opts.title != null;
  if (hasDemand === hasTitle) throw new Error("Pass exactly one of --demand or --title.");
  if ((opts.statement != null || opts.domain != null) && !hasTitle) {
    throw new Error("--statement and --domain apply when creating a demand with --title.");
  }
  if (hasDemand) return { demandId: positiveId("--demand", opts.demand ?? "") };
  return { title: opts.title };
}

function extractionIdList(values: string[] | undefined): number[] {
  const ids = (values ?? []).map((value) => positiveId("--extraction", value.trim()));
  if (ids.length === 0) throw new Error("Pass at least one --extraction.");
  return [...new Set(ids)];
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
