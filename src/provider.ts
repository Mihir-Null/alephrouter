/**
 * Provider forwarding logic for AlephRouter.
 * Sends OpenAI-compatible requests to a LiteLLM proxy, which handles
 * translation to Anthropic, OpenAI, and any other configured backend.
 */

import { getAuth } from "./auth.js";
import { getConfig } from "./config.js";
import { logger } from "./logger.js";
import type { ServerResponse } from "node:http";

// --- Timeout Configuration ---
const TIER_TIMEOUTS: Record<string, number> = {
  SIMPLE: 30_000,
  MEDIUM: 60_000,
  COMPLEX: 120_000,
  REASONING: 120_000,
  EXPLICIT: 120_000,
};
const STREAM_STALL_TIMEOUT = 30_000;

function getTierTimeout(tier: string): number {
  return TIER_TIMEOUTS[tier] ?? 60_000;
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

// OpenAI tool types
export type OpenAIFunction = {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
};

export type OpenAITool = {
  type: "function";
  function: OpenAIFunction;
};

export type OpenAIToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

// OpenAI-format message
export type ChatMessage = {
  role: "system" | "user" | "assistant" | "developer" | "tool";
  content: string | null | Array<{ type: string; text?: string; image_url?: { url: string } }>;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
  name?: string;
};

export type ChatRequest = {
  model: string;
  messages: ChatMessage[];
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
  top_p?: number;
  stop?: string[];
  tools?: OpenAITool[];
  tool_choice?: unknown;
};

/**
 * Get Anthropic thinking config for LiteLLM based on tier and model.
 * LiteLLM forwards the `thinking` field directly to Anthropic.
 *
 * Schema: { type: "adaptive" } or { type: "enabled", budget_tokens: N }
 * Note: temperature must not be set when thinking is active.
 */
function getThinkingConfig(tier: string, modelId: string): { type: string; budget_tokens?: number } | undefined {
  // Adaptive thinking for Claude Opus 4.6+ on COMPLEX/REASONING tiers
  if ((modelId.includes("opus-4-6") || modelId.includes("opus-4.6")) &&
      (tier === "COMPLEX" || tier === "REASONING")) {
    return { type: "adaptive" };
  }
  // Extended thinking for MEDIUM tier on Anthropic models
  if (tier === "MEDIUM" && modelId.includes("anthropic/")) {
    return { type: "enabled", budget_tokens: 4096 };
  }
  return undefined;
}

/**
 * Read a stream with stall detection. Aborts if no data for STREAM_STALL_TIMEOUT.
 */
async function readStreamWithStallDetection(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  onChunk: (value: Uint8Array) => void,
  abortController: AbortController,
): Promise<void> {
  while (true) {
    let stallTimerId: ReturnType<typeof setTimeout> | undefined;
    const stallPromise = new Promise<never>((_, reject) => {
      stallTimerId = setTimeout(() => {
        abortController.abort();
        reject(new TimeoutError(`Stream stalled: no data for ${STREAM_STALL_TIMEOUT / 1000}s`));
      }, STREAM_STALL_TIMEOUT);
    });

    try {
      const result = await Promise.race([reader.read(), stallPromise]);
      clearTimeout(stallTimerId);
      const { done, value } = result as ReadableStreamReadResult<Uint8Array>;
      if (done) break;
      if (value) onChunk(value);
    } catch (err) {
      clearTimeout(stallTimerId);
      throw err;
    }
  }
}

/**
 * Forward a chat request to the LiteLLM proxy.
 * LiteLLM exposes an OpenAI-compatible endpoint and handles translation
 * to Anthropic, OpenAI, or any other configured backend.
 */
async function forwardToLiteLLM(
  req: ChatRequest,
  modelId: string,
  tier: string,
  res: ServerResponse,
  stream: boolean,
): Promise<void> {
  const cfg = getConfig();
  const litellmEntry = cfg.providers["litellm"];
  if (!litellmEntry) throw new Error("LiteLLM provider not configured in freerouter.config.json");

  const auth = getAuth("litellm");
  const timeoutMs = getTierTimeout(tier);
  const thinkingConfig = getThinkingConfig(tier, modelId);

  // Strip provider prefix (e.g. "litellm/simple-tier" → "simple-tier")
  // LiteLLM expects just the model group name, not the alephrouter provider prefix
  const litellmModel = modelId.includes("/") ? modelId.split("/").slice(1).join("/") : modelId;

  const body: Record<string, unknown> = {
    model: litellmModel,
    messages: req.messages,
    stream,
  };

  if (req.max_tokens) body.max_tokens = req.max_tokens;
  if (req.top_p !== undefined) body.top_p = req.top_p;
  if (req.stop) body.stop = req.stop;
  if (req.tools?.length) {
    body.tools = req.tools;
    if (req.tool_choice !== undefined) body.tool_choice = req.tool_choice;
  }

  // Anthropic requires temperature to be unset when thinking is active
  if (req.temperature !== undefined && !thinkingConfig) {
    body.temperature = req.temperature;
  }

  if (thinkingConfig) {
    body.thinking = thinkingConfig;
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (auth?.apiKey) {
    headers["Authorization"] = `Bearer ${auth.apiKey}`;
  }

  const url = `${litellmEntry.baseUrl}/v1/chat/completions`;
  logger.info(`-> LiteLLM: ${litellmModel} (tier=${tier}, thinking=${thinkingConfig?.type ?? "off"}, stream=${stream}, tools=${req.tools?.length ?? 0}, timeout=${timeoutMs / 1000}s)`);

  const abortController = new AbortController();
  const timeoutId = setTimeout(() => abortController.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: abortController.signal,
    });
  } catch (err: any) {
    clearTimeout(timeoutId);
    if (err?.name === "AbortError" || abortController.signal.aborted) {
      logger.error(`\u23f1 TIMEOUT: LiteLLM ${modelId} after ${timeoutMs / 1000}s (tier=${tier})`);
      throw new TimeoutError(`LiteLLM request timed out after ${timeoutMs / 1000}s (model=${modelId}, tier=${tier})`);
    }
    throw err;
  }

  if (!response.ok) {
    clearTimeout(timeoutId);
    const errText = await response.text();
    logger.error(`LiteLLM ${response.status}: ${errText}`);
    throw new Error(`LiteLLM API error ${response.status}: ${errText}`);
  }

  clearTimeout(timeoutId);

  if (!stream) {
    const data = await response.json() as Record<string, unknown>;
    if (data.model) data.model = `clawrouter/${modelId}`;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(data));
    return;
  }

  // Streaming: LiteLLM returns OpenAI-format SSE — pass through with model name rewrite
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
  });

  const reader = response.body?.getReader();
  if (!reader) throw new Error("No response body");

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    await readStreamWithStallDetection(reader, (value) => {
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (line.startsWith("data: ")) {
          const jsonStr = line.slice(6).trim();
          if (jsonStr === "[DONE]") {
            res.write("data: [DONE]\n\n");
            continue;
          }
          try {
            const chunk = JSON.parse(jsonStr);
            if (chunk.model) chunk.model = `clawrouter/${modelId}`;
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          } catch {
            res.write(line + "\n");
          }
        } else if (line.trim()) {
          res.write(line + "\n");
        } else {
          res.write("\n");
        }
      }
    }, abortController);
  } catch (err) {
    if (err instanceof TimeoutError) {
      logger.error(`\u23f1 STREAM STALL: LiteLLM ${modelId} - ${(err as Error).message}`);
    }
    throw err;
  } finally {
    if (!res.writableEnded) {
      res.write("data: [DONE]\n\n");
      res.end();
    }
  }
}

/**
 * Forward a chat completion request to LiteLLM.
 */
export async function forwardRequest(
  chatReq: ChatRequest,
  routedModel: string,
  tier: string,
  res: ServerResponse,
  stream: boolean,
): Promise<void> {
  await forwardToLiteLLM(chatReq, routedModel, tier, res, stream);
}
