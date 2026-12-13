import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RowDataPacket } from "mysql2/promise";
import { openDatabase, readMysqlConfig, type MysqlConfig } from "./db/connection.js";
import { backupDir } from "./paths.js";

const EXPORTS: Array<{ file: string; table: string; omit: string[] }> = [
  { file: "notes.jsonl", table: "notes", omit: ["xsec_token", "raw_json"] },
  { file: "comments.jsonl", table: "comments", omit: ["raw_json"] },
  { file: "note_metrics.jsonl", table: "note_metrics", omit: [] },
  { file: "note_sources.jsonl", table: "note_sources", omit: [] },
  { file: "extractions.jsonl", table: "extractions", omit: [] },
  { file: "demands.jsonl", table: "demands", omit: [] },
  { file: "opportunities.jsonl", table: "opportunities", omit: [] },
  { file: "scores.jsonl", table: "opportunity_scores", omit: [] },
  { file: "validations.jsonl", table: "validations", omit: [] },
];

export async function exportDatabase(
  outDir: string,
  options: { full?: boolean; config?: MysqlConfig } = {}
): Promise<string[]> {
  mkdirSync(outDir, { recursive: true });
  const config = options.config ?? readMysqlConfig();
  const conn = await openDatabase(config);
  const written: string[] = [];
  try {
    for (const spec of EXPORTS) {
      const [rows] = await conn.query<RowDataPacket[]>(`SELECT * FROM \`${spec.table}\``);
      const omit = options.full ? [] : spec.omit;
      const lines = rows.map((row) => JSON.stringify(publicRow(row, omit)));
      const path = join(outDir, spec.file);
      writeFileSync(path, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
      written.push(path);
    }
    return written;
  } finally {
    await conn.end();
  }
}

function publicRow(row: RowDataPacket, omit: string[]): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (omit.includes(key)) continue;
    copy[key] = value;
  }
  return copy;
}

export async function backupDatabase(config: MysqlConfig = readMysqlConfig()): Promise<string> {
  mkdirSync(backupDir(), { recursive: true });
  const path = join(backupDir(), `demand-${backupStamp(new Date())}.sql`);
  try {
    await runMysqlTool("mysqldump", config, [
      "--single-transaction",
      "--skip-routines",
      "--no-tablespaces",
      "--set-gtid-purged=OFF",
      "--default-character-set=utf8mb4",
      `--result-file=${path}`,
      config.database,
    ]);
  } catch (err) {
    rmSync(path, { force: true });
    throw err;
  }
  chmodSync(path, 0o600);
  return path;
}

export async function restoreDatabase(sqlPath: string, config: MysqlConfig = readMysqlConfig()): Promise<void> {
  const sql = readFileSync(sqlPath);
  await runMysqlTool("mysql", config, ["--binary-mode", "--default-character-set=utf8mb4", config.database], sql);
}

async function runMysqlTool(
  name: "mysql" | "mysqldump",
  config: MysqlConfig,
  args: string[],
  input?: Buffer
): Promise<void> {
  const defaults = writeClientDefaults(config);
  try {
    execFileSync(findClientBinary(name), [`--defaults-extra-file=${defaults.file}`, ...args], {
      input,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = stderrOf(err);
    throw new Error(
      `${name} failed. The MySQL client tools must be installed, and ${config.user} must be allowed to read ${config.database}. ${stderr}`.trim()
    );
  } finally {
    rmSync(defaults.dir, { recursive: true, force: true });
  }
}

function writeClientDefaults(config: MysqlConfig): { dir: string; file: string } {
  for (const [label, value] of [
    ["OPC_MYSQL_USER", config.user],
    ["OPC_MYSQL_PASSWORD", config.password],
    ["OPC_MYSQL_HOST", config.host],
  ] as const) {
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`${label} contains a newline and cannot be passed to the MySQL client.`);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "opc-mysql-"));
  const file = join(dir, "client.cnf");
  const body = [
    "[client]",
    `host=${quoteCnf(config.host)}`,
    `port=${config.port}`,
    `user=${quoteCnf(config.user)}`,
    `password=${quoteCnf(config.password)}`,
    "",
  ].join("\n");
  writeFileSync(file, body, { mode: 0o600 });
  chmodSync(file, 0o600);
  return { dir, file };
}

function quoteCnf(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function findClientBinary(name: "mysql" | "mysqldump"): string {
  const override = name === "mysqldump" ? process.env.OPC_MYSQLDUMP : process.env.OPC_MYSQL_BIN;
  if (override) {
    if (!existsSync(override)) throw new Error(`${name} was not found at ${override}.`);
    return override;
  }
  const candidates = [
    `/usr/local/mysql/bin/${name}`,
    `/opt/homebrew/opt/mysql/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

function backupStamp(now: Date): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
}

function stderrOf(err: unknown): string {
  if (typeof err === "object" && err !== null && "stderr" in err) {
    const stderr = (err as { stderr?: Buffer | string }).stderr;
    if (typeof stderr === "string") return stderr.trim();
    if (stderr) return stderr.toString("utf-8").trim();
  }
  return err instanceof Error ? err.message : String(err);
}
