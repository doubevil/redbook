import { homedir } from "node:os";
import { join } from "node:path";

/** Backup SQL and JSONL exports. The MySQL data files themselves are not stored here. */
export function opcDataDir(): string {
  const override = process.env.OPC_DATA_DIR;
  if (override && override.trim()) return override;
  return join(homedir(), ".redbook", "opc");
}

export function backupDir(): string {
  return join(opcDataDir(), "backups");
}
