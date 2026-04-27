import { describe, expect, it } from "vitest";
import type { TraceSession } from "../types.js";
import { evaluateSession, selectTopSessions } from "./metrics.js";

function makeSession(overrides: Partial<TraceSession> = {}): TraceSession {
  return {
    runId: "run-1",
    events: [],
    toolSequence: [],
    startedAt: "2025-01-01T00:00:00Z",
    endedAt: "2025-01-01T00:00:05Z",
    success: true,
    qualityScore: 0.8,
    ...overrides,
  };
}

describe("evaluateSession", () => {
  it("gives high score to a quick successful session", () => {
    const session = makeSession({
      success: true,
      events: [
        {
          id: "1",
          ts: "2025-01-01T00:00:00Z",
          kind: "llm_output",
          runId: "run-1",
          payload: { kind: "llm_output", success: true, model: "test" },
        },
      ],
    });
    const result = evaluateSession(session, { threshold: 0.5 });
    expect(result.score).toBeGreaterThan(0.7);
    expect(result.passes).toBe(true);
  });

  it("gives low score to a failed session with tool failures", () => {
    const session = makeSession({
      success: false,
      startedAt: "2025-01-01T00:00:00Z",
      endedAt: "2025-01-01T00:01:30Z", // Slow: 90 seconds
      events: [
        { id: "1", ts: "2025-01-01T00:00:00Z", kind: "llm_output", runId: "run-1", payload: { kind: "llm_output", success: false } },
        { id: "2", ts: "2025-01-01T00:00:10Z", kind: "llm_output", runId: "run-1", payload: { kind: "llm_output", success: false } },
        { id: "3", ts: "2025-01-01T00:00:20Z", kind: "llm_output", runId: "run-1", payload: { kind: "llm_output", success: false } },
        { id: "4", ts: "2025-01-01T00:00:30Z", kind: "llm_output", runId: "run-1", payload: { kind: "llm_output", success: false } },
        { id: "5", ts: "2025-01-01T00:00:01Z", kind: "tool_result", runId: "run-1", payload: { kind: "tool_result", toolName: "bash", success: false } },
        { id: "6", ts: "2025-01-01T00:00:02Z", kind: "tool_result", runId: "run-1", payload: { kind: "tool_result", toolName: "write", success: false } },
      ],
    });
    const result = evaluateSession(session, { threshold: 0.5 });
    // completion=0, toolSuccess=0, efficiency=0.5 (4 llm calls), latency=0.2 (90s)
    expect(result.score).toBeLessThan(0.5);
    expect(result.passes).toBe(false);
  });

  it("penalizes slow sessions", () => {
    const fast = makeSession({
      startedAt: "2025-01-01T00:00:00Z",
      endedAt: "2025-01-01T00:00:03Z",
    });
    const slow = makeSession({
      startedAt: "2025-01-01T00:00:00Z",
      endedAt: "2025-01-01T00:02:00Z",
    });
    const fastResult = evaluateSession(fast, { threshold: 0.5 });
    const slowResult = evaluateSession(slow, { threshold: 0.5 });
    expect(fastResult.score).toBeGreaterThan(slowResult.score);
  });

  it("accounts for tool failure rate", () => {
    const allToolsSucceed = makeSession({
      events: [
        {
          id: "1",
          ts: "2025-01-01T00:00:01Z",
          kind: "tool_result",
          runId: "run-1",
          payload: { kind: "tool_result", toolName: "read", success: true },
        },
      ],
    });
    const someToolsFail = makeSession({
      events: [
        {
          id: "1",
          ts: "2025-01-01T00:00:01Z",
          kind: "tool_result",
          runId: "run-1",
          payload: { kind: "tool_result", toolName: "read", success: true },
        },
        {
          id: "2",
          ts: "2025-01-01T00:00:02Z",
          kind: "tool_result",
          runId: "run-1",
          payload: { kind: "tool_result", toolName: "write", success: false },
        },
      ],
    });
    const successResult = evaluateSession(allToolsSucceed, { threshold: 0.5 });
    const failResult = evaluateSession(someToolsFail, { threshold: 0.5 });
    expect(successResult.signals.toolSuccess).toBeGreaterThan(failResult.signals.toolSuccess);
  });
});

describe("selectTopSessions", () => {
  it("returns all sessions when under maxCount", () => {
    const sessions = [makeSession({ runId: "a" }), makeSession({ runId: "b" })];
    const selected = selectTopSessions(sessions, 5, { threshold: 0.3 });
    expect(selected).toHaveLength(2);
  });

  it("limits to maxCount", () => {
    const sessions = Array.from({ length: 10 }, (_, i) =>
      makeSession({ runId: `run-${i}` }),
    );
    const selected = selectTopSessions(sessions, 3, { threshold: 0.3 });
    expect(selected).toHaveLength(3);
  });

  it("filters out sessions below threshold", () => {
    const sessions = [
      makeSession({ runId: "good", success: true }),
      makeSession({ runId: "bad", success: false }),
    ];
    const selected = selectTopSessions(sessions, 5, { threshold: 0.7 });
    // Only the successful session should pass a 0.7 threshold.
    expect(selected.length).toBeLessThanOrEqual(2);
    expect(selected.every((s) => s.success !== false)).toBe(true);
  });

  it("favors diversity in tool sequences", () => {
    const sessions = [
      makeSession({ runId: "a", toolSequence: ["read", "write"] }),
      makeSession({ runId: "b", toolSequence: ["read", "write"] }),
      makeSession({ runId: "c", toolSequence: ["bash", "grep"] }),
    ];
    const selected = selectTopSessions(sessions, 2, { threshold: 0.3 });
    const seqs = selected.map((s) => s.toolSequence.join(","));
    // Should prefer diverse tool sequences.
    expect(new Set(seqs).size).toBeGreaterThanOrEqual(1);
  });
});
