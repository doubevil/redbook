import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { RowDataPacket } from "mysql2/promise";
import { openDatabase } from "../../src/opc/db/connection.js";
import { backupDatabase, exportDatabase, restoreDatabase } from "../../src/opc/export.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("export and backup", { concurrency: 1 }, () => {
  before(async () => {
    await resetTestDatabase();
  });

  test("exports an empty database to JSONL without cookie paths", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "opc-export-empty-"));
    try {
      const files = await exportDatabase(outDir);
      assert.equal(files.length, 9);
      const combined = files.map((file) => readFileSync(file, "utf-8")).join("");
      assert.equal(combined, "");
      assert.equal(combined.includes("cookies.json"), false);
      assert.equal(readFileSync(join(outDir, "notes.jsonl"), "utf-8"), "");
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("writes JSONL without tokens, raw responses, or cookie paths", async () => {
    const conn = await openDatabase();
    try {
      await conn.query(
        `INSERT INTO notes
          (platform, note_id, content_hash, raw_json, xsec_token, first_seen_at, last_seen_at)
         VALUES ('xhs', 'export-1', 'hash', ?, 'sekrit-token', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        [JSON.stringify({ file: "/Users/someone/.redbook/cookies.json" })]
      );
    } finally {
      await conn.end();
    }

    const outDir = mkdtempSync(join(tmpdir(), "opc-export-"));
    try {
      const files = await exportDatabase(outDir);
      assert.equal(files.length, 9);
      const notesPath = files.find((file) => file.endsWith("notes.jsonl"));
      assert.ok(notesPath);
      const parsed = JSON.parse(readFileSync(notesPath, "utf-8")) as Record<string, unknown>;
      assert.equal(parsed.note_id, "export-1");
      assert.equal("xsec_token" in parsed, false);
      assert.equal("raw_json" in parsed, false);

      const combined = readdirSync(outDir)
        .map((name) => readFileSync(join(outDir, name), "utf-8"))
        .join("\n");
      assert.equal(combined.includes("sekrit-token"), false);
      assert.equal(combined.includes("cookies.json"), false);
      assert.equal(combined.includes("xsec_token"), false);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test("backs up the database and restores the dumped note", async () => {
    const dumpPath = await backupDatabase();
    assert.equal(statSync(dumpPath).mode & 0o777, 0o600);
    assert.match(readFileSync(dumpPath, "utf-8"), /CREATE TABLE/);

    const conn = await openDatabase();
    try {
      await conn.query("DELETE FROM notes");
      const [gone] = await conn.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM notes");
      assert.equal(Number(gone[0]?.n), 0);
    } finally {
      await conn.end();
    }

    await restoreDatabase(dumpPath);
    const restored = await openDatabase();
    try {
      const [rows] = await restored.query<RowDataPacket[]>(
        "SELECT note_id FROM notes WHERE note_id = 'export-1'"
      );
      assert.equal(rows.length, 1);
    } finally {
      await restored.end();
    }
  });
});
