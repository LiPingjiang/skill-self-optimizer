/**
 * TraceCollector — the plugin hook handler that captures interaction events.
 *
 * Listens to OpenClaw plugin hooks (llm_input, llm_output, after_tool_call)
 * and writes structured trace events to the TraceStore. Performs lightweight
 * sanitization to ensure no PII or secrets are persisted.
 */
import type { LlmInputPayload, LlmOutputPayload, ToolCallPayload, ToolResultPayload } from "../types.js";
import { sha256 } from "../utils/crypto.js";
import type { TraceStore } from "./trace-store.js";

const PREFIX = "[skill-self-optimizer:trace]";

export type TraceCollectorInit = {
  store: TraceStore;
  enabled: boolean;
  logger?: { debug?: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
};

/**
 * Hook event shapes — these mirror OpenClaw's PluginHookLlmInputEvent etc.
 * We define local types so the plugin doesn't deep-import core internals.
 */
export type HookLlmInputEvent = {
  runId: string;
  sessionId?: string;
  model?: string;
  provider?: string;
  systemPrompt?: string;
  messageCount?: number;
  estimatedTokens?: number;
  /** The skill that was read/activated for this run, if any. */
  activeSkillName?: string;
  activeSkillPath?: string;
};

export type HookLlmOutputEvent = {
  runId: string;
  sessionId?: string;
  model?: string;
  provider?: string;
  success: boolean;
  outputTokens?: number;
  latencyMs?: number;
  hasToolUse?: boolean;
  responseSummary?: string;
  activeSkillName?: string;
  activeSkillPath?: string;
};

export type HookToolCallEvent = {
  runId: string;
  sessionId?: string;
  toolName: string;
  argsSummary?: string;
  activeSkillName?: string;
  activeSkillPath?: string;
};

export type HookToolResultEvent = {
  runId: string;
  sessionId?: string;
  toolName: string;
  success: boolean;
  resultSummary?: string;
  durationMs?: number;
  activeSkillName?: string;
  activeSkillPath?: string;
};

export class TraceCollector {
  private readonly store: TraceStore;
  private enabled: boolean;
  private readonly log: TraceCollectorInit["logger"];
  private eventCount = 0;

  constructor(init: TraceCollectorInit) {
    this.store = init.store;
    this.enabled = init.enabled;
    this.log = init.logger;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /** Handle llm_input hook. */
  async onLlmInput(event: HookLlmInputEvent): Promise<void> {
    if (!this.enabled) {
      this.log?.debug?.(`${PREFIX} skipped llm_input (disabled)`);
      return;
    }

    this.eventCount++;
    this.log?.debug?.(`${PREFIX} recording llm_input #${this.eventCount} runId=${event.runId} model=${event.model ?? "?"} msgs=${event.messageCount ?? "?"}`);

    const payload: LlmInputPayload = {
      kind: "llm_input",
      model: event.model,
      provider: event.provider,
      // Hash the system prompt instead of storing it raw — privacy first.
      systemPromptHash: event.systemPrompt ? sha256(event.systemPrompt) : undefined,
      messageCount: event.messageCount,
      estimatedTokens: event.estimatedTokens,
    };

    await this.store.append({
      kind: "llm_input",
      runId: event.runId,
      sessionId: event.sessionId,
      skillName: event.activeSkillName,
      skillPath: event.activeSkillPath,
      payload,
    });
  }

  /** Handle llm_output hook. */
  async onLlmOutput(event: HookLlmOutputEvent): Promise<void> {
    if (!this.enabled) {
      this.log?.debug?.(`${PREFIX} skipped llm_output (disabled)`);
      return;
    }

    this.eventCount++;
    this.log?.debug?.(`${PREFIX} recording llm_output #${this.eventCount} runId=${event.runId} success=${event.success} tokens=${event.outputTokens ?? "?"}`);

    const payload: LlmOutputPayload = {
      kind: "llm_output",
      model: event.model,
      provider: event.provider,
      success: event.success,
      outputTokens: event.outputTokens,
      latencyMs: event.latencyMs,
      hasToolUse: event.hasToolUse,
      // Truncate response summary to prevent storing full LLM outputs.
      responseSummary: event.responseSummary ? truncate(event.responseSummary, 500) : undefined,
    };

    await this.store.append({
      kind: "llm_output",
      runId: event.runId,
      sessionId: event.sessionId,
      skillName: event.activeSkillName,
      skillPath: event.activeSkillPath,
      payload,
    });
  }

  /** Handle after_tool_call hook (tool invocation). */
  async onToolCall(event: HookToolCallEvent): Promise<void> {
    if (!this.enabled) return;

    this.eventCount++;
    this.log?.debug?.(`${PREFIX} recording tool_call #${this.eventCount} runId=${event.runId} tool=${event.toolName}`);

    const payload: ToolCallPayload = {
      kind: "tool_call",
      toolName: event.toolName,
      argsSummary: event.argsSummary ? sanitizeArgs(event.argsSummary) : undefined,
    };

    await this.store.append({
      kind: "tool_call",
      runId: event.runId,
      sessionId: event.sessionId,
      skillName: event.activeSkillName,
      skillPath: event.activeSkillPath,
      payload,
    });
  }

  /** Handle after_tool_call hook (tool result). */
  async onToolResult(event: HookToolResultEvent): Promise<void> {
    if (!this.enabled) return;

    this.eventCount++;
    this.log?.debug?.(`${PREFIX} recording tool_result #${this.eventCount} runId=${event.runId} tool=${event.toolName} success=${event.success} duration=${event.durationMs ?? "?"}ms`);

    const payload: ToolResultPayload = {
      kind: "tool_result",
      toolName: event.toolName,
      success: event.success,
      resultSummary: event.resultSummary ? truncate(event.resultSummary, 300) : undefined,
      durationMs: event.durationMs,
    };

    await this.store.append({
      kind: "tool_result",
      runId: event.runId,
      sessionId: event.sessionId,
      skillName: event.activeSkillName,
      skillPath: event.activeSkillPath,
      payload,
    });
  }
}

// -- Sanitization helpers --

/** Truncate a string to maxLen characters, appending "..." if truncated. */
function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen - 3) + "...";
}

/**
 * Basic sanitization for tool arguments: strip anything that looks like
 * a secret, token, or path containing home directory segments.
 */
function sanitizeArgs(args: string): string {
  let sanitized = args;
  // Redact strings that look like tokens/keys (long hex/base64 sequences).
  sanitized = sanitized.replace(/[A-Za-z0-9+/=_-]{40,}/g, "[REDACTED]");
  // Redact home directory paths.
  sanitized = sanitized.replace(/\/Users\/[^/\s]+/g, "~");
  sanitized = sanitized.replace(/\/home\/[^/\s]+/g, "~");
  sanitized = sanitized.replace(/C:\\Users\\[^\\\s]+/g, "~");
  return truncate(sanitized, 500);
}
