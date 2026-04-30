/**
 * LLM Invoker — provides the `LlmInvokeFn` required by compiler and crystallizer.
 *
 * Strategy:
 * 1. Primary: use OpenClaw's `runtime.subagent` API (available during gateway requests).
 *    Sends a dedicated optimization prompt to a subagent session, waits for completion,
 *    and extracts the assistant's text response.
 * 2. Fallback: external HTTP call to the local gateway API (for CLI-only or
 *    offline scenarios where the gateway subagent is unavailable).
 *
 * The invoker is LLM-agnostic — callers just pass a prompt string and get a
 * response string back. Provider/model selection is handled by OpenClaw's
 * routing or by the configured fallback endpoint.
 */
import type { LlmInvokeFn } from "../compile/compiler.js";

const PREFIX = "[skill-self-optimizer:llm]";

// ---------------------------------------------------------------------------
// Subagent-based invoker types (mirrors OpenClaw PluginRuntime.subagent)
// ---------------------------------------------------------------------------

type SubagentRunParams = {
  sessionKey: string;
  message: string;
  provider?: string;
  model?: string;
  extraSystemPrompt?: string;
};

type SubagentRunResult = { runId: string };
type SubagentWaitResult = { status: "ok" | "error" | "timeout"; error?: string };
type SubagentGetSessionMessagesResult = { messages: unknown[] };

export type SubagentApi = {
  run: (params: SubagentRunParams) => Promise<SubagentRunResult>;
  waitForRun: (params: { runId: string; timeoutMs?: number }) => Promise<SubagentWaitResult>;
  getSessionMessages: (params: {
    sessionKey: string;
    limit?: number;
  }) => Promise<SubagentGetSessionMessagesResult>;
  deleteSession: (params: { sessionKey: string; deleteTranscript?: boolean }) => Promise<void>;
};

// ---------------------------------------------------------------------------
// Invoker configuration
// ---------------------------------------------------------------------------

export type LlmInvokerConfig = {
  /** Preferred provider for optimization LLM calls (e.g. "openai", "anthropic"). */
  provider?: string;
  /** Preferred model for optimization LLM calls (e.g. "gpt-5.4", "sonnet-4.6"). */
  model?: string;
  /** Timeout in ms for a single LLM invocation. Default: 120_000 (2 min). */
  timeoutMs?: number;
};

type Logger = {
  debug?: (msg: string) => void;
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

// ---------------------------------------------------------------------------
// Subagent-based invoker
// ---------------------------------------------------------------------------

/** Session key prefix for optimizer subagent sessions. */
const SESSION_PREFIX = "skill-optimizer-llm-";
let sessionCounter = 0;

/**
 * System prompt for the optimizer subagent — instructs it to act as a pure
 * text-completion engine (no tool use, no chitchat).
 */
const OPTIMIZER_SYSTEM_PROMPT = [
  "You are an optimization engine for skill prompts.",
  "Your job is to analyze trace data and produce optimized instructions.",
  "Respond ONLY with the requested output. Do not use tools, do not ask questions,",
  "do not add preamble or commentary. Output the result directly.",
].join(" ");

/**
 * Create an LlmInvokeFn backed by OpenClaw's subagent API.
 *
 * Each invocation creates a one-off subagent session, sends the prompt,
 * waits for completion, extracts the response, and cleans up.
 */
export function createSubagentInvoker(
  subagent: SubagentApi,
  config?: LlmInvokerConfig,
  logger?: Logger,
): LlmInvokeFn {
  const timeoutMs = config?.timeoutMs ?? 120_000;

  return async (prompt: string): Promise<string> => {
    const sessionKey = `${SESSION_PREFIX}${Date.now()}-${++sessionCounter}`;
    logger?.info(`${PREFIX} subagent invoke: sessionKey=${sessionKey} promptLen=${prompt.length}`);

    try {
      // Step 1: Start the subagent run.
      const runResult = await subagent.run({
        sessionKey,
        message: prompt,
        provider: config?.provider,
        model: config?.model,
        extraSystemPrompt: OPTIMIZER_SYSTEM_PROMPT,
      });

      logger?.debug?.(`${PREFIX} subagent started: runId=${runResult.runId}`);

      // Step 2: Wait for completion.
      const waitResult = await subagent.waitForRun({
        runId: runResult.runId,
        timeoutMs,
      });

      if (waitResult.status !== "ok") {
        const errMsg = waitResult.error ?? `subagent ended with status=${waitResult.status}`;
        logger?.error(`${PREFIX} subagent failed: ${errMsg}`);
        throw new Error(`LLM invocation failed: ${errMsg}`);
      }

      // Step 3: Extract the assistant response from session messages.
      const messagesResult = await subagent.getSessionMessages({
        sessionKey,
        limit: 10,
      });

      const assistantText = extractAssistantText(messagesResult.messages);
      if (!assistantText) {
        logger?.warn(`${PREFIX} subagent returned no assistant text`);
        throw new Error("LLM invocation returned empty response");
      }

      logger?.info(`${PREFIX} subagent complete: responseLen=${assistantText.length}`);
      return assistantText;
    } finally {
      // Clean up the one-off session to avoid session bloat.
      try {
        await subagent.deleteSession({
          sessionKey,
          deleteTranscript: true,
        });
        logger?.debug?.(`${PREFIX} cleaned up session: ${sessionKey}`);
      } catch (cleanupErr) {
        // Non-fatal — session cleanup failure should not fail the invocation.
        logger?.warn(`${PREFIX} session cleanup failed for ${sessionKey}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Fallback: direct HTTP invoker (for CLI or non-gateway scenarios)
// ---------------------------------------------------------------------------

export type HttpInvokerConfig = {
  /** Base URL of the OpenClaw gateway (default: http://localhost:18789). */
  gatewayUrl?: string;
  /** Model to use for inference. */
  model?: string;
  /** Provider to use for inference. */
  provider?: string;
  /** Timeout in ms. Default: 120_000. */
  timeoutMs?: number;
};

/**
 * Create an LlmInvokeFn that calls the OpenClaw gateway HTTP API directly.
 * This works even outside of gateway hook context (e.g. from CLI commands).
 */
export function createHttpInvoker(
  config?: HttpInvokerConfig,
  logger?: Logger,
): LlmInvokeFn {
  const baseUrl = config?.gatewayUrl ?? "http://localhost:18789";
  const timeoutMs = config?.timeoutMs ?? 120_000;

  return async (prompt: string): Promise<string> => {
    logger?.info(`${PREFIX} HTTP invoke: url=${baseUrl} promptLen=${prompt.length}`);

    const sessionKey = `${SESSION_PREFIX}http-${Date.now()}-${++sessionCounter}`;

    try {
      // Use the gateway's message send API.
      const response = await fetch(`${baseUrl}/api/v1/agent/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionKey,
          message: prompt,
          provider: config?.provider,
          model: config?.model,
          systemPrompt: OPTIMIZER_SYSTEM_PROMPT,
          waitForCompletion: true,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(`Gateway HTTP ${response.status}: ${body.slice(0, 200)}`);
      }

      const data = (await response.json()) as Record<string, unknown>;
      const text =
        typeof data["response"] === "string"
          ? data["response"]
          : typeof data["text"] === "string"
            ? data["text"]
            : undefined;

      if (!text) {
        logger?.warn(`${PREFIX} HTTP invoke returned no text`);
        throw new Error("LLM HTTP invocation returned empty response");
      }

      logger?.info(`${PREFIX} HTTP invoke complete: responseLen=${text.length}`);
      return text;
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new Error(`LLM HTTP invocation timed out after ${timeoutMs}ms`);
      }
      throw err;
    }
  };
}

// ---------------------------------------------------------------------------
// Combined invoker: tries subagent first, falls back to HTTP
// ---------------------------------------------------------------------------

/**
 * Create an LlmInvokeFn that tries the subagent API first (preferred during
 * gateway hooks) and falls back to HTTP if subagent is unavailable.
 */
export function createLlmInvoker(opts: {
  subagent?: SubagentApi;
  config?: LlmInvokerConfig;
  httpConfig?: HttpInvokerConfig;
  logger?: Logger;
}): LlmInvokeFn {
  const subagentFn = opts.subagent
    ? createSubagentInvoker(opts.subagent, opts.config, opts.logger)
    : undefined;
  const httpFn = createHttpInvoker(opts.httpConfig, opts.logger);

  return async (prompt: string): Promise<string> => {
    // Try subagent first if available.
    if (subagentFn) {
      try {
        return await subagentFn(prompt);
      } catch (err) {
        opts.logger?.warn(`${PREFIX} subagent invoke failed, falling back to HTTP: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Fall back to HTTP.
    return httpFn(prompt);
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Extract the last assistant text from a list of session messages.
 * OpenClaw messages have a `role` field and content can be string or structured.
 */
export function extractAssistantText(messages: unknown[]): string | undefined {
  // Walk backwards to find the last assistant message.
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;

    const record = msg as Record<string, unknown>;
    if (record["role"] !== "assistant") continue;

    // Content can be a string or an array of content blocks.
    const content = record["content"];
    if (typeof content === "string") return content;

    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const block of content) {
        if (typeof block === "string") {
          texts.push(block);
        } else if (block && typeof block === "object") {
          const b = block as Record<string, unknown>;
          if (b["type"] === "text" && typeof b["text"] === "string") {
            texts.push(b["text"]);
          }
        }
      }
      if (texts.length > 0) return texts.join("\n");
    }
  }
  return undefined;
}
