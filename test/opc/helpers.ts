import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertTestDatabase,
  connectServer,
  readMysqlConfig,
  TEST_DATABASE,
  type MysqlConfig,
} from "../../src/opc/db/connection.js";
import { initDatabase } from "../../src/opc/db/migrate.js";
import { ensureTestMysql } from "./test-mysql.js";

export function configureTestEnv(): { dataDir: string } {
  process.env.OPC_MYSQL_DATABASE = TEST_DATABASE;
  process.env.OPC_MYSQL_HOST = process.env.OPC_MYSQL_HOST || "127.0.0.1";
  if (!process.env.OPC_MYSQL_USER) process.env.OPC_MYSQL_USER = "root";
  const dataDir = mkdtempSync(join(tmpdir(), "opc-phase1-"));
  process.env.OPC_DATA_DIR = dataDir;
  return { dataDir };
}

export async function resetTestDatabase(): Promise<MysqlConfig> {
  await ensureTestMysql();
  const config = readMysqlConfig();
  assertTestDatabase(config.database);
  const server = await connectServer(config);
  try {
    await server.query("DROP DATABASE IF EXISTS `opc_demand_test`");
  } finally {
    await server.end();
  }
  await initDatabase(config);
  return config;
}

export function errnoOf(err: unknown): number | undefined {
  if (typeof err === "object" && err !== null && "errno" in err) {
    const errno = (err as { errno?: unknown }).errno;
    return typeof errno === "number" ? errno : undefined;
  }
  return undefined;
}
