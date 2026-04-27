/**
 * CLI command handlers for the skill-self-optimizer plugin.
 *
 * These functions implement the logic behind each `openclaw optimizer` subcommand.
 * They receive pre-constructed dependencies and return structured results
 * that the plugin entry point formats for output.
 */
import type { Compiler, CompileTarget } from "../compile/compiler.js";
import type { Crystallizer } from "../crystallize/crystallizer.js";
import type { OverlayManager } from "../overlay/overlay-manager.js";
import type { TraceStore } from "../trace/trace-store.js";
import type { LlmInvokeFn } from "../compile/compiler.js";

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export type StatusResult = {
  trace: {
    enabled: boolean;
    fileCount: number;
    totalSizeMb: number;
  };
  compile: {
    compilableSkills: Array<{
      skillName: string;
      traceCount: number;
      avgQuality: number;
    }>;
  };
  crystallize: {
    pendingCandidates: number;
    emergingPatterns: number;
  };
};

export async function statusCommand(deps: {
  traceStore: TraceStore;
  compiler: Compiler;
  crystallizer: Crystallizer;
  traceEnabled: boolean;
}): Promise<StatusResult> {
  const stats = await deps.traceStore.stats();
  const compilable = await deps.compiler.findCompilableSkills();
  const pending = await deps.crystallizer.listPending();

  return {
    trace: {
      enabled: deps.traceEnabled,
      fileCount: stats.fileCount,
      totalSizeMb: Number((stats.totalSizeBytes / (1024 * 1024)).toFixed(2)),
    },
    compile: {
      compilableSkills: compilable,
    },
    crystallize: {
      pendingCandidates: pending.length,
      emergingPatterns: 0, // Filled by a full detection run.
    },
  };
}

// ---------------------------------------------------------------------------
// Compile
// ---------------------------------------------------------------------------

export type CompileCommandResult = {
  results: Array<{
    skillName: string;
    status: string;
    traceCount?: number;
    demoCount?: number;
    message?: string;
  }>;
};

export async function compileCommand(deps: {
  compiler: Compiler;
  targets: CompileTarget[];
  invokeLlm: LlmInvokeFn;
}): Promise<CompileCommandResult> {
  const results: CompileCommandResult["results"] = [];

  for (const target of deps.targets) {
    const result = await deps.compiler.compile(target, deps.invokeLlm);

    switch (result.status) {
      case "compiled":
        results.push({
          skillName: target.skillName,
          status: "compiled",
          traceCount: result.sessionCount,
          demoCount: result.demos.length,
          message: `Overlay written with ${result.demos.length} demos from ${result.sessionCount} traces`,
        });
        break;
      case "insufficient_traces":
        results.push({
          skillName: target.skillName,
          status: "insufficient_traces",
          traceCount: result.traceCount,
          message: `Need ${result.required} traces, have ${result.traceCount}`,
        });
        break;
      case "no_improvement":
        results.push({
          skillName: target.skillName,
          status: "no_improvement",
          message: result.reason,
        });
        break;
      case "skipped":
        results.push({
          skillName: target.skillName,
          status: "skipped",
          message: result.reason,
        });
        break;
    }
  }

  return { results };
}

// ---------------------------------------------------------------------------
// Candidates (list/accept/reject)
// ---------------------------------------------------------------------------

export async function candidatesCommand(deps: {
  crystallizer: Crystallizer;
}): Promise<{
  candidates: Array<{
    id: string;
    name: string;
    description: string;
    confidence: number;
    sourceTraces: number;
    createdAt: string;
  }>;
}> {
  const pending = await deps.crystallizer.listPending();
  return {
    candidates: pending.map((c) => ({
      id: c.id,
      name: c.proposedName,
      description: c.proposedDescription,
      confidence: c.confidence,
      sourceTraces: c.sourceTraceIds.length,
      createdAt: c.createdAt,
    })),
  };
}

export async function acceptCommand(deps: {
  crystallizer: Crystallizer;
  candidateId: string;
}): Promise<{ success: boolean; skillPath?: string; error?: string }> {
  const result = await deps.crystallizer.accept(deps.candidateId);
  if ("skillPath" in result) {
    return { success: true, skillPath: result.skillPath };
  }
  return { success: false, error: result.error };
}

export async function rejectCommand(deps: {
  crystallizer: Crystallizer;
  candidateId: string;
}): Promise<{ success: boolean }> {
  const success = await deps.crystallizer.reject(deps.candidateId);
  return { success };
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export type HistoryEntry = {
  type: "compile" | "crystallize";
  skillName: string;
  timestamp: string;
  details: string;
};

export async function historyCommand(deps: {
  overlayManager: OverlayManager;
  crystallizer: Crystallizer;
  skillDirs: Array<{ name: string; dir: string }>;
}): Promise<{ entries: HistoryEntry[] }> {
  const entries: HistoryEntry[] = [];

  // Collect compilation history from overlay files.
  for (const skill of deps.skillDirs) {
    const result = await deps.overlayManager.read(skill.dir);
    if (result.status === "found" || result.status === "stale") {
      const overlay = result.overlay;
      entries.push({
        type: "compile",
        skillName: skill.name,
        timestamp: overlay.compiledAt,
        details: `Compiled from ${overlay.traceCount} traces, avg quality ${overlay.avgQualityScore.toFixed(2)}`,
      });
    }
  }

  // Collect crystallization history from candidate store.
  const allCandidates = await deps.crystallizer.listPending();
  // Also load accepted candidates via the store.
  for (const candidate of allCandidates) {
    entries.push({
      type: "crystallize",
      skillName: candidate.proposedName,
      timestamp: candidate.createdAt,
      details: `Candidate (${candidate.status}), confidence ${candidate.confidence.toFixed(2)}`,
    });
  }

  return {
    entries: entries.sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
    ),
  };
}
