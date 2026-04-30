/**
 * AutoRunner — orchestrates automatic compilation and crystallization.
 *
 * Triggered by agent_end / session_end hooks, the runner debounces rapid
 * successive events and runs the optimization pipeline in the background.
 * It prevents concurrent runs and respects configuration gates.
 *
 * Design decisions:
 * - Debounce: agent_end fires every turn; we wait for a quiet period before running.
 * - Concurrency: only one optimization run at a time per plugin instance.
 * - Errors: non-fatal — optimization failures must never break the main agent flow.
 * - Skill discovery: reads the user's skill directory to find existing skills for
 *   both compilation targets and dedup during crystallization.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { LlmInvokeFn } from "../compile/compiler.js";
import type { Compiler, CompileTarget } from "../compile/compiler.js";
import type { Crystallizer } from "../crystallize/crystallizer.js";
import type { OverlayManager } from "../overlay/overlay-manager.js";
import type { OptimizerConfig } from "../types.js";

const PREFIX = "[skill-self-optimizer:auto]";

type Logger = {
  debug?: (msg: string) => void;
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

export type AutoRunnerInit = {
  compiler: Compiler;
  crystallizer: Crystallizer;
  overlayManager: OverlayManager;
  config: OptimizerConfig;
  invokeLlm: LlmInvokeFn;
  /** User's skill directory where skills live and new ones are written. */
  skillDir: string;
  logger?: Logger;
  /** Debounce delay in ms after the last agent_end before running. Default: 5000. */
  debounceMs?: number;
};

export type AutoRunResult = {
  /** Whether the run actually executed (false if debounced/skipped). */
  ran: boolean;
  compile?: {
    attempted: number;
    compiled: number;
    skipped: number;
  };
  crystallize?: {
    newCandidates: number;
    emergingCount: number;
    analyzedCount: number;
  };
  error?: string;
};

export class AutoRunner {
  private readonly compiler: Compiler;
  private readonly crystallizer: Crystallizer;
  private readonly overlayManager: OverlayManager;
  private readonly config: OptimizerConfig;
  private readonly invokeLlm: LlmInvokeFn;
  private readonly skillDir: string;
  private readonly log?: Logger;
  private readonly debounceMs: number;

  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private pendingRun = false;

  constructor(init: AutoRunnerInit) {
    this.compiler = init.compiler;
    this.crystallizer = init.crystallizer;
    this.overlayManager = init.overlayManager;
    this.config = init.config;
    this.invokeLlm = init.invokeLlm;
    this.skillDir = init.skillDir;
    this.log = init.logger;
    this.debounceMs = init.debounceMs ?? 5_000;
  }

  /**
   * Signal that an agent run has ended. Debounces and schedules an
   * optimization run after the quiet period.
   */
  onAgentEnd(): void {
    this.scheduleRun();
  }

  /**
   * Signal that a session has ended. This is a stronger trigger —
   * schedule with shorter debounce since the session is closing.
   */
  onSessionEnd(): void {
    this.scheduleRun();
  }

  /**
   * Force an immediate run (used by CLI or explicit triggers).
   * Skips debouncing but still respects the concurrency lock.
   */
  async runNow(): Promise<AutoRunResult> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    return this.executeRun();
  }

  /** Cancel any pending debounced run. */
  cancel(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.pendingRun = false;
  }

  /** Whether a run is currently in progress. */
  get isRunning(): boolean {
    return this.running;
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private scheduleRun(): void {
    // If already running, mark that another run is needed after this one.
    if (this.running) {
      this.pendingRun = true;
      this.log?.debug?.(`${PREFIX} run in progress, will re-run after completion`);
      return;
    }

    // Reset the debounce timer.
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.executeRun().catch((err) => {
        this.log?.error(`${PREFIX} unhandled error in auto-run: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.debounceMs);
  }

  private async executeRun(): Promise<AutoRunResult> {
    if (this.running) {
      this.log?.debug?.(`${PREFIX} skipping: already running`);
      return { ran: false };
    }

    this.running = true;
    this.log?.info(`${PREFIX} starting optimization run`);

    try {
      const result: AutoRunResult = { ran: true };

      // Phase 1: Compile existing skills that have enough traces.
      if (this.config.compile.autoCompile) {
        result.compile = await this.runCompilation();
      }

      // Phase 2: Crystallize new skills from recurring patterns.
      if (this.config.crystallize.enabled) {
        result.crystallize = await this.runCrystallization();
      }

      this.log?.info(`${PREFIX} optimization run complete: compile=${JSON.stringify(result.compile)}, crystallize=${JSON.stringify(result.crystallize)}`);
      return result;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log?.error(`${PREFIX} optimization run failed: ${errMsg}`);
      return { ran: true, error: errMsg };
    } finally {
      this.running = false;

      // If another trigger came in during execution, re-schedule.
      if (this.pendingRun) {
        this.pendingRun = false;
        this.scheduleRun();
      }
    }
  }

  private async runCompilation(): Promise<AutoRunResult["compile"]> {
    const compilable = await this.compiler.findCompilableSkills();
    this.log?.info(`${PREFIX} found ${compilable.length} compilable skills`);

    if (compilable.length === 0) {
      return { attempted: 0, compiled: 0, skipped: 0 };
    }

    let compiled = 0;
    let skipped = 0;

    for (const skill of compilable) {
      try {
        const target = await this.resolveCompileTarget(skill.skillName);
        if (!target) {
          this.log?.debug?.(`${PREFIX} skill "${skill.skillName}" not found on disk, skipping`);
          skipped++;
          continue;
        }

        const result = await this.compiler.compile(target, this.invokeLlm);
        if (result.status === "compiled") {
          compiled++;
          this.log?.info(`${PREFIX} compiled "${skill.skillName}": ${result.sessionCount} sessions, ${result.demos.length} demos`);
        } else {
          skipped++;
          this.log?.debug?.(`${PREFIX} compile "${skill.skillName}": ${result.status}`);
        }
      } catch (err) {
        skipped++;
        this.log?.error(`${PREFIX} compile "${skill.skillName}" failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { attempted: compilable.length, compiled, skipped };
  }

  private async runCrystallization(): Promise<AutoRunResult["crystallize"]> {
    // Discover existing skill names for dedup.
    const { skillNames, skillDescriptions } = await this.discoverExistingSkills();
    this.log?.debug?.(`${PREFIX} discovered ${skillNames.size} existing skills for dedup`);

    const result = await this.crystallizer.run(
      skillNames,
      skillDescriptions,
      this.invokeLlm,
    );

    if (result.newCandidates.length > 0) {
      this.log?.info(`${PREFIX} crystallized ${result.newCandidates.length} new candidates`);
      for (const c of result.newCandidates) {
        this.log?.info(`${PREFIX}   candidate: "${c.proposedName}" (confidence=${c.confidence.toFixed(2)})`);
      }

      // In auto mode, accept high-confidence candidates automatically.
      if (this.config.crystallize.confirmationMode === "auto") {
        for (const c of result.newCandidates) {
          if (c.confidence >= 0.75) {
            const acceptResult = await this.crystallizer.accept(c.id);
            if ("skillPath" in acceptResult) {
              this.log?.info(`${PREFIX}   auto-accepted: "${c.proposedName}" -> ${acceptResult.skillPath}`);
            }
          }
        }
      }
    }

    return {
      newCandidates: result.newCandidates.length,
      emergingCount: result.emergingCount,
      analyzedCount: result.analyzedCount,
    };
  }

  /**
   * Resolve a CompileTarget for a skill by finding its SKILL.md on disk.
   */
  private async resolveCompileTarget(skillName: string): Promise<CompileTarget | undefined> {
    const skillDir = path.join(this.skillDir, skillName);
    const skillPath = path.join(skillDir, "SKILL.md");

    try {
      const content = await fsp.readFile(skillPath, "utf8");
      return { skillName, skillDir, skillContent: content };
    } catch {
      return undefined;
    }
  }

  /**
   * Scan the skill directory to discover existing skills (for crystallization dedup).
   */
  private async discoverExistingSkills(): Promise<{
    skillNames: Set<string>;
    skillDescriptions: Map<string, string>;
  }> {
    const skillNames = new Set<string>();
    const skillDescriptions = new Map<string, string>();

    try {
      const entries = await fsp.readdir(this.skillDir, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const skillPath = path.join(this.skillDir, entry.name, "SKILL.md");
        try {
          const content = await fsp.readFile(skillPath, "utf8");
          skillNames.add(entry.name);

          // Extract description from frontmatter or first paragraph.
          const desc = extractSkillDescription(content);
          if (desc) {
            skillDescriptions.set(entry.name, desc);
          }
        } catch {
          // No SKILL.md — not a valid skill directory.
        }
      }
    } catch {
      // Skill directory doesn't exist yet — no existing skills.
    }

    return { skillNames, skillDescriptions };
  }
}

/**
 * Extract a skill description from SKILL.md content.
 * Looks for a `description:` frontmatter field or the first non-heading paragraph.
 */
function extractSkillDescription(content: string): string | undefined {
  // Try frontmatter description first.
  const fmMatch = content.match(/^---[\s\S]*?description:\s*["']?(.+?)["']?\s*$/m);
  if (fmMatch?.[1]) return fmMatch[1];

  // Fall back to first paragraph after frontmatter.
  const body = content.replace(/^---[\s\S]*?---\s*/, "");
  const firstPara = body
    .split("\n\n")
    .map((p) => p.trim())
    .find((p) => p.length > 0 && !p.startsWith("#"));
  return firstPara?.slice(0, 200);
}
