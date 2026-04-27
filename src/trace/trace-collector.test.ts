import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OptimizerConfig } from "../types.js";
import { TraceCollector } from "./trace-collector.js";
import { TraceStore } from "./trace-store.js";

const traceConfig: OptimizerConfig["trace"] = {
  enabled: true,
  maxStorageMb: 1,
  retentionDays: 7,
};

let tmpDir: string;
let store: TraceStore;
let collector: TraceCollector;

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "trace-collector-test-"));
  store = new TraceStore({ dataDir: tmpDir, config: traceConfig });
  collector = new TraceCollector({ store, enabled: true });
});

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

describe("TraceCollector.onLlmInput", () => {
  it("stores an llm_input event with hashed system prompt", async () => {
    await collector.onLlmInput({
      runId: "run-1",
      model: "sonnet-4.6",
      provider: "anthropic",
      systemPrompt: "You are a helpful assistant.",
      messageCount: 3,
      activeSkillName: "my-skill",
    });

    const events = await store.query({ kinds: ["llm_input"] });
    expect(events.length).toBe(1);
    const payload = events[0]!.payload;
    expect(payload.kind).toBe("llm_input");
    if (payload.kind === "llm_input") {
      expect(payload.model).toBe("sonnet-4.6");
      // System prompt should be hashed, not stored raw.
      expect(payload.systemPromptHash).toBeTruthy();
      expect(payload.systemPromptHash).not.toBe("You are a helpful assistant.");
      expect(payload.systemPromptHash).toHaveLength(64); // SHA-256 hex.
    }
    expect(events[0]!.skillName).toBe("my-skill");
  });
});

describe("TraceCollector.onLlmOutput", () => {
  it("stores an llm_output event with truncated summary", async () => {
    const longSummary = "A".repeat(1000);
    await collector.onLlmOutput({
      runId: "run-1",
      success: true,
      outputTokens: 200,
      latencyMs: 1500,
      responseSummary: longSummary,
    });

    const events = await store.query({ kinds: ["llm_output"] });
    expect(events.length).toBe(1);
    const payload = events[0]!.payload;
    if (payload.kind === "llm_output") {
      expect(payload.success).toBe(true);
      expect(payload.outputTokens).toBe(200);
      // Summary should be truncated.
      expect(payload.responseSummary!.length).toBeLessThanOrEqual(500);
      expect(payload.responseSummary!.endsWith("...")).toBe(true);
    }
  });
});

describe("TraceCollector.onToolCall", () => {
  it("sanitizes arguments (redacts long tokens and home paths)", async () => {
    const secretArg = `path=/Users/lipingjiang/secret key=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH`;
    await collector.onToolCall({
      runId: "run-1",
      toolName: "bash",
      argsSummary: secretArg,
    });

    const events = await store.query({ kinds: ["tool_call"] });
    expect(events.length).toBe(1);
    const payload = events[0]!.payload;
    if (payload.kind === "tool_call") {
      expect(payload.toolName).toBe("bash");
      // Should NOT contain the original home path.
      expect(payload.argsSummary).not.toContain("/Users/lipingjiang");
      // Should contain ~ as replacement.
      expect(payload.argsSummary).toContain("~");
      // Long token should be redacted.
      expect(payload.argsSummary).toContain("[REDACTED]");
    }
  });
});

describe("TraceCollector.onToolResult", () => {
  it("stores a tool_result event", async () => {
    await collector.onToolResult({
      runId: "run-1",
      toolName: "read_file",
      success: true,
      resultSummary: "Read 150 lines from src/index.ts",
      durationMs: 45,
    });

    const events = await store.query({ kinds: ["tool_result"] });
    expect(events.length).toBe(1);
    const payload = events[0]!.payload;
    if (payload.kind === "tool_result") {
      expect(payload.toolName).toBe("read_file");
      expect(payload.success).toBe(true);
      expect(payload.durationMs).toBe(45);
    }
  });
});

describe("TraceCollector.setEnabled", () => {
  it("silently drops events when disabled", async () => {
    collector.setEnabled(false);
    await collector.onLlmInput({ runId: "run-1" });
    await collector.onLlmOutput({ runId: "run-1", success: true });
    await collector.onToolCall({ runId: "run-1", toolName: "bash" });
    await collector.onToolResult({ runId: "run-1", toolName: "bash", success: true });

    const events = await store.query();
    expect(events).toEqual([]);
  });

  it("resumes collection after re-enabling", async () => {
    collector.setEnabled(false);
    await collector.onLlmInput({ runId: "run-1" });

    collector.setEnabled(true);
    await collector.onLlmInput({ runId: "run-2" });

    const events = await store.query();
    expect(events.length).toBe(1);
    expect(events[0]!.runId).toBe("run-2");
  });
});
