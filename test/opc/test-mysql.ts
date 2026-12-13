import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { connectServer, readMysqlConfig, type MysqlConfig } from "../../src/opc/db/connection.js";

const MYSQLD_CANDIDATES = [
  "/usr/local/mysql/bin/mysqld",
  "/opt/homebrew/opt/mysql/bin/mysqld",
  "/opt/homebrew/bin/mysqld",
  "/usr/local/bin/mysqld",
];

let starting: Promise<void> | null = null;
let stopServer: (() => void) | null = null;

/**
 * Use OPC_MYSQL_* when that server accepts a login.
 * The default root account on port 3306 often rejects an empty password, so tests
 * then start a private server on 127.0.0.1 and remove it when the process exits.
 */
export function ensureTestMysql(): Promise<void> {
  starting ??= prepare();
  return starting;
}

async function prepare(): Promise<void> {
  const existing = await probe();
  if (!existing) return;
  if (!isDefaultLogin()) throw existing;

  const mysqld = findMysqld();
  if (!mysqld) {
    throw new Error(`${existing.message} A private test server was not started because mysqld was not found.`);
  }

  try {
    await startPrivate(mysqld);
  } catch (err) {
    stopServer?.();
    throw err;
  }

  const again = await probe();
  if (again) {
    stopServer?.();
    throw again;
  }
}

function isDefaultLogin(): boolean {
  const host = process.env.OPC_MYSQL_HOST || "127.0.0.1";
  const port = process.env.OPC_MYSQL_PORT || "3306";
  const user = process.env.OPC_MYSQL_USER || "root";
  const password = process.env.OPC_MYSQL_PASSWORD ?? "123QwE123";
  return (host === "127.0.0.1" || host === "localhost") && port === "3306" && user === "root" && password === "";
}

function findMysqld(): string | null {
  const override = process.env.OPC_MYSQLD?.trim();
  if (override) {
    if (!existsSync(override)) throw new Error(`mysqld was not found at ${override}.`);
    return override;
  }
  return MYSQLD_CANDIDATES.find((candidate) => existsSync(candidate)) ?? null;
}

async function startPrivate(mysqld: string): Promise<void> {
  const basedir = dirname(dirname(mysqld));
  const datadir = mkdtempSync(join(tmpdir(), "opc-test-mysql-"));
  const port = await freePort();
  const initialized = spawnSync(
    mysqld,
    ["--no-defaults", "--initialize-insecure", `--datadir=${datadir}`, `--basedir=${basedir}`],
    { encoding: "utf8" }
  );
  if (initialized.status !== 0) {
    rmSync(datadir, { recursive: true, force: true });
    const detail = `${initialized.stderr || ""}${initialized.stdout || ""}`.trim();
    throw new Error(`mysqld --initialize-insecure failed.${detail ? ` ${detail}` : ""}`);
  }

  const logPath = join(datadir, "server.log");
  const logFd = openSync(logPath, "a");
  const child = spawn(
    mysqld,
    [
      "--no-defaults",
      `--datadir=${datadir}`,
      `--basedir=${basedir}`,
      "--bind-address=127.0.0.1",
      `--port=${String(port)}`,
      `--socket=${join(datadir, "mysql.sock")}`,
      `--pid-file=${join(datadir, "mysql.pid")}`,
      "--mysqlx=0",
    ],
    { stdio: ["ignore", logFd, logFd] }
  );
  closeSync(logFd);
  child.unref();

  const stop = stopOf(child, datadir);
  stopServer = stop;
  process.on("exit", stop);

  try {
    await waitUntilReady({
      host: "127.0.0.1",
      port,
      user: "root",
      password: "",
      database: "mysql",
    });
  } catch (err) {
    const log = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-1500).trim() : "";
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Private MySQL on 127.0.0.1:${port} did not accept connections. ${message}${log ? ` ${log}` : ""}`);
  }

  process.env.OPC_MYSQL_HOST = "127.0.0.1";
  process.env.OPC_MYSQL_PORT = String(port);
  process.env.OPC_MYSQL_USER = "root";
  process.env.OPC_MYSQL_PASSWORD = "";
}

function stopOf(child: ChildProcess, datadir: string): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (child.pid) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // The server has already exited.
      }
    }
    try {
      rmSync(datadir, { recursive: true, force: true });
    } catch {
      // The data directory is temporary.
    }
  };
}

async function waitUntilReady(config: MysqlConfig): Promise<void> {
  const deadline = Date.now() + 20_000;
  let last: unknown;
  while (Date.now() < deadline) {
    const failure = await probe(config);
    if (!failure) return;
    last = failure;
    await delay(200);
  }
  throw last instanceof Error ? last : new Error("MySQL did not become ready.");
}

async function probe(config: MysqlConfig = readMysqlConfig()): Promise<Error | null> {
  try {
    const conn = await connectServer(config);
    await conn.end();
    return null;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
