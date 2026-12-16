import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Fill unset environment variables from a project `.env` file.
 * Variables already set in the process are left unchanged.
 * A missing file is ignored.
 */
export function loadLocalEnv(packageRoot: string, env: NodeJS.ProcessEnv = process.env): void {
  const path = join(packageRoot, ".env");
  if (!existsSync(path)) return;
  applyEnvText(readFileSync(path, "utf8"), env);
}

/** Parse KEY=value lines. Comments and blank lines are ignored. */
export function applyEnvText(text: string, env: NodeJS.ProcessEnv): void {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (const line of body.split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (!parsed) continue;
    const [key, value] = parsed;
    if (env[key] === undefined) env[key] = value;
  }
}

function parseEnvLine(line: string): [string, string] | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const raw = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
  const eq = raw.indexOf("=");
  if (eq <= 0) return null;
  const key = raw.slice(0, eq).trim();
  if (!KEY.test(key)) return null;
  return [key, unquote(raw.slice(eq + 1).trim())];
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote)) {
      return value.slice(1, -1);
    }
  }
  const comment = value.indexOf(" #");
  return comment === -1 ? value : value.slice(0, comment).trim();
}
