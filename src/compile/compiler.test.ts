import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OverlayManager } from "../overlay/overlay-manager.js";
import { TraceStore } from "../trace/trace-store.js";
import type { OptimizerConfig } from "../types.js";
import { Compiler, type CompileResult } from "./compiler.js";

const config: OptimizerConfig = {
  trace: { enabled: true, maxStorageMb: 1, retentionDays: 30 },
  compile: {
    autoCompile: true,
    minTracesPerSkill: 3,
    qualityThreshold: 0.3,
    maxDemos: 3,
    maxCompileTokens: 100_000,
  },
  crystallize: {
    enabled: false,
    confirmationMode: "manual",
    minOccurrences: 3,
    minSuccessRate: 0.7,
    windowDays: 30,
    maxCandidates: 10,
  },
};

let tmpDir: string;
let traceDir: string;
let overlayDir: string;
let traceStore: TraceStore;
let overlayManager: OverlayManager;
let compiler: Compiler;

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "compiler-test-"));
  traceDir = path.join(tmpDir, "traces");
  overlayDir = path.join(tmpDir, "overlays");
  await fsp.mkdir(traceDir, { recursive: true });
  await fsp.mkdir(overlayDir, { recursive: true });

  traceStore = new TraceStore({ dataDir: traceDir, config: config.trace });
  overlayManager = new OverlayManager();
  compiler = new Compiler({ traceStore, overlayManager, config });
});

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

/** Seed sessions for a given skill. */
async function seedSessions(skillName: string, count: number) {
  for (let i = 0; i < count; i++) {
    const runId = `${skillName}-run-${i}`;
    await traceStore.append({
      kind: "llm_input",
      runId,
      skillName,
      payload: { kind: "llm_input", model: "test" },
    });
    await traceStore.append({
      kind: "tool_call",
      runId,
      skillName,
      payload: { kind: "tool_call", toolName: "read_file" },
    });
    await traceStore.append({
      kind: "tool_result",
      runId,
      skillName,
      payload: { kind: "tool_result", toolName: "read_file", success: true },
    });
    await traceStore.append({
      kind: "llm_output",
      runId,
      skillName,
      payload: { kind: "llm_output", success: true },
    });
  }
}

const fakeLlm = async (_prompt: string) => "Improved instructions: always verify file existence before reading.";

describe("Compiler.compile", () => {
  it("returns insufficient_traces when not enough data", async () => {
    await seedSessions("my-skill", 1);
    const skillDir = path.join(overlayDir, "my-skill");
    await fsp.mkdir(skillDir, { recursive: true });

    const result = await compiler.compile(
      { skillName: "my-skill", skillDir, skillContent: "# My Skill\nDo stuff." },
      fakeLlm,
    );
    expect(result.status).toBe("insufficient_traces");
    if (result.status === "insufficient_traces") {
      expect(result.traceCount).toBe(1);
      expect(result.required).toBe(3);
    }
  });

  it("compiles successfully with enough traces", async () => {
    await seedSessions("my-skill", 5);
    const skillDir = path.join(overlayDir, "my-skill");
    await fsp.mkdir(skillDir, { recursive: true });

    const result: CompileResult = await compiler.compile(
      { skillName: "my-skill", skillDir, skillContent: "# My Skill\nDo stuff." },
      fakeLlm,
    );
    expect(result.status).toBe("compiled");
    if (result.status === "compiled") {
      expect(result.overlay.schemaVersion).toBe(1);
      expect(result.overlay.traceCount).toBe(5);
      expect(result.sessionCount).toBe(5);
      expect(result.overlay.optimizedInstructions).toContain("Improved instructions");
    }

    // Overlay file should exist on disk.
    const overlayPath = path.join(skillDir, ".compiled", "overlay.json");
    const exists = await fsp.access(overlayPath).then(() => true).catch(() => false);
    expect(exists).toBe(true);
  });

  it("skips when existing overlay is fresh and few new traces", async () => {
    await seedSessions("my-skill", 5);
    const skillDir = path.join(overlayDir, "my-skill");
    await fsp.mkdir(skillDir, { recursive: true });
    const skillContent = "# My Skill\nDo stuff.";

    // First compile.
    const first = await compiler.compile(
      { skillName: "my-skill", skillDir, skillContent },
      fakeLlm,
    );
    expect(first.status).toBe("compiled");

    // Second compile with no new traces.
    const second = await compiler.compile(
      { skillName: "my-skill", skillDir, skillContent },
      fakeLlm,
    );
    expect(second.status).toBe("skipped");
  });
});

describe("Compiler.findCompilableSkills", () => {
  it("returns skills that have enough traces", async () => {
    await seedSessions("skill-a", 5);
    await seedSessions("skill-b", 1);

    const compilable = await compiler.findCompilableSkills();
    expect(compilable.length).toBe(1);
    expect(compilable[0]!.skillName).toBe("skill-a");
    expect(compilable[0]!.traceCount).toBe(5);
  });

  it("returns empty for no skill-tagged sessions", async () => {
    // Seed sessions without skillName.
    for (let i = 0; i < 5; i++) {
      await traceStore.append({
        kind: "llm_input",
        runId: `run-${i}`,
        payload: { kind: "llm_input" },
      });
    }
    const compilable = await compiler.findCompilableSkills();
    expect(compilable).toHaveLength(0);
  });
});
