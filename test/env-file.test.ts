import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { applyEnvText, loadLocalEnv } from "../src/lib/env-file.js";

describe("local env file", () => {
  it("reads KEY=value and export lines, and keeps an existing value", () => {
    const env: NodeJS.ProcessEnv = { OPC_MYSQL_USER: "from-shell" };
    applyEnvText(
      [
        "# comment",
        "",
        "OPC_MYSQL_HOST=127.0.0.1",
        "export OPC_MYSQL_PORT=3306",
        "OPC_MYSQL_PASSWORD=",
        'OPC_AI_MODEL="local model"',
        "OPC_AI_BASE_URL=http://127.0.0.1:11434/v1 # loopback",
        "OPC_MYSQL_USER=from-file",
        "not a line",
      ].join("\n"),
      env
    );
    assert.equal(env.OPC_MYSQL_HOST, "127.0.0.1");
    assert.equal(env.OPC_MYSQL_PORT, "3306");
    assert.equal(env.OPC_MYSQL_PASSWORD, "");
    assert.equal(env.OPC_AI_MODEL, "local model");
    assert.equal(env.OPC_AI_BASE_URL, "http://127.0.0.1:11434/v1");
    assert.equal(env.OPC_MYSQL_USER, "from-shell");
  });

  it("loads .env from the package root and ignores a missing file", () => {
    const root = mkdtempSync(join(tmpdir(), "redbook-env-"));
    const env: NodeJS.ProcessEnv = {};
    loadLocalEnv(root, env);
    assert.equal(env.OPC_MYSQL_HOST, undefined);

    writeFileSync(join(root, ".env"), "OPC_MYSQL_HOST=127.0.0.1\n");
    loadLocalEnv(root, env);
    assert.equal(env.OPC_MYSQL_HOST, "127.0.0.1");
  });
});
