import mysql, { type Connection, type RowDataPacket } from "mysql2/promise";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
export const RESEARCH_DATABASE = "opc_demand";
export const TEST_DATABASE = "opc_demand_test";

export interface MysqlConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

export function readMysqlConfig(env: NodeJS.ProcessEnv = process.env): MysqlConfig {
  const host = (env.OPC_MYSQL_HOST || "127.0.0.1").trim();
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `OPC_MYSQL_HOST must be local (127.0.0.1, localhost, or ::1). Refusing "${host}".`
    );
  }

  const user = env.OPC_MYSQL_USER?.trim() ?? "";
  if (!user) {
    throw new Error(
      "OPC_MYSQL_USER is required. Use a MySQL account that can create and use the OPC database. The password belongs in OPC_MYSQL_PASSWORD and is not stored by this tool."
    );
  }

  const port = Number(env.OPC_MYSQL_PORT || "3306");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("OPC_MYSQL_PORT must be an integer from 1 to 65535.");
  }

  const database = (env.OPC_MYSQL_DATABASE || RESEARCH_DATABASE).trim();
  assertDatabaseName(database);

  return {
    host,
    port,
    user,
    password: env.OPC_MYSQL_PASSWORD ?? "",
    database,
  };
}

export function assertDatabaseName(name: string): void {
  if (!/^[A-Za-z0-9_]+$/.test(name)) {
    throw new Error(
      `Database name must contain only letters, numbers, and underscores. Got "${name}".`
    );
  }
}

/** Tests may drop and recreate only this database. */
export function assertTestDatabase(name: string): void {
  if (name !== TEST_DATABASE) {
    throw new Error(
      `Refusing to reset database "${name}". Tests may only reset ${TEST_DATABASE}.`
    );
  }
}

export function assertMysqlVersion(version: string): void {
  if (/mariadb/i.test(version)) {
    throw new Error(`MariaDB is not supported (${version}). Use MySQL 8.0.16 or newer.`);
  }
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) {
    throw new Error(`Unrecognized MySQL version "${version}". MySQL 8.0.16 or newer is required.`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const ok = major > 8 || (major === 8 && (minor > 0 || patch >= 16));
  if (!ok) {
    throw new Error(`MySQL 8.0.16 or newer is required so CHECK constraints are enforced. This server is ${version}.`);
  }
}

export async function connectServer(config: MysqlConfig = readMysqlConfig()): Promise<Connection> {
  try {
    return await mysql.createConnection({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      charset: "utf8mb4",
      dateStrings: true,
    });
  } catch (err) {
    throw explainConnectError(err, config);
  }
}

export async function openDatabase(config: MysqlConfig = readMysqlConfig()): Promise<Connection> {
  try {
    return await mysql.createConnection({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      charset: "utf8mb4",
      dateStrings: true,
    });
  } catch (err) {
    throw explainConnectError(err, config);
  }
}

export async function serverVersion(conn: Connection): Promise<string> {
  const [rows] = await conn.query<RowDataPacket[]>("SELECT VERSION() AS version");
  return String(rows[0]?.version ?? "");
}

function explainConnectError(err: unknown, config: MysqlConfig): Error {
  const message = err instanceof Error ? err.message : String(err);
  const where = `${config.user}@${config.host}:${config.port}`;
  if (/ECONNREFUSED/i.test(message)) {
    return new Error(`Cannot reach MySQL at ${config.host}:${config.port}. Start the local MySQL server and retry.`);
  }
  if (/Access denied/i.test(message)) {
    return new Error(
      `MySQL refused login for ${where}. Check OPC_MYSQL_USER and OPC_MYSQL_PASSWORD. The password is not stored by this tool.`
    );
  }
  return new Error(`MySQL connection failed (${where}): ${message}`);
}
