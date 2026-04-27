import { describe, expect, it } from "vitest";
import type { OptimizerConfig, TraceSession } from "../types.js";
import { detectPatterns } from "./pattern-detector.js";

const defaultCrystConfig: OptimizerConfig["crystallize"] = {
  enabled: true,
  confirmationMode: "suggest",
  minOccurrences: 3,
  minSuccessRate: 0.7,
  windowDays: 30,
  maxCandidates: 10,
};

function makeSession(overrides: Partial<TraceSession> = {}): TraceSession {
  return {
    runId: `run-${Math.random().toString(36).slice(2)}`,
    events: [],
    toolSequence: ["read_file", "write"],
    startedAt: new Date().toISOString(),
    success: true,
    qualityScore: 0.8,
    ...overrides,
  };
}

describe("detectPatterns", () => {
  it("detects a ready pattern when threshold is met", () => {
    const sessions = Array.from({ length: 5 }, () =>
      makeSession({ toolSequence: ["grep", "read_file", "write"] }),
    );
    const result = detectPatterns(sessions, defaultCrystConfig, new Set());
    expect(result.readyPatterns.length).toBeGreaterThanOrEqual(1);
    expect(result.readyPatterns[0]!.occurrenceCount).toBe(5);
  });

  it("excludes sessions with active skills", () => {
    const sessions = [
      makeSession({ skillName: "existing-skill", toolSequence: ["grep"] }),
      makeSession({ skillName: "existing-skill", toolSequence: ["grep"] }),
      makeSession({ skillName: "existing-skill", toolSequence: ["grep"] }),
    ];
    const result = detectPatterns(sessions, defaultCrystConfig, new Set(["existing-skill"]));
    expect(result.readyPatterns).toHaveLength(0);
    expect(result.analyzedCount).toBe(0);
  });

  it("reports emerging patterns below threshold", () => {
    const sessions = [
      makeSession({ toolSequence: ["bash", "grep"] }),
      makeSession({ toolSequence: ["bash", "grep"] }),
    ];
    const result = detectPatterns(sessions, defaultCrystConfig, new Set());
    expect(result.readyPatterns).toHaveLength(0);
    expect(result.emergingPatterns.length).toBeGreaterThanOrEqual(1);
  });

  it("clusters different tool sequences separately", () => {
    const sessions = [
      ...Array.from({ length: 3 }, () => makeSession({ toolSequence: ["read_file"] })),
      ...Array.from({ length: 3 }, () => makeSession({ toolSequence: ["bash"] })),
    ];
    const result = detectPatterns(sessions, defaultCrystConfig, new Set());
    expect(result.readyPatterns.length).toBe(2);
  });

  it("respects minSuccessRate", () => {
    const sessions = [
      makeSession({ toolSequence: ["test"], success: true }),
      makeSession({ toolSequence: ["test"], success: false }),
      makeSession({ toolSequence: ["test"], success: false }),
    ];
    const result = detectPatterns(sessions, defaultCrystConfig, new Set());
    // 1/3 = 33% success rate, below 70% threshold.
    expect(result.readyPatterns).toHaveLength(0);
  });

  it("returns empty for no sessions", () => {
    const result = detectPatterns([], defaultCrystConfig, new Set());
    expect(result.readyPatterns).toHaveLength(0);
    expect(result.emergingPatterns).toHaveLength(0);
    expect(result.analyzedCount).toBe(0);
  });
});
