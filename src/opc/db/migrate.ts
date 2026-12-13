import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Connection, RowDataPacket } from "mysql2/promise";
import {
  assertMysqlVersion,
  connectServer,
  openDatabase,
  readMysqlConfig,
  serverVersion,
  type MysqlConfig,
} from "./connection.js";

export const SCHEMA_VERSION = 1;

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
  if (current !== null) {
    throw new Error(
      `Database schema version is ${current}, but this tool only applies version ${SCHEMA_VERSION}.`
    );
  }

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

  await conn.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)", [
    SCHEMA_VERSION,
    new Date().toISOString(),
  ]);
  return true;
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
