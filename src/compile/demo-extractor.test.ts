import { describe, expect, it } from "vitest";
import type { TraceEvent, TraceSession } from "../types.js";
import { extractDemo, extractDemos } from "./demo-extractor.js";

function makeEvent(overrides: Partial<TraceEvent>): TraceEvent {
  return {
    id: "e-" + Math.random().toString(36).slice(2),
    ts: new Date().toISOString(),
    kind: "llm_input",
    runId: "run-1",
    payload: { kind: "llm_input" },
    ...overrides,
  };
}

function makeSession(overrides: Partial<TraceSession> = {}): TraceSession {
  return {
    runId: "run-1",
    events: [
      makeEvent({ kind: "llm_input", payload: { kind: "llm_input", model: "test" } }),
      makeEvent({ kind: "tool_call", payload: { kind: "tool_call", toolName: "read_file" } }),
      makeEvent({
        kind: "tool_result",
        payload: { kind: "tool_result", toolName: "read_file", success: true, resultSummary: "Read 50 lines" },
      }),
      makeEvent({
        kind: "llm_output",
        payload: { kind: "llm_output", success: true, responseSummary: "Here is the file content." },
      }),
    ],
    toolSequence: ["read_file"],
    startedAt: new Date().toISOString(),
    success: true,
    qualityScore: 0.9,
    ...overrides,
  };
}

describe("extractDemo", () => {
  it("extracts a demo from a successful session", () => {
    const demo = extractDemo(makeSession());
    expect(demo).toBeDefined();
    expect(demo!.input).toContain("read_file");
    expect(demo!.output).toContain("read_file");
    expect(demo!.qualityScore).toBe(0.9);
  });

  it("returns undefined for failed sessions", () => {
    const demo = extractDemo(makeSession({ success: false }));
    expect(demo).toBeUndefined();
  });

  it("returns undefined for sessions with fewer than 2 events", () => {
    const demo = extractDemo(
      makeSession({
        events: [makeEvent({ kind: "llm_input", payload: { kind: "llm_input" } })],
      }),
    );
    expect(demo).toBeUndefined();
  });

  it("returns undefined when no tool calls are present", () => {
    const demo = extractDemo(
      makeSession({
        events: [
          makeEvent({ kind: "llm_input", payload: { kind: "llm_input" } }),
          makeEvent({ kind: "llm_output", payload: { kind: "llm_output", success: true } }),
        ],
        toolSequence: [],
      }),
    );
    expect(demo).toBeUndefined();
  });

  it("includes skill name in label when available", () => {
    const demo = extractDemo(makeSession({ skillName: "pdf-generator" }));
    expect(demo).toBeDefined();
    expect(demo!.label).toContain("pdf-generator");
  });
});

describe("extractDemos", () => {
  it("respects maxCount", () => {
    const sessions = Array.from({ length: 10 }, () => makeSession({ runId: `run-${Math.random()}` }));
    const demos = extractDemos(sessions, 3);
    expect(demos.length).toBeLessThanOrEqual(3);
  });

  it("deduplicates by input similarity", () => {
    // Two identical sessions should produce only one demo.
    const s1 = makeSession({ runId: "run-a" });
    const s2 = makeSession({ runId: "run-b" });
    const demos = extractDemos([s1, s2], 5);
    expect(demos.length).toBe(1);
  });

  it("returns empty for all-failed sessions", () => {
    const sessions = [
      makeSession({ success: false, runId: "run-a" }),
      makeSession({ success: false, runId: "run-b" }),
    ];
    const demos = extractDemos(sessions, 5);
    expect(demos).toHaveLength(0);
  });
});
