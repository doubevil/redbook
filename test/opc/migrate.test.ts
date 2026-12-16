import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { rmSync } from "node:fs";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { assertMysqlVersion, assertTestDatabase, openDatabase, readMysqlConfig } from "../../src/opc/db/connection.js";
import { initDatabase } from "../../src/opc/db/migrate.js";
import { configureTestEnv, errnoOf, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("mysql config guards", () => {
  test("requires a MySQL account and does not invent a password", () => {
    assert.throws(() => readMysqlConfig({}), /OPC_MYSQL_USER is required/);
    const config = readMysqlConfig({ OPC_MYSQL_USER: "opc" });
    assert.equal(config.user, "opc");
    assert.equal(config.password, "");
    assert.equal(config.host, "127.0.0.1");
    assert.equal(config.database, "opc_demand");
  });

  test("rejects a remote host", () => {
    assert.throws(
      () => readMysqlConfig({ OPC_MYSQL_HOST: "203.0.113.10", OPC_MYSQL_USER: "opc" }),
      /must be local/
    );
  });

  test("rejects resetting the research database", () => {
    assert.throws(() => assertTestDatabase("opc_demand"), /opc_demand_test/);
  });

  test("requires MySQL 8.0.16 or newer and rejects MariaDB", () => {
    assert.doesNotThrow(() => assertMysqlVersion("8.4.8"));
    assert.doesNotThrow(() => assertMysqlVersion("8.0.16"));
    assert.throws(() => assertMysqlVersion("8.0.15"), /8\.0\.16/);
    assert.throws(() => assertMysqlVersion("5.7.42"), /8\.0\.16/);
    assert.throws(() => assertMysqlVersion("10.11.6-MariaDB"), /MariaDB/);
  });
});

describe("schema migration", { concurrency: 1 }, () => {
  before(async () => {
    await resetTestDatabase();
  });

  test("applies version 3 once and keeps the tables", async () => {
    const config = readMysqlConfig();
    const again = await initDatabase(config);
    assert.equal(again.applied, false);
    assert.equal(again.version, 3);

    const conn = await openDatabase(config);
    try {
      const [versions] = await conn.query<RowDataPacket[]>(
        "SELECT COUNT(*) AS n FROM schema_migrations"
      );
      assert.equal(Number(versions[0]?.n), 1);

      const [schema] = await conn.query<RowDataPacket[]>(
        `SELECT DEFAULT_COLLATION_NAME AS collation_name
         FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
        [config.database]
      );
      assert.equal(schema[0]?.collation_name, "utf8mb4_0900_ai_ci");

      const [tables] = await conn.query<RowDataPacket[]>("SHOW TABLES");
      assert.ok(tables.length >= 15);
      const [notes] = await conn.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM notes");
      assert.equal(Number(notes[0]?.n), 0);
      const [collections] = await conn.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM comment_collections");
      assert.equal(Number(collections[0]?.n), 0);
    } finally {
      await conn.end();
    }
  });

  test("upgrades a version 1 database without dropping notes", async () => {
    const conn = await openDatabase();
    try {
      await conn.query(
        `INSERT INTO notes (platform, note_id, content_hash, raw_json, first_seen_at, last_seen_at)
         VALUES ('xhs', 'keep-me', 'hash', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      );
      await conn.query("DROP TABLE comment_collection_runs");
      await conn.query("DROP TABLE comment_collections");
      const [checks] = await conn.query<RowDataPacket[]>(
        `SELECT tc.CONSTRAINT_NAME AS name
         FROM information_schema.TABLE_CONSTRAINTS tc
         JOIN information_schema.CHECK_CONSTRAINTS cc
           ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
         WHERE tc.TABLE_SCHEMA = DATABASE() AND tc.TABLE_NAME = 'collect_tasks' AND tc.CONSTRAINT_TYPE = 'CHECK'
           AND cc.CHECK_CLAUSE LIKE '%keyword_search%'`
      );
      for (const check of checks) {
        await conn.query(`ALTER TABLE collect_tasks DROP CHECK \`${String(check.name)}\``);
      }
      await conn.query(
        `ALTER TABLE collect_tasks ADD CONSTRAINT collect_tasks_kind_chk
         CHECK (kind IN ('keyword_search', 'topic_name', 'note', 'author'))`
      );
      await conn.query("DELETE FROM schema_migrations");
      await conn.query(
        "INSERT INTO schema_migrations (version, applied_at) VALUES (1, '2026-01-01T00:00:00.000Z')"
      );
    } finally {
      await conn.end();
    }

    const upgraded = await initDatabase();
    assert.equal(upgraded.applied, true);
    assert.equal(upgraded.version, 3);
    const check = await openDatabase();
    try {
      const [notes] = await check.query<RowDataPacket[]>("SELECT note_id FROM notes WHERE note_id = 'keep-me'");
      assert.equal(notes[0]?.note_id, "keep-me");
      const [versions] = await check.query<RowDataPacket[]>("SELECT MAX(version) AS version FROM schema_migrations");
      assert.equal(Number(versions[0]?.version), 3);
      const [batch] = await check.query<ResultSetHeader>(
        `INSERT INTO collect_batches (status, pace_ms, max_notes, comment_pages, started_at, created_at)
         VALUES ('succeeded', 20000, 1, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      );
      await check.query(
        `INSERT INTO collect_tasks (batch_id, kind, page_limit, status, created_at)
         VALUES (?, 'comments', 1, 'succeeded', '2026-01-01T00:00:00.000Z')`,
        [batch.insertId]
      );
    } finally {
      await check.end();
    }
  });

  test("rejects a duplicate note identity", async () => {
    const conn = await openDatabase();
    try {
      const sql = `INSERT INTO notes
        (platform, note_id, content_hash, raw_json, first_seen_at, last_seen_at)
        VALUES ('xhs', 'dup-1', 'hash', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
      await conn.query(sql);
      await assert.rejects(() => conn.query(sql), (err: unknown) => {
        assert.equal(errnoOf(err), 1062);
        return true;
      });
    } finally {
      await conn.end();
    }
  });

  test("rejects a note source that points at a missing note", async () => {
    const conn = await openDatabase();
    try {
      const [batch] = await conn.query<ResultSetHeader>(
        `INSERT INTO collect_batches
          (status, pace_ms, max_notes, comment_pages, started_at, created_at)
         VALUES ('succeeded', 20000, 15, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
      );
      const [task] = await conn.query<ResultSetHeader>(
        `INSERT INTO collect_tasks
          (batch_id, kind, page_limit, status, created_at)
         VALUES (?, 'keyword_search', 1, 'succeeded', '2026-01-01T00:00:00.000Z')`,
        [batch.insertId]
      );
      await assert.rejects(
        () => conn.query(
          `INSERT INTO note_sources (note_id, task_id, discovered_at)
           VALUES (999999, ?, '2026-01-01T00:00:00.000Z')`,
          [task.insertId]
        ),
        (err: unknown) => {
          assert.equal(errnoOf(err), 1452);
          return true;
        }
      );
    } finally {
      await conn.end();
    }
  });
});
