import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Connection, RowDataPacket } from "mysql2/promise";
import { reconcileCandidates } from "../analysis/candidates.js";
import {
  assertMysqlVersion,
  connectServer,
  openDatabase,
  readMysqlConfig,
  serverVersion,
  type MysqlConfig,
} from "./connection.js";

export const SCHEMA_VERSION = 3;

export interface InitResult {
  database: string;
  version: number;
  applied: boolean;
}

export async function initDatabase(config: MysqlConfig = readMysqlConfig()): Promise<InitResult> {
  const server = await connectServer(config);
  try {
    assertMysqlVersion(await serverVersion(server));
    try {
      await server.query(
        `CREATE DATABASE IF NOT EXISTS \`${config.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Could not create database ${config.database}. Create it manually with utf8mb4 / utf8mb4_0900_ai_ci, then run init again. ${message}`
      );
    }
  } finally {
    await server.end();
  }

  const conn = await openDatabase(config);
  try {
    await assertDatabaseCollation(conn, config.database);
    const applied = await applySchema(conn);
    return { database: config.database, version: SCHEMA_VERSION, applied };
  } finally {
    await conn.end();
  }
}

async function assertDatabaseCollation(conn: Connection, database: string): Promise<void> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT DEFAULT_CHARACTER_SET_NAME AS charset_name, DEFAULT_COLLATION_NAME AS collation_name
     FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
    [database]
  );
  const charset = String(rows[0]?.charset_name ?? "");
  const collation = String(rows[0]?.collation_name ?? "");
  if (charset !== "utf8mb4" || collation !== "utf8mb4_0900_ai_ci") {
    throw new Error(
      `Database ${database} uses ${charset || "unknown"} / ${collation || "unknown"}. It must be utf8mb4 / utf8mb4_0900_ai_ci. Init will not change an existing database's collation.`
    );
  }
}

async function applySchema(conn: Connection): Promise<boolean> {
  const current = await currentSchemaVersion(conn);
  if (current === SCHEMA_VERSION) return false;
  if (current === null) {
    const statements = splitSql(readFileSync(schemaPath(), "utf-8"));
    try {
      for (const statement of statements) {
        await conn.query(statement);
      }
    } catch (err) {
      if (errnoOf(err) === 1050) {
        throw new Error(
          "Tables already exist, but schema version 1 is not recorded. Drop this database or repair it manually, then run init again."
        );
      }
      throw err;
    }
    await recordVersion(conn, SCHEMA_VERSION);
    await reconcileCandidates(conn);
    return true;
  }
  if (current === 1 || current === 2) {
    if (current === 1) await upgradeCommentCollection(conn);
    await upgradeDemandHarvest(conn);
    await recordVersion(conn, SCHEMA_VERSION);
    return true;
  }
  throw new Error(
    `Database schema version is ${current}, but this tool only applies version ${SCHEMA_VERSION}.`
  );
}

async function recordVersion(conn: Connection, version: number): Promise<void> {
  await conn.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [
    version,
    new Date().toISOString(),
  ]);
}

const BACKUP_TABLES = ["notes", "comments", "extractions", "extraction_reviews", "analysis_runs", "demands", "demand_evidence"] as const;

/** Version 2 databases gain candidate review. Existing extraction rows stay byte-for-byte. */
export async function upgradeDemandHarvest(conn: Connection): Promise<void> {
  for (const table of BACKUP_TABLES) await backupTable(conn, table);
  await createHarvestTables(conn);
  await addDemandColumns(conn);
  await reconcileCandidates(conn);
}

async function backupTable(conn: Connection, table: string): Promise<void> {
  const backup = `${table}_backup_v3`;
  await conn.query(`CREATE TABLE IF NOT EXISTS \`${backup}\` LIKE \`${table}\``);
  const [rows] = await conn.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM \`${backup}\``);
  if (Number(rows[0]?.n ?? 0) > 0) return;
  await conn.query(`INSERT INTO \`${backup}\` SELECT * FROM \`${table}\``);
}

async function createHarvestTables(conn: Connection): Promise<void> {
  await conn.query(`CREATE TABLE IF NOT EXISTS demand_signals (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    extraction_id INT NOT NULL,
    origin VARCHAR(16) NOT NULL CHECK (origin IN ('rule', 'ai')),
    kind VARCHAR(32) NOT NULL
      CHECK (kind IN ('pain', 'help', 'solution_search', 'payment', 'purchase_intent', 'seeking_free', 'failure')),
    detail VARCHAR(32) CHECK (detail IS NULL OR detail IN ('inquiry', 'intent')),
    quote TEXT,
    created_at VARCHAR(32) NOT NULL,
    signal_key VARCHAR(96) GENERATED ALWAYS AS (CONCAT(extraction_id, ':', kind, ':', IFNULL(detail, ''))) STORED,
    UNIQUE KEY demand_signals_key (signal_key),
    CONSTRAINT fk_demand_signals_extraction FOREIGN KEY (extraction_id) REFERENCES extractions (id)
  )`);
  await conn.query(`CREATE TABLE IF NOT EXISTS demand_candidates (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    source_kind VARCHAR(16) NOT NULL CHECK (source_kind IN ('note', 'comment')),
    note_pk INT NOT NULL,
    comment_pk INT,
    source_key VARCHAR(80) NOT NULL,
    evidence_role VARCHAR(16) NOT NULL CHECK (evidence_role IN ('author_voice', 'commenter', 'reply')),
    author_expression VARCHAR(32)
      CHECK (author_expression IS NULL OR author_expression IN ('unclassified', 'genuine_problem', 'experience_share', 'marketing', 'promotion')),
    target_user TEXT,
    scenario TEXT,
    problem TEXT,
    desired_outcome TEXT,
    current_solution TEXT,
    solution_gap TEXT,
    extraction_confidence VARCHAR(16)
      CHECK (extraction_confidence IS NULL OR extraction_confidence IN ('low', 'medium', 'high')),
    ai_problem TEXT,
    ai_demand_judgment VARCHAR(32)
      CHECK (ai_demand_judgment IS NULL OR ai_demand_judgment IN ('not_a_demand', 'unconfirmed', 'confirmed', 'rejected')),
    rule_judgment VARCHAR(32)
      CHECK (rule_judgment IS NULL OR rule_judgment IN ('not_a_demand', 'unconfirmed', 'none')),
    strength VARCHAR(16) NOT NULL CHECK (strength IN ('clear', 'possible', 'weak', 'none')),
    review_status VARCHAR(32) NOT NULL DEFAULT 'pending'
      CHECK (review_status IN ('pending', 'deferred', 'rejected', 'promoted')),
    promoted_demand_id INT,
    created_at VARCHAR(32) NOT NULL,
    updated_at VARCHAR(32) NOT NULL,
    UNIQUE KEY demand_candidates_source (source_key),
    CONSTRAINT fk_demand_candidates_note FOREIGN KEY (note_pk) REFERENCES notes (id),
    CONSTRAINT fk_demand_candidates_comment FOREIGN KEY (comment_pk) REFERENCES comments (id),
    CONSTRAINT fk_demand_candidates_demand FOREIGN KEY (promoted_demand_id) REFERENCES demands (id),
    CHECK ((source_kind = 'note' AND comment_pk IS NULL) OR (source_kind = 'comment' AND comment_pk IS NOT NULL))
  )`);
  await conn.query(`CREATE TABLE IF NOT EXISTS candidate_extractions (
    candidate_id INT NOT NULL,
    extraction_id INT NOT NULL,
    judgment_role VARCHAR(16) NOT NULL CHECK (judgment_role IN ('rule', 'ai')),
    created_at VARCHAR(32) NOT NULL,
    PRIMARY KEY (candidate_id, extraction_id),
    CONSTRAINT fk_candidate_extractions_candidate FOREIGN KEY (candidate_id) REFERENCES demand_candidates (id),
    CONSTRAINT fk_candidate_extractions_extraction FOREIGN KEY (extraction_id) REFERENCES extractions (id)
  )`);
  await conn.query(`CREATE TABLE IF NOT EXISTS merge_suggestions (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    run_id INT NOT NULL,
    recommendation VARCHAR(16) NOT NULL CHECK (recommendation IN ('merge', 'separate')),
    status VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'deferred')),
    statement TEXT,
    target_user TEXT,
    scenario TEXT,
    desired_outcome TEXT,
    similarities TEXT,
    disagreements TEXT,
    reason TEXT,
    not_merge_reason TEXT,
    confidence VARCHAR(16) CHECK (confidence IS NULL OR confidence IN ('low', 'medium', 'high')),
    accepted_demand_id INT,
    created_at VARCHAR(32) NOT NULL,
    updated_at VARCHAR(32) NOT NULL,
    CONSTRAINT fk_merge_suggestions_run FOREIGN KEY (run_id) REFERENCES analysis_runs (id),
    CONSTRAINT fk_merge_suggestions_demand FOREIGN KEY (accepted_demand_id) REFERENCES demands (id)
  )`);
  await conn.query(`CREATE TABLE IF NOT EXISTS merge_suggestion_members (
    suggestion_id INT NOT NULL,
    extraction_id INT NOT NULL,
    created_at VARCHAR(32) NOT NULL,
    PRIMARY KEY (suggestion_id, extraction_id),
    CONSTRAINT fk_merge_members_suggestion FOREIGN KEY (suggestion_id) REFERENCES merge_suggestions (id),
    CONSTRAINT fk_merge_members_extraction FOREIGN KEY (extraction_id) REFERENCES extractions (id)
  )`);
  await conn.query(`CREATE TABLE IF NOT EXISTS data_migrations (
    name VARCHAR(64) PRIMARY KEY,
    applied_at VARCHAR(32) NOT NULL
  )`);
  const [indexes] = await conn.query<RowDataPacket[]>(
    `SELECT INDEX_NAME AS name FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'demand_candidates' AND INDEX_NAME = 'demand_candidates_role'`
  );
  if (indexes.length === 0) {
    await conn.query("CREATE INDEX demand_candidates_role ON demand_candidates (evidence_role, strength, review_status)");
  }
}

async function addDemandColumns(conn: Connection): Promise<void> {
  await addColumn(conn, "demands", "target_user", "TEXT");
  await addColumn(conn, "demands", "scenario", "TEXT");
  await addColumn(conn, "demands", "problem", "TEXT");
  await addColumn(conn, "demands", "desired_outcome", "TEXT");
  await addColumn(conn, "demands", "current_solution", "TEXT");
  await addColumn(conn, "demands", "solution_gap", "TEXT");
  await addColumn(
    conn,
    "demands",
    "research_status",
    "VARCHAR(32) NOT NULL DEFAULT 'pending' CHECK (research_status IN ('pending', 'researching', 'pending_validation', 'validated', 'rejected'))"
  );
  await addColumn(conn, "demands", "last_researched_at", "VARCHAR(32)");
}

async function addColumn(conn: Connection, table: string, column: string, definition: string): Promise<void> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  if (Number(rows[0]?.n ?? 0) > 0) return;
  await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
}

/** Version 1 databases gain per-note comment collection state. Existing rows stay. */
export async function upgradeCommentCollection(conn: Connection): Promise<void> {
  await conn.query(`CREATE TABLE IF NOT EXISTS comment_collections (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    note_id INT NOT NULL,
    collection_mode VARCHAR(16) NOT NULL
      CHECK (collection_mode IN ('basic', 'extended', 'deep')),
    collection_status VARCHAR(16) NOT NULL
      CHECK (collection_status IN ('not_started', 'partial', 'completed', 'failed', 'interrupted')),
    collected_count INTEGER NOT NULL DEFAULT 0,
    available_count INTEGER,
    collection_reason VARCHAR(32) NOT NULL
      CHECK (collection_reason IN ('basic_collection', 'demand_signal', 'manual_selection', 'opportunity_research', 'retry')),
    last_collection_at VARCHAR(32),
    last_cursor TEXT,
    has_more TINYINT CHECK (has_more IS NULL OR has_more IN (0, 1)),
    error_message TEXT,
    rule_version VARCHAR(64) NOT NULL,
    suggest_extended TINYINT NOT NULL DEFAULT 0 CHECK (suggest_extended IN (0, 1)),
    suggest_reason TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at VARCHAR(32) NOT NULL,
    updated_at VARCHAR(32) NOT NULL,
    UNIQUE (note_id),
    CONSTRAINT fk_comment_collections_note FOREIGN KEY (note_id) REFERENCES notes (id)
  )`);
  await conn.query(`CREATE TABLE IF NOT EXISTS comment_collection_runs (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    note_id INT NOT NULL,
    batch_id INT,
    task_id INT,
    collection_mode VARCHAR(16) NOT NULL
      CHECK (collection_mode IN ('basic', 'extended', 'deep')),
    collection_reason VARCHAR(32) NOT NULL
      CHECK (collection_reason IN ('basic_collection', 'demand_signal', 'manual_selection', 'opportunity_research', 'retry')),
    collection_status VARCHAR(16) NOT NULL
      CHECK (collection_status IN ('not_started', 'partial', 'completed', 'failed', 'interrupted')),
    collected_count INTEGER NOT NULL DEFAULT 0,
    new_count INTEGER NOT NULL DEFAULT 0,
    available_count INTEGER,
    pages_fetched INTEGER NOT NULL DEFAULT 0,
    reply_pages INTEGER NOT NULL DEFAULT 0,
    elapsed_ms INTEGER,
    last_cursor TEXT,
    has_more TINYINT CHECK (has_more IS NULL OR has_more IN (0, 1)),
    error_message TEXT,
    rule_version VARCHAR(64) NOT NULL,
    suggest_extended TINYINT NOT NULL DEFAULT 0 CHECK (suggest_extended IN (0, 1)),
    suggest_reason TEXT,
    started_at VARCHAR(32) NOT NULL,
    finished_at VARCHAR(32),
    CONSTRAINT fk_comment_collection_runs_note FOREIGN KEY (note_id) REFERENCES notes (id),
    CONSTRAINT fk_comment_collection_runs_batch FOREIGN KEY (batch_id) REFERENCES collect_batches (id),
    CONSTRAINT fk_comment_collection_runs_task FOREIGN KEY (task_id) REFERENCES collect_tasks (id)
  )`);
  const [indexes] = await conn.query<RowDataPacket[]>(
    `SELECT INDEX_NAME AS name FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'comment_collection_runs' AND INDEX_NAME = 'comment_collection_runs_note'`
  );
  if (indexes.length === 0) {
    await conn.query(
      "CREATE INDEX comment_collection_runs_note ON comment_collection_runs (note_id, started_at)"
    );
  }
  await widenCommentTaskKind(conn);
}

async function widenCommentTaskKind(conn: Connection): Promise<void> {
  const [checks] = await conn.query<RowDataPacket[]>(
    `SELECT tc.CONSTRAINT_NAME AS name, cc.CHECK_CLAUSE AS clause
     FROM information_schema.TABLE_CONSTRAINTS tc
     JOIN information_schema.CHECK_CONSTRAINTS cc
       ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
     WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = 'collect_tasks' AND tc.CONSTRAINT_TYPE = 'CHECK'`
  );
  const kindCheck = checks.find((row) => String(row.clause ?? "").includes("keyword_search"));
  if (!kindCheck) return;
  if (String(kindCheck.clause).includes("comments")) return;
  const name = String(kindCheck.name).replaceAll("`", "");
  await conn.query(`ALTER TABLE collect_tasks DROP CHECK \`${name}\``);
  await conn.query(
    `ALTER TABLE collect_tasks ADD CONSTRAINT collect_tasks_kind_chk
     CHECK (kind IN ('keyword_search', 'topic_name', 'note', 'author', 'comments'))`
  );
}

async function currentSchemaVersion(conn: Connection): Promise<number | null> {
  try {
    const [rows] = await conn.query<RowDataPacket[]>(
      "SELECT MAX(version) AS version FROM schema_migrations"
    );
    const value = rows[0]?.version;
    if (value === null || value === undefined) return null;
    return Number(value);
  } catch (err) {
    if (errnoOf(err) === 1146) return null;
    throw err;
  }
}

export function schemaPath(): string {
  const beside = fileURLToPath(new URL("./schema.sql", import.meta.url));
  if (existsSync(beside)) return beside;

  let dir = dirname(beside);
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, "src", "opc", "db", "schema.sql");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  throw new Error(
    `schema.sql was not found beside ${beside}. Build the project so the SQL file is copied next to the compiled module.`
  );
}

export function splitSql(sql: string): string[] {
  return sql
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function errnoOf(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null && "errno" in err) {
    const errno = (err as { errno?: unknown }).errno;
    if (typeof errno === "number") return errno;
  }
  return undefined;
}
