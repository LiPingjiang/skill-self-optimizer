import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CrystallizationCandidate, OptimizerConfig } from "../types.js";
import { TraceStore } from "../trace/trace-store.js";
import { CandidateStore } from "./candidate-store.js";
import { Crystallizer } from "./crystallizer.js";

const traceConfig: OptimizerConfig["trace"] = {
  enabled: true,
  maxStorageMb: 1,
  retentionDays: 30,
};

const crystConfig: OptimizerConfig["crystallize"] = {
  enabled: true,
  confirmationMode: "suggest",
  minOccurrences: 2,
  minSuccessRate: 0.5,
  windowDays: 30,
  maxCandidates: 10,
};

let tmpDir: string;
let traceDir: string;
let candidateDir: string;
let skillOutputDir: string;
let traceStore: TraceStore;
let candidateStore: CandidateStore;
let crystallizer: Crystallizer;

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "crystallizer-test-"));
  traceDir = path.join(tmpDir, "traces");
  candidateDir = path.join(tmpDir, "candidates");
  skillOutputDir = path.join(tmpDir, "skills");
  await fsp.mkdir(traceDir, { recursive: true });
  await fsp.mkdir(candidateDir, { recursive: true });
  await fsp.mkdir(skillOutputDir, { recursive: true });

  traceStore = new TraceStore({ dataDir: traceDir, config: traceConfig });
  candidateStore = new CandidateStore(candidateDir);
  crystallizer = new Crystallizer({
    traceStore,
    candidateStore,
    config: crystConfig,
    skillOutputDir,
  });
});

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

/** Helper: seed the trace store with skillless sessions. */
async function seedSkilllessSessions(count: number, toolName = "grep") {
  for (let i = 0; i < count; i++) {
    const runId = `run-${i}`;
    await traceStore.append({
      kind: "llm_input",
      runId,
      payload: { kind: "llm_input", model: "test" },
    });
    await traceStore.append({
      kind: "tool_call",
      runId,
      payload: { kind: "tool_call", toolName },
    });
    await traceStore.append({
      kind: "tool_result",
      runId,
      payload: { kind: "tool_result", toolName, success: true },
    });
    await traceStore.append({
      kind: "llm_output",
      runId,
      payload: { kind: "llm_output", success: true },
    });
  }
}

/** Fake LLM that returns a valid SKILL.md content. */
const fakeLlm = async (_prompt: string) =>
  `---\nname: auto-grep\ndescription: "Automatically search codebases"\n---\n\nUse grep to find code patterns.`;

describe("Crystallizer.run", () => {
  it("returns empty when disabled", async () => {
    const disabledCrystallizer = new Crystallizer({
      traceStore,
      candidateStore,
      config: { ...crystConfig, enabled: false },
      skillOutputDir,
    });
    const result = await disabledCrystallizer.run(new Set(), new Map(), fakeLlm);
    expect(result.newCandidates).toHaveLength(0);
    expect(result.analyzedCount).toBe(0);
  });

  it("detects patterns and generates candidates from skillless traces", async () => {
    await seedSkilllessSessions(3);
    const result = await crystallizer.run(new Set(), new Map(), fakeLlm);
    expect(result.analyzedCount).toBe(3);
    expect(result.newCandidates.length).toBeGreaterThanOrEqual(1);
    expect(result.newCandidates[0]!.status).toBe("pending");
    expect(result.newCandidates[0]!.proposedName).toBe("auto-grep");
  });

  it("skips patterns for already-existing skills", async () => {
    await seedSkilllessSessions(3, "read_file");
    // Simulate that sessions used a skill named "read_file" that exists.
    // Actually, the sessions above have no skillName, so they should be detected.
    // Let's add sessions WITH a skill name to show filtering.
    for (let i = 0; i < 3; i++) {
      await traceStore.append({
        kind: "llm_input",
        runId: `skilled-${i}`,
        skillName: "existing-skill",
        payload: { kind: "llm_input" },
      });
      await traceStore.append({
        kind: "llm_output",
        runId: `skilled-${i}`,
        skillName: "existing-skill",
        payload: { kind: "llm_output", success: true },
      });
    }

    const result = await crystallizer.run(new Set(["existing-skill"]), new Map(), fakeLlm);
    // The skilled sessions should be excluded from pattern detection.
    // Only the 3 skillless sessions should be analyzed.
    expect(result.analyzedCount).toBe(3);
  });

  it("respects maxCandidates limit", async () => {
    // Seed many different patterns.
    await seedSkilllessSessions(3, "grep");
    await seedSkilllessSessions(3, "bash");
    await seedSkilllessSessions(3, "write");

    const limitedCrystallizer = new Crystallizer({
      traceStore,
      candidateStore,
      config: { ...crystConfig, maxCandidates: 1 },
      skillOutputDir,
    });

    const result = await limitedCrystallizer.run(new Set(), new Map(), fakeLlm);
    expect(result.newCandidates.length).toBeLessThanOrEqual(1);
  });
});

describe("Crystallizer.accept", () => {
  it("writes SKILL.md for a pending candidate", async () => {
    await seedSkilllessSessions(3);
    const result = await crystallizer.run(new Set(), new Map(), fakeLlm);
    expect(result.newCandidates.length).toBeGreaterThan(0);

    const candidate = result.newCandidates[0]!;
    const acceptResult = await crystallizer.accept(candidate.id);
    expect("skillPath" in acceptResult).toBe(true);

    if ("skillPath" in acceptResult) {
      const content = await fsp.readFile(acceptResult.skillPath, "utf8");
      expect(content).toContain("auto-grep");
    }

    // Candidate should now be accepted in the store.
    const loaded = await candidateStore.load(candidate.id);
    expect(loaded?.status).toBe("accepted");
  });

  it("returns error for non-existent candidate", async () => {
    const result = await crystallizer.accept("non-existent");
    expect("error" in result).toBe(true);
  });
});

describe("Crystallizer.reject", () => {
  it("marks a candidate as rejected", async () => {
    await seedSkilllessSessions(3);
    const result = await crystallizer.run(new Set(), new Map(), fakeLlm);
    const candidate = result.newCandidates[0]!;

    const rejected = await crystallizer.reject(candidate.id);
    expect(rejected).toBe(true);

    const loaded = await candidateStore.load(candidate.id);
    expect(loaded?.status).toBe("rejected");
  });

  it("prevents rejected pattern from being re-proposed", async () => {
    await seedSkilllessSessions(3);
    const firstResult = await crystallizer.run(new Set(), new Map(), fakeLlm);
    expect(firstResult.newCandidates.length).toBeGreaterThan(0);

    // Reject the candidate.
    await crystallizer.reject(firstResult.newCandidates[0]!.id);

    // Run again — the same pattern should not produce a new candidate.
    const secondResult = await crystallizer.run(new Set(), new Map(), fakeLlm);
    expect(secondResult.newCandidates).toHaveLength(0);
  });
});

describe("CandidateStore", () => {
  it("saves and loads a candidate", async () => {
    const candidate: CrystallizationCandidate = {
      id: "test-123",
      proposedName: "test-skill",
      proposedDescription: "A test skill",
      proposedContent: "---\nname: test-skill\n---\nHello",
      confidence: 0.9,
      patternFingerprint: "abc123",
      sourceTraceIds: ["run-1"],
      relatedSkills: [],
      createdAt: new Date().toISOString(),
      status: "pending",
    };

    await candidateStore.save(candidate);
    const loaded = await candidateStore.load("test-123");
    expect(loaded).toBeDefined();
    expect(loaded!.proposedName).toBe("test-skill");
    expect(loaded!.status).toBe("pending");
  });

  it("lists candidates by status", async () => {
    const makeCand = (id: string, status: CrystallizationCandidate["status"]): CrystallizationCandidate => ({
      id,
      proposedName: `skill-${id}`,
      proposedDescription: "test",
      proposedContent: "test",
      confidence: 0.8,
      patternFingerprint: id,
      sourceTraceIds: [],
      relatedSkills: [],
      createdAt: new Date().toISOString(),
      status,
    });

    await candidateStore.save(makeCand("a", "pending"));
    await candidateStore.save(makeCand("b", "accepted"));
    await candidateStore.save(makeCand("c", "rejected"));

    const pending = await candidateStore.list("pending");
    expect(pending.length).toBe(1);
    expect(pending[0]!.id).toBe("a");

    const all = await candidateStore.list();
    expect(all.length).toBe(3);
  });

  it("getRejectedFingerprints returns rejected pattern hashes", async () => {
    const cand: CrystallizationCandidate = {
      id: "rej-1",
      proposedName: "x",
      proposedDescription: "x",
      proposedContent: "x",
      confidence: 0.5,
      patternFingerprint: "fp-rejected",
      sourceTraceIds: [],
      relatedSkills: [],
      createdAt: new Date().toISOString(),
      status: "rejected",
    };
    await candidateStore.save(cand);

    const fps = await candidateStore.getRejectedFingerprints();
    expect(fps.has("fp-rejected")).toBe(true);
  });
});
