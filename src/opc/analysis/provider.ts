/**
 * OpenAI-compatible chat endpoint. The business tables store the provider id,
 * model, and prompt version, not a vendor and not the API key.
 */

export interface ModelProvider {
  readonly id: string;
  readonly model: string;
  completeJson(input: { system: string; user: string; schemaName: string }): Promise<string>;
}

/** Bump when the extract system prompt changes. OPC_AI_PROMPT_VERSION overrides this. */
export const DEFAULT_PROMPT_VERSION = "extract-1";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export interface AiConfig {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  promptVersion: string;
  /** Loopback endpoint. The plan does not invent a price for these. */
  local: boolean;
  /**
   * DeepSeek thinks at high effort unless this is set.
   * Extraction sends `disabled` for DeepSeek so a short JSON reply is not held for minutes.
   */
  thinking: "enabled" | "disabled" | null;
}

export function readAiConfig(env: NodeJS.ProcessEnv = process.env): AiConfig {
  const baseUrl = env.OPC_AI_BASE_URL?.trim() ?? "";
  if (!baseUrl) {
    throw new Error(
      "OPC_AI_BASE_URL is not set. Point it at a Chat Completions endpoint, for example http://127.0.0.1:11434/v1, and set OPC_AI_MODEL. OPC_AI_API_KEY and OPC_AI_PROMPT_VERSION are optional. No request was sent and the database was not changed."
    );
  }
  const model = env.OPC_AI_MODEL?.trim() ?? "";
  if (!model) {
    throw new Error(
      "OPC_AI_MODEL is not set. Set it to the model name served at OPC_AI_BASE_URL. No request was sent and the database was not changed."
    );
  }

  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`OPC_AI_BASE_URL is not a valid URL (${baseUrl}).`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("OPC_AI_BASE_URL must be an http or https URL.");
  }
  if (url.username || url.password) {
    throw new Error("OPC_AI_BASE_URL must not include a username or password. Put the key in OPC_AI_API_KEY.");
  }

  const promptVersion = env.OPC_AI_PROMPT_VERSION?.trim() || DEFAULT_PROMPT_VERSION;
  const apiKey = env.OPC_AI_API_KEY?.trim() || null;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model,
    apiKey,
    promptVersion,
    local: LOCAL_HOSTS.has(host),
    thinking: readThinking(env, host),
  };
}

function readThinking(env: NodeJS.ProcessEnv, host: string): "enabled" | "disabled" | null {
  const raw = env.OPC_AI_THINKING?.trim().toLowerCase() ?? "";
  if (raw === "enabled" || raw === "disabled") return raw;
  if (raw) {
    throw new Error('OPC_AI_THINKING must be "enabled" or "disabled". No request was sent and the database was not changed.');
  }
  if (host === "api.deepseek.com" || host.endsWith(".deepseek.com")) return "disabled";
  return null;
}

export function createHttpProvider(config: AiConfig, fetchImpl: typeof fetch = globalThis.fetch): ModelProvider {
  return {
    id: "openai-compatible",
    model: config.model,
    async completeJson(input) {
      if (!input.schemaName.trim()) throw new Error("schemaName is required.");
      const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
      if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
      const payload: Record<string, unknown> = {
        model: config.model,
        temperature: 0,
        stream: false,
        messages: [
          { role: "system", content: input.system },
          { role: "user", content: input.user },
        ],
        response_format: { type: "json_object" },
      };
      if (config.thinking) payload.thinking = { type: config.thinking };
      const body = JSON.stringify(payload);

      let response: Response;
      try {
        response = await fetchImpl(chatCompletionsUrl(config.baseUrl), {
          method: "POST",
          headers,
          body,
          redirect: "error",
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "request failed";
        throw new Error(`Model request failed: ${redact(message, config.apiKey)}`);
      }

      const text = await response.text();
      if (!response.ok) {
        throw new Error(`Model request failed: HTTP ${response.status}.`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("Model request failed: response was not JSON.");
      }
      const content = messageContent(parsed);
      if (content === null) throw new Error("Model request failed: response did not include a message string.");
      return content;
    },
  };
}

function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  return `${trimmed}/chat/completions`;
}

function messageContent(parsed: unknown): string | null {
  if (parsed === null || typeof parsed !== "object") return null;
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const message = (choices[0] as { message?: unknown } | undefined)?.message;
  if (message === null || typeof message !== "object") return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === "string" ? content : null;
}

function redact(text: string, apiKey: string | null): string {
  if (!apiKey) return text;
  return text.split(apiKey).join("[redacted]");
}
