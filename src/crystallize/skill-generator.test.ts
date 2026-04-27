import { describe, expect, it } from "vitest";
import type { InteractionPattern, TraceSession } from "../types.js";
import {
  buildCandidate,
  buildSkillGenerationPrompt,
  detectSkillRelations,
} from "./skill-generator.js";

function makePattern(overrides: Partial<InteractionPattern> = {}): InteractionPattern {
  return {
    fingerprint: "fp-test",
    intentCluster: "grep+read_file",
    toolSequence: ["grep", "read_file"],
    outputStructure: "information-retrieval",
    occurrenceCount: 5,
    successCount: 4,
    firstSeen: "2025-01-01T00:00:00Z",
    lastSeen: "2025-01-20T00:00:00Z",
    exemplarTraces: [],
    ...overrides,
  };
}

describe("buildSkillGenerationPrompt", () => {
  it("includes pattern stats in the prompt", () => {
    const result = buildSkillGenerationPrompt({
      pattern: makePattern(),
      existingSkillNames: [],
      existingSkillDescriptions: new Map(),
    });
    expect(result.prompt).toContain("5 times");
    expect(result.prompt).toContain("80%"); // 4/5 = 80%
    expect(result.prompt).toContain("grep → read_file");
    expect(result.estimatedTokens).toBeGreaterThan(0);
  });

  it("lists existing skills for dedup awareness", () => {
    const descs = new Map([["pdf", "Generate and read PDF files"]]);
    const result = buildSkillGenerationPrompt({
      pattern: makePattern(),
      existingSkillNames: ["pdf"],
      existingSkillDescriptions: descs,
    });
    expect(result.prompt).toContain("Existing Skills");
    expect(result.prompt).toContain("pdf");
    expect(result.prompt).toContain("Generate and read PDF files");
  });

  it("includes exemplar trace summaries", () => {
    const trace: TraceSession = {
      runId: "r1",
      events: [
        { id: "1", ts: "t", kind: "tool_call", runId: "r1", payload: { kind: "tool_call", toolName: "grep" } },
      ],
      toolSequence: ["grep"],
      startedAt: "2025-01-01T00:00:00Z",
      success: true,
      qualityScore: 0.92,
    };
    const result = buildSkillGenerationPrompt({
      pattern: makePattern({ exemplarTraces: [trace] }),
      existingSkillNames: [],
      existingSkillDescriptions: new Map(),
    });
    expect(result.prompt).toContain("Example 1");
    expect(result.prompt).toContain("0.92");
  });
});

describe("detectSkillRelations", () => {
  it("detects overlapping relationship when tools are mentioned in description", () => {
    const descs = new Map([["code-search", "search code using grep and read_file"]]);
    const relations = detectSkillRelations(
      makePattern({ toolSequence: ["grep", "read_file"] }),
      ["code-search"],
      descs,
    );
    expect(relations.some((r) => r.relationship === "overlapping")).toBe(true);
  });

  it("detects complementary relationship for partial overlap", () => {
    const descs = new Map([["file-editor", "edit files using write and bash"]]);
    const relations = detectSkillRelations(
      makePattern({ toolSequence: ["grep", "read_file", "write"] }),
      ["file-editor"],
      descs,
    );
    expect(relations.some((r) => r.relationship === "complementary")).toBe(true);
  });

  it("returns empty for no related skills", () => {
    const descs = new Map([["unrelated", "manages database connections"]]);
    const relations = detectSkillRelations(makePattern(), ["unrelated"], descs);
    expect(relations).toHaveLength(0);
  });
});

describe("buildCandidate", () => {
  it("parses frontmatter from generated content", () => {
    const content = `---\nname: my-cool-skill\ndescription: "A cool skill for searching"\n---\n\nSearch stuff.`;
    const candidate = buildCandidate({
      pattern: makePattern(),
      generatedContent: content,
      relatedSkills: [],
      confidence: 0.85,
    });
    expect(candidate.proposedName).toBe("my-cool-skill");
    expect(candidate.proposedDescription).toBe("A cool skill for searching");
    expect(candidate.confidence).toBe(0.85);
    expect(candidate.status).toBe("pending");
    expect(candidate.patternFingerprint).toBe("fp-test");
  });

  it("falls back to defaults when frontmatter is missing", () => {
    const candidate = buildCandidate({
      pattern: makePattern(),
      generatedContent: "No frontmatter here, just instructions.",
      relatedSkills: [],
      confidence: 0.6,
    });
    expect(candidate.proposedName).toBe("unnamed-skill");
    expect(candidate.proposedDescription).toBe("Auto-generated skill");
  });

  it("includes estimated frequency", () => {
    const candidate = buildCandidate({
      pattern: makePattern({ occurrenceCount: 10, firstSeen: "2025-01-01T00:00:00Z" }),
      generatedContent: "---\nname: x\ndescription: y\n---\nz",
      relatedSkills: [],
      confidence: 0.9,
    });
    expect(candidate.estimatedFrequency).toContain("~10 times");
  });
});
