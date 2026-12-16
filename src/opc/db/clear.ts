import type { Connection, RowDataPacket } from "mysql2/promise";

interface TableNameRow extends RowDataPacket {
  name: string;
}

interface CountRow extends RowDataPacket {
  n: number;
}

const ANALYSIS_TABLES = [
  "validations",
  "opportunity_scores",
  "opportunities",
  "merge_suggestion_members",
  "merge_suggestions",
  "candidate_extractions",
  "demand_candidates",
  "demand_signals",
  "demand_evidence",
  "demands",
  "extraction_reviews",
  "extractions",
  "analysis_runs",
] as const;

const COLLECT_TABLES = [
  "comment_collection_runs",
  "comment_collections",
  "comments",
  "note_sources",
  "note_metrics",
  "notes",
  "authors",
  "collect_events",
  "collect_tasks",
  "collect_batches",
  "topics",
  "keywords",
] as const;

const REFERENCE_TABLES = ["extractions", "demand_candidates"] as const;

export class CollectInUseError extends Error {
  constructor() {
    super("研究里还有引用这些笔记的抽取。先清空研究数据，再清空采集。");
    this.name = "CollectInUseError";
  }
}

/** Delete analysis rows. Notes, comments, and search records stay. */
export async function clearAnalysisData(conn: Connection): Promise<void> {
  await truncatePresent(conn, ANALYSIS_TABLES);
}

/** Delete collected rows. Refuses while analysis rows still point at them. */
export async function clearCollectData(conn: Connection): Promise<void> {
  if (await collectIsReferenced(conn)) throw new CollectInUseError();
  await truncatePresent(conn, COLLECT_TABLES);
}

async function collectIsReferenced(conn: Connection): Promise<boolean> {
  const present = await tableNames(conn);
  for (const name of REFERENCE_TABLES) {
    if (!present.has(name)) continue;
    const [rows] = await conn.query<CountRow[]>(`SELECT COUNT(*) AS n FROM \`${name}\``);
    if (Number(rows[0]?.n ?? 0) > 0) return true;
  }
  return false;
}

async function truncatePresent(conn: Connection, names: readonly string[]): Promise<void> {
  const present = await tableNames(conn);
  const tables = names.filter((name) => present.has(name));
  if (tables.length === 0) return;
  await conn.query("SET FOREIGN_KEY_CHECKS = 0");
  try {
    for (const table of tables) {
      await conn.query(`TRUNCATE TABLE \`${table}\``);
    }
  } finally {
    await conn.query("SET FOREIGN_KEY_CHECKS = 1");
  }
}

async function tableNames(conn: Connection): Promise<Set<string>> {
  const [rows] = await conn.query<TableNameRow[]>(
    `SELECT table_name AS name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'`
  );
  return new Set(
    rows
      .map((row) => row.name)
      .filter((name) => name !== "schema_migrations" && name !== "data_migrations" && /^[A-Za-z0-9_]+$/.test(name))
  );
}
