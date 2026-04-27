import { describe, expect, it } from "vitest";
import type { TraceSession } from "../types.js";
import { buildInstructionProposalPrompt, detectWeaknessPatterns } from "./instruction-proposer.js";

function makeSession(overrides: Partial<TraceSession> = {}): TraceSession {
  return {
    runId: "run-1",
    events: [],
    toolSequence: [],
    startedAt: new Date().toISOString(),
    success: true,
    qualityScore: 0.8,
    ...overrides,
  };
}

describe("buildInstructionProposalPrompt", () => {
  it("produces a prompt containing skill name and original instructions", () => {
    const result = buildInstructionProposalPrompt({
      skillName: "pdf-generator",
      originalInstructions: "Generate PDF files from markdown.",
      traceSessions: [makeSession()],
      demos: [],
    });
    expect(result.prompt).toContain("pdf-generator");
    expect(result.prompt).toContain("Generate PDF files from markdown.");
    expect(result.estimatedTokens).toBeGreaterThan(0);
  });

  it("includes success/failure counts", () => {
    const sessions = [
      makeSession({ success: true }),
      makeSession({ success: true }),
      makeSession({ success: false }),
    ];
    const result = buildInstructionProposalPrompt({
      skillName: "test",
      originalInstructions: "Do stuff.",
      traceSessions: sessions,
      demos: [],
    });
    expect(result.prompt).toContain("Successful: 2/3");
    expect(result.prompt).toContain("Failed: 1/3");
  });

  it("includes tool usage frequencies", () => {
    const sessions = [
      makeSession({ toolSequence: ["read_file", "write", "read_file"] }),
      makeSession({ toolSequence: ["read_file"] }),
    ];
    const result = buildInstructionProposalPrompt({
      skillName: "test",
      originalInstructions: "Do stuff.",
      traceSessions: sessions,
      demos: [],
    });
    expect(result.prompt).toContain("read_file (3x)");
  });

  it("includes weakness patterns when provided", () => {
    const result = buildInstructionProposalPrompt({
      skillName: "test",
      originalInstructions: "Do stuff.",
      traceSessions: [makeSession()],
      demos: [],
      weaknessPatterns: ["High tool failure rate (40%)"],
    });
    expect(result.prompt).toContain("Observed Weaknesses");
    expect(result.prompt).toContain("High tool failure rate (40%)");
  });

  it("includes few-shot examples", () => {
    const result = buildInstructionProposalPrompt({
      skillName: "test",
      originalInstructions: "Do stuff.",
      traceSessions: [makeSession()],
      demos: [
        { input: "Read the config file", output: "Used read_file → returned JSON", qualityScore: 0.95 },
      ],
    });
    expect(result.prompt).toContain("Best Interaction Examples");
    expect(result.prompt).toContain("Read the config file");
    expect(result.prompt).toContain("quality: 0.95");
  });
});

describe("detectWeaknessPatterns", () => {
  it("detects high tool failure rate", () => {
    const session = makeSession({
      events: [
        { id: "1", ts: "2025-01-01T00:00:00Z", kind: "tool_result", runId: "run-1", payload: { kind: "tool_result", toolName: "bash", success: false } },
        { id: "2", ts: "2025-01-01T00:00:01Z", kind: "tool_result", runId: "run-1", payload: { kind: "tool_result", toolName: "bash", success: false } },
        { id: "3", ts: "2025-01-01T00:00:02Z", kind: "tool_result", runId: "run-1", payload: { kind: "tool_result", toolName: "read_file", success: true } },
      ],
    });
    const patterns = detectWeaknessPatterns([session]);
    expect(patterns.some((p) => p.includes("tool failure rate"))).toBe(true);
    expect(patterns.some((p) => p.includes("bash"))).toBe(true);
  });

  it("detects excessive LLM round-trips", () => {
    const events = Array.from({ length: 6 }, (_, i) => ({
      id: `${i}`,
      ts: `2025-01-01T00:00:0${i}Z`,
      kind: "llm_output" as const,
      runId: "run-1",
      payload: { kind: "llm_output" as const, success: true },
    }));
    const session = makeSession({ events });
    const patterns = detectWeaknessPatterns([session]);
    expect(patterns.some((p) => p.includes("round-trips"))).toBe(true);
  });

  it("returns empty for healthy sessions", () => {
    const session = makeSession({
      success: true,
      events: [
        { id: "1", ts: "2025-01-01T00:00:00Z", kind: "tool_result", runId: "run-1", payload: { kind: "tool_result", toolName: "read_file", success: true } },
        { id: "2", ts: "2025-01-01T00:00:01Z", kind: "llm_output", runId: "run-1", payload: { kind: "llm_output", success: true } },
      ],
      startedAt: "2025-01-01T00:00:00Z",
      endedAt: "2025-01-01T00:00:05Z",
    });
    const patterns = detectWeaknessPatterns([session]);
    expect(patterns).toHaveLength(0);
  });
});
