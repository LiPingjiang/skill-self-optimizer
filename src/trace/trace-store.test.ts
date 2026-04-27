import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OptimizerConfig } from "../types.js";
import { TraceStore } from "./trace-store.js";

const traceConfig: OptimizerConfig["trace"] = {
  enabled: true,
  maxStorageMb: 1,
  retentionDays: 7,
};

let tmpDir: string;
let store: TraceStore;

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "trace-store-test-"));
  store = new TraceStore({ dataDir: tmpDir, config: traceConfig });
});

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

describe("TraceStore.append", () => {
  it("writes an event and returns it with id and ts", async () => {
    const event = await store.append({
      kind: "llm_input",
      runId: "run-1",
      payload: { kind: "llm_input", model: "test-model" },
    });
    expect(event.id).toBeTruthy();
    expect(event.ts).toBeTruthy();
    expect(event.kind).toBe("llm_input");
    expect(event.runId).toBe("run-1");
  });

  it("persists events to a JSONL file", async () => {
    await store.append({
      kind: "llm_input",
      runId: "run-1",
      payload: { kind: "llm_input" },
    });
    await store.append({
      kind: "llm_output",
      runId: "run-1",
      payload: { kind: "llm_output", success: true },
    });

    const files = await fsp.readdir(tmpDir);
    expect(files.length).toBe(1);
    expect(files[0]!.endsWith(".jsonl")).toBe(true);
  });
});

describe("TraceStore.query", () => {
  it("returns all events in chronological order", async () => {
    await store.append({ kind: "llm_input", runId: "run-1", payload: { kind: "llm_input" } });
    await store.append({ kind: "llm_output", runId: "run-1", payload: { kind: "llm_output", success: true } });
    await store.append({ kind: "tool_call", runId: "run-2", payload: { kind: "tool_call", toolName: "grep" } });

    const events = await store.query();
    expect(events.length).toBe(3);
    // Chronological order.
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.ts >= events[i - 1]!.ts).toBe(true);
    }
  });

  it("filters by skillName", async () => {
    await store.append({
      kind: "llm_input",
      runId: "run-1",
      skillName: "pdf-skill",
      payload: { kind: "llm_input" },
    });
    await store.append({
      kind: "llm_input",
      runId: "run-2",
      skillName: "xlsx-skill",
      payload: { kind: "llm_input" },
    });

    const filtered = await store.query({ skillName: "pdf-skill" });
    expect(filtered.length).toBe(1);
    expect(filtered[0]!.skillName).toBe("pdf-skill");
  });

  it("filters by kind", async () => {
    await store.append({ kind: "llm_input", runId: "run-1", payload: { kind: "llm_input" } });
    await store.append({ kind: "tool_call", runId: "run-1", payload: { kind: "tool_call", toolName: "grep" } });

    const filtered = await store.query({ kinds: ["tool_call"] });
    expect(filtered.length).toBe(1);
    expect(filtered[0]!.kind).toBe("tool_call");
  });

  it("returns empty for empty store", async () => {
    const events = await store.query();
    expect(events).toEqual([]);
  });
});

describe("TraceStore.buildSessions", () => {
  it("groups events by runId into sessions", async () => {
    await store.append({ kind: "llm_input", runId: "run-A", payload: { kind: "llm_input" } });
    await store.append({ kind: "tool_call", runId: "run-A", payload: { kind: "tool_call", toolName: "read_file" } });
    await store.append({ kind: "llm_output", runId: "run-A", payload: { kind: "llm_output", success: true } });
    await store.append({ kind: "llm_input", runId: "run-B", payload: { kind: "llm_input" } });
    await store.append({ kind: "llm_output", runId: "run-B", payload: { kind: "llm_output", success: false } });

    const sessions = await store.buildSessions();
    expect(sessions.length).toBe(2);

    const sessionA = sessions.find((s) => s.runId === "run-A");
    expect(sessionA).toBeDefined();
    expect(sessionA!.events.length).toBe(3);
    expect(sessionA!.success).toBe(true);
    expect(sessionA!.toolSequence).toEqual(["read_file"]);

    const sessionB = sessions.find((s) => s.runId === "run-B");
    expect(sessionB).toBeDefined();
    expect(sessionB!.success).toBe(false);
  });

  it("computes qualityScore from success and tool results", async () => {
    await store.append({ kind: "llm_input", runId: "run-1", payload: { kind: "llm_input" } });
    await store.append({
      kind: "tool_call",
      runId: "run-1",
      payload: { kind: "tool_call", toolName: "write" },
    });
    await store.append({
      kind: "tool_result",
      runId: "run-1",
      payload: { kind: "tool_result", toolName: "write", success: true },
    });
    await store.append({
      kind: "llm_output",
      runId: "run-1",
      payload: { kind: "llm_output", success: true },
    });

    const sessions = await store.buildSessions();
    expect(sessions.length).toBe(1);
    // success=true with 100% tool success → qualityScore = 0.7 + 0.3 * 1.0 = 1.0.
    expect(sessions[0]!.qualityScore).toBe(1.0);
  });

  it("filters sessions by skillName", async () => {
    await store.append({ kind: "llm_input", runId: "run-1", skillName: "pdf", payload: { kind: "llm_input" } });
    await store.append({ kind: "llm_input", runId: "run-2", skillName: "xlsx", payload: { kind: "llm_input" } });

    const sessions = await store.buildSessions({ skillName: "pdf" });
    expect(sessions.length).toBe(1);
    expect(sessions[0]!.runId).toBe("run-1");
  });
});

describe("TraceStore.stats", () => {
  it("reports file count and size", async () => {
    await store.append({ kind: "llm_input", runId: "run-1", payload: { kind: "llm_input" } });
    const stats = await store.stats();
    expect(stats.fileCount).toBe(1);
    expect(stats.totalSizeBytes).toBeGreaterThan(0);
  });

  it("reports zero for empty store", async () => {
    const stats = await store.stats();
    expect(stats.fileCount).toBe(0);
    expect(stats.totalSizeBytes).toBe(0);
  });
});
