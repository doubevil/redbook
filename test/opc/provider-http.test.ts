import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, test } from "node:test";
import { createHttpProvider, DEFAULT_PROMPT_VERSION, readAiConfig, type AiConfig } from "../../src/opc/analysis/provider.js";

const AI_KEYS = ["OPC_AI_BASE_URL", "OPC_AI_MODEL", "OPC_AI_API_KEY", "OPC_AI_PROMPT_VERSION", "OPC_AI_THINKING"] as const;
const saved = new Map(AI_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("ai config", () => {
  test("names OPC_AI_BASE_URL when it is missing", () => {
    const env = envWithoutAi();
    assert.throws(() => readAiConfig(env), /OPC_AI_BASE_URL is not set/);
    assert.throws(() => readAiConfig(env), /database was not changed/);
  });

  test("names OPC_AI_MODEL when the URL is set and the model is not", () => {
    const env = envWithoutAi({ OPC_AI_BASE_URL: "http://127.0.0.1:11434/v1" });
    assert.throws(() => readAiConfig(env), /OPC_AI_MODEL is not set/);
  });

  test("defaults the prompt version and treats loopback as local", () => {
    const config = readAiConfig(
      envWithoutAi({
        OPC_AI_BASE_URL: "http://127.0.0.1:11434/v1/",
        OPC_AI_MODEL: "demo",
        OPC_AI_API_KEY: "  ",
      })
    );
    assert.equal(config.baseUrl, "http://127.0.0.1:11434/v1");
    assert.equal(config.model, "demo");
    assert.equal(config.apiKey, null);
    assert.equal(config.promptVersion, DEFAULT_PROMPT_VERSION);
    assert.equal(config.promptVersion, "extract-1");
    assert.equal(config.local, true);
    assert.equal(config.thinking, null);
  });

  test("a remote URL is not described as local, and a prompt override is kept", () => {
    const config = readAiConfig(
      envWithoutAi({
        OPC_AI_BASE_URL: "https://api.example.com/v1",
        OPC_AI_MODEL: "remote-model",
        OPC_AI_PROMPT_VERSION: "extract-9",
      })
    );
    assert.equal(config.local, false);
    assert.equal(config.promptVersion, "extract-9");
    assert.equal(config.thinking, null);
  });

  test("turns DeepSeek thinking off unless OPC_AI_THINKING asks for it", () => {
    const disabled = readAiConfig(
      envWithoutAi({ OPC_AI_BASE_URL: "https://api.deepseek.com", OPC_AI_MODEL: "deepseek-v4-pro" })
    );
    assert.equal(disabled.thinking, "disabled");
    const enabled = readAiConfig(
      envWithoutAi({
        OPC_AI_BASE_URL: "https://api.deepseek.com",
        OPC_AI_MODEL: "deepseek-v4-pro",
        OPC_AI_THINKING: "enabled",
      })
    );
    assert.equal(enabled.thinking, "enabled");
    assert.throws(
      () => readAiConfig(envWithoutAi({ OPC_AI_BASE_URL: "https://api.deepseek.com", OPC_AI_MODEL: "deepseek-v4-pro", OPC_AI_THINKING: "high" })),
      /OPC_AI_THINKING/
    );
  });

  test("refuses a non-http URL and a URL that embeds a password", () => {
    assert.throws(() => readAiConfig(envWithoutAi({ OPC_AI_BASE_URL: "file:///tmp/model", OPC_AI_MODEL: "demo" })), /http or https/);
    assert.throws(
      () => readAiConfig(envWithoutAi({ OPC_AI_BASE_URL: "http://user:secret@127.0.0.1:11434/v1", OPC_AI_MODEL: "demo" })),
      /OPC_AI_API_KEY/
    );
  });
});

describe("chat completions", { concurrency: 1 }, () => {
  test("posts JSON to the configured endpoint and returns the message string", async () => {
    const key = "sk-super-secret";
    const seen: Captured[] = [];
    const server = await listen((body) => {
      seen.push(body);
      const content = JSON.stringify({ quote: "这个检测仪多少钱", status: "unconfirmed" });
      return { status: 200, raw: JSON.stringify({ choices: [{ message: { content } }] }) };
    });
    try {
      const config = configFor(server.origin, "demo-model", key);
      const provider = createHttpProvider(config);
      const text = await provider.completeJson({
        system: "只输出 JSON",
        user: "这个检测仪多少钱",
        schemaName: "demand_extraction",
      });
      assert.equal(text, JSON.stringify({ quote: "这个检测仪多少钱", status: "unconfirmed" }));
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.method, "POST");
      assert.equal(seen[0]!.url, "/v1/chat/completions");
      assert.equal(seen[0]!.headers.authorization, `Bearer ${key}`);
      const sent = JSON.parse(seen[0]!.body) as {
        model: string;
        temperature: number;
        stream: boolean;
        messages: Array<{ role: string; content: string }>;
        response_format: { type: string };
      };
      assert.deepEqual(Object.keys(sent).sort(), ["messages", "model", "response_format", "stream", "temperature"]);
      assert.equal(sent.model, "demo-model");
      assert.equal(sent.stream, false);
      assert.equal(sent.response_format.type, "json_object");
      assert.equal(sent.messages[1]!.content, "这个检测仪多少钱");
      assert.equal(seen[0]!.body.includes(key), false);
      assert.equal(seen[0]!.body.includes("a1"), false);
      assert.equal(seen[0]!.body.includes("web_session"), false);
      assert.equal(seen[0]!.body.includes("xsec_token"), false);
    } finally {
      await server.close();
    }
  });

  test("a DeepSeek request disables thinking", async () => {
    let sent = "";
    const fetchImpl: typeof fetch = async (_input, init) => {
      sent = String(init?.body ?? "");
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { status: 200 });
    };
    const config = readAiConfig(
      envWithoutAi({ OPC_AI_BASE_URL: "https://api.deepseek.com", OPC_AI_MODEL: "deepseek-v4-pro" })
    );
    await createHttpProvider(config, fetchImpl).completeJson({ system: "s", user: "u", schemaName: "demand_extraction" });
    assert.equal(JSON.parse(sent).thinking.type, "disabled");
  });

  test("a base URL that already ends at chat completions is not doubled", async () => {
    const seen: string[] = [];
    const server = await listen((body) => {
      seen.push(body.url);
      return { status: 200, raw: JSON.stringify({ choices: [{ message: { content: "{}" } }] }) };
    });
    try {
      const config = configFor(`${server.origin}/chat/completions`, "demo-model", null);
      await createHttpProvider(config).completeJson({ system: "s", user: "u", schemaName: "demand_extraction" });
      assert.deepEqual(seen, ["/v1/chat/completions"]);
    } finally {
      await server.close();
    }
  });

  test("omits the authorization header when no key is configured", async () => {
    const seen: Captured[] = [];
    const server = await listen((body) => {
      seen.push(body);
      return { status: 200, raw: JSON.stringify({ choices: [{ message: { content: "{}" } }] }) };
    });
    try {
      await createHttpProvider(configFor(server.origin, "demo-model", null)).completeJson({
        system: "s",
        user: "u",
        schemaName: "demand_extraction",
      });
      assert.equal(seen[0]!.headers.authorization, undefined);
    } finally {
      await server.close();
    }
  });

  test("an error does not include the API key, even when the server echoes it", async () => {
    const key = "sk-super-secret";
    const server = await listen(() => ({ status: 500, raw: key }));
    try {
      const provider = createHttpProvider(configFor(server.origin, "demo-model", key));
      await assert.rejects(
        () => provider.completeJson({ system: "s", user: "u", schemaName: "demand_extraction" }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /HTTP 500/);
          assert.equal(err.message.includes(key), false);
          return true;
        }
      );
    } finally {
      await server.close();
    }
  });

  test("rejects a response that is not a message string", async () => {
    const server = await listen(() => ({ status: 200, raw: JSON.stringify({ choices: [] }) }));
    try {
      await assert.rejects(
        () => createHttpProvider(configFor(server.origin, "demo-model", null)).completeJson({ system: "s", user: "u", schemaName: "demand_extraction" }),
        /message string/
      );
    } finally {
      await server.close();
    }
  });

  test("rejects a non-JSON response", async () => {
    const server = await listen(() => ({ status: 200, raw: "not-json" }));
    try {
      await assert.rejects(
        () => createHttpProvider(configFor(server.origin, "demo-model", null)).completeJson({ system: "s", user: "u", schemaName: "demand_extraction" }),
        /not JSON/
      );
    } finally {
      await server.close();
    }
  });

  test("requires a schema name before sending", async () => {
    const config = configFor("http://127.0.0.1:9/v1", "demo-model", null);
    await assert.rejects(
      () => createHttpProvider(config).completeJson({ system: "s", user: "u", schemaName: " " }),
      /schemaName is required/
    );
  });
});

interface Captured {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

function envWithoutAi(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of AI_KEYS) delete env[key];
  return { ...env, ...extra };
}

function configFor(baseUrl: string, model: string, apiKey: string | null, thinking: AiConfig["thinking"] = null): AiConfig {
  return { baseUrl, model, apiKey, promptVersion: "extract-1", local: true, thinking };
}

async function listen(handler: (captured: Captured) => { status: number; raw: string }): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const captured = {
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    const result = handler(captured);
    res.writeHead(result.status, {
      "content-type": "application/json; charset=utf-8",
      connection: "close",
      "content-length": Buffer.byteLength(result.raw),
    });
    res.end(result.raw);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
