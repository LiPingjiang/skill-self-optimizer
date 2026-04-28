/**
 * Compiler — the main compilation engine that orchestrates the full
 * optimization pipeline for a single skill.
 *
 * Pipeline:
 * 1. Query traces for the target skill
 * 2. Build sessions and evaluate quality metrics
 * 3. Select top sessions (diversity + quality)
 * 4. Extract few-shot demos
 * 5. Detect weakness patterns
 * 6. Build instruction proposal prompt
 * 7. (Caller invokes LLM) → get optimized instructions
 * 8. Write compiled overlay
 *
 * The compiler is LLM-agnostic: it produces prompts and consumes responses,
 * but never calls an LLM directly. This keeps it testable and decoupled
 * from any specific provider.
 */
import type { OverlayManager } from "../overlay/overlay-manager.js";
import type { TraceStore } from "../trace/trace-store.js";
import type { CompiledOverlay, FewShotDemo, OptimizerConfig, TraceSession } from "../types.js";
import { extractDemos } from "./demo-extractor.js";
import {
  buildInstructionProposalPrompt,
  detectWeaknessPatterns,
  type InstructionProposal,
} from "./instruction-proposer.js";
import { evaluateSession, selectTopSessions } from "./metrics.js";

const PREFIX = "[skill-self-optimizer:compiler]";

export type CompileTarget = {
  /** Skill name. */
  skillName: string;
  /** Path to the skill directory (parent of SKILL.md). */
  skillDir: string;
  /** Current SKILL.md content. */
  skillContent: string;
};

export type CompileResult =
  | {
      status: "compiled";
      overlay: CompiledOverlay;
      proposal: InstructionProposal;
      demos: FewShotDemo[];
      sessionCount: number;
    }
  | {
      status: "insufficient_traces";
      traceCount: number;
      required: number;
    }
  | {
      status: "no_improvement";
      reason: string;
    }
  | {
      status: "skipped";
      reason: string;
    };

export type LlmInvokeFn = (prompt: string) => Promise<string>;

export class Compiler {
  private readonly traceStore: TraceStore;
  private readonly overlayManager: OverlayManager;
  private readonly config: OptimizerConfig;
  private readonly log?: { debug?: (msg: string) => void; info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };

  constructor(params: {
    traceStore: TraceStore;
    overlayManager: OverlayManager;
    config: OptimizerConfig;
    logger?: { debug?: (msg: string) => void; info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
  }) {
    this.traceStore = params.traceStore;
    this.overlayManager = params.overlayManager;
    this.config = params.config;
    this.log = params.logger;
  }

  /**
   * Run the full compilation pipeline for a single skill.
   *
   * @param target - The skill to compile.
   * @param invokeLlm - Function to call an LLM with the proposal prompt.
   *                     The caller provides this so the compiler stays provider-agnostic.
   */
  async compile(target: CompileTarget, invokeLlm: LlmInvokeFn): Promise<CompileResult> {
    this.log?.info(`${PREFIX} compiling skill "${target.skillName}"`);
    const compileConfig = this.config.compile;

    // Step 1: Check existing overlay freshness.
    const existingOverlay = await this.overlayManager.read(target.skillDir, target.skillContent);
    this.log?.debug?.(`${PREFIX} existing overlay status=${existingOverlay.status}`);
    if (existingOverlay.status === "found") {
      // Overlay is current — check if we have new traces since compilation.
      const since = existingOverlay.overlay.compiledAt;
      const newSessions = await this.traceStore.buildSessions({
        skillName: target.skillName,
        since,
      });
      if (newSessions.length < compileConfig.minTracesPerSkill) {
        this.log?.info(`${PREFIX} skipped: only ${newSessions.length} new traces since last compile (need ${compileConfig.minTracesPerSkill})`);
        return {
          status: "skipped",
          reason: `Only ${newSessions.length} new traces since last compilation (need ${compileConfig.minTracesPerSkill})`,
        };
      }
    }

    // Step 2: Build all sessions for this skill.
    const sessions = await this.traceStore.buildSessions({
      skillName: target.skillName,
    });
    this.log?.debug?.(`${PREFIX} total sessions for "${target.skillName}": ${sessions.length}`);

    if (sessions.length < compileConfig.minTracesPerSkill) {
      this.log?.info(`${PREFIX} insufficient traces: ${sessions.length} < ${compileConfig.minTracesPerSkill}`);
      return {
        status: "insufficient_traces",
        traceCount: sessions.length,
        required: compileConfig.minTracesPerSkill,
      };
    }

    // Step 3: Evaluate and select top sessions.
    const metricConfig = { threshold: compileConfig.qualityThreshold };
    const topSessions = selectTopSessions(sessions, compileConfig.maxDemos * 3, metricConfig);
    this.log?.debug?.(`${PREFIX} top sessions selected: ${topSessions.length} (threshold=${compileConfig.qualityThreshold})`);

    if (topSessions.length === 0) {
      this.log?.info(`${PREFIX} no sessions pass quality threshold`);
      return {
        status: "no_improvement",
        reason: "No sessions pass the quality threshold",
      };
    }

    // Step 4: Extract few-shot demos.
    const demos = extractDemos(topSessions, compileConfig.maxDemos);
    this.log?.debug?.(`${PREFIX} extracted ${demos.length} few-shot demos`);

    // Step 5: Detect weakness patterns.
    const weaknessPatterns = detectWeaknessPatterns(sessions);
    this.log?.debug?.(`${PREFIX} weakness patterns detected: ${weaknessPatterns.length}`);

    // Step 6: Build instruction proposal.
    const proposal = buildInstructionProposalPrompt({
      skillName: target.skillName,
      originalInstructions: target.skillContent,
      traceSessions: topSessions,
      demos,
      weaknessPatterns,
    });

    // Check token budget.
    if (proposal.estimatedTokens > compileConfig.maxCompileTokens) {
      this.log?.warn(`${PREFIX} proposal too large: ~${proposal.estimatedTokens} tokens > budget ${compileConfig.maxCompileTokens}`);
      return {
        status: "skipped",
        reason: `Proposal requires ~${proposal.estimatedTokens} tokens, exceeds budget of ${compileConfig.maxCompileTokens}`,
      };
    }

    // Step 7: Invoke LLM for optimized instructions.
    this.log?.info(`${PREFIX} invoking LLM (~${proposal.estimatedTokens} tokens)`);
    const optimizedInstructions = await invokeLlm(proposal.prompt);

    // Step 8: Build and write overlay.
    const avgQuality =
      topSessions.reduce((sum, s) => {
        const result = evaluateSession(s, metricConfig);
        return sum + result.score;
      }, 0) / topSessions.length;

    const overlay = this.overlayManager.buildOverlay({
      baseSkillContent: target.skillContent,
      optimizedInstructions: optimizedInstructions.trim() || undefined,
      fewShotDemos: demos.length > 0 ? demos : undefined,
      traceCount: sessions.length,
      avgQualityScore: avgQuality,
    });

    await this.overlayManager.write(target.skillDir, overlay);
    this.log?.info(`${PREFIX} compilation complete for "${target.skillName}" — ${sessions.length} sessions, ${demos.length} demos, avgQuality=${avgQuality.toFixed(2)}`);

    return {
      status: "compiled",
      overlay,
      proposal,
      demos,
      sessionCount: sessions.length,
    };
  }

  /**
   * Check which skills are ready for compilation.
   * Returns skill names that have enough traces.
   */
  async findCompilableSkills(): Promise<
    Array<{ skillName: string; traceCount: number; avgQuality: number }>
  > {
    this.log?.debug?.(`${PREFIX} scanning for compilable skills`);
    const sessions = await this.traceStore.buildSessions();
    const bySkill = new Map<string, TraceSession[]>();

    for (const session of sessions) {
      if (!session.skillName) continue;
      const existing = bySkill.get(session.skillName);
      if (existing) {
        existing.push(session);
      } else {
        bySkill.set(session.skillName, [session]);
      }
    }

    const results: Array<{ skillName: string; traceCount: number; avgQuality: number }> = [];
    const metricConfig = { threshold: this.config.compile.qualityThreshold };

    for (const [skillName, skillSessions] of bySkill) {
      if (skillSessions.length >= this.config.compile.minTracesPerSkill) {
        const avgQuality =
          skillSessions.reduce((sum, s) => sum + evaluateSession(s, metricConfig).score, 0) /
          skillSessions.length;
        results.push({ skillName, traceCount: skillSessions.length, avgQuality });
      }
    }

    this.log?.debug?.(`${PREFIX} found ${results.length} compilable skills out of ${bySkill.size} total`);
    return results.sort((a, b) => b.traceCount - a.traceCount);
  }
}
