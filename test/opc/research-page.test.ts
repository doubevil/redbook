import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { rmSync } from "node:fs";
import { after, describe, test } from "node:test";
import { openDatabase } from "../../src/opc/db/connection.js";
import { parseResearch } from "../../src/opc/ui/research.js";
import { startUiServer } from "../../src/opc/ui/server.js";
import { configureTestEnv, resetTestDatabase } from "./helpers.js";

const env = configureTestEnv();

after(() => {
  rmSync(env.dataDir, { recursive: true, force: true });
});

describe("research form", () => {
  test("requires a step and keeps analyze from sending until asked", () => {
    const missing = parseResearch(new URLSearchParams("step="));
    const plan = parseResearch(new URLSearchParams("step=analyze&run=plan"));
    const run = parseResearch(new URLSearchParams("step=analyze&run=yes&limit=5"));
    const blank = parseResearch(new URLSearchParams("step=link&title=  &extraction=1"));
    assert.equal(missing.ok, false);
    assert.equal(plan.ok, true);
    if (plan.ok) assert.equal(plan.action.kind === "analyze" && plan.action.run, false);
    assert.equal(run.ok, true);
    if (run.ok && run.action.kind === "analyze") assert.equal(run.action.limit, 5);
    assert.equal(blank.ok, false);
  });
});

describe("research page", () => {
  test("shows the four steps and runs rules without a client", async () => {
    await resetTestDatabase();
    const ui = await startUiServer(0, openDatabase);
    try {
      const page = await fetch(`${ui.url}research`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get("content-security-policy") ?? "", /form-action 'self'/);
      const html = await page.text();
      assert.match(html, /规则抽取/);
      assert.match(html, /模型抽取/);
      assert.match(html, /收成需求/);
      assert.match(html, /建成机会/);
      assert.equal(html.includes("<script>"), false);
      assert.equal(/cookie/i.test(html), false);

      const token = formToken(html);
      const origin = new URL(ui.url).origin;
      const denied = await postForm(`${ui.url}research`, { token, step: "signals" }, "https://evil.example");
      assert.equal(denied.status, 403);
      const ran = await postForm(`${ui.url}research`, { token, step: "signals" }, origin);
      assert.equal(ran.status, 303);
      assert.match(ran.location, /^\/research\?done=signals&inserted=\d+&skipped=\d+&rejected=\d+$/);
      const untitled = await postForm(`${ui.url}research`, { token, step: "link", extraction: "1" }, origin);
      assert.equal(untitled.status, 400);
      assert.match(untitled.body, /需求标题/);
    } finally {
      await ui.close();
    }
  });
});

function formToken(html: string): string {
  const match = /name="token" value="([^"]+)"/.exec(html);
  assert.ok(match);
  return match[1]!;
}

function postForm(
  url: string,
  fields: Record<string, string>,
  origin: string
): Promise<{ status: number; location: string; body: string }> {
  const body = new URLSearchParams(fields).toString();
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          origin,
          "content-type": "application/x-www-form-urlencoded",
          "content-length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            location: String(res.headers.location ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}
