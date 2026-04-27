/**
 * Crystallizer — orchestrates the full new-skill creation pipeline.
 *
 * Pipeline:
 * 1. Detect patterns from skillless traces
 * 2. Filter against rejection list and existing candidates
 * 3. For each ready pattern, generate skill content via LLM
 * 4. Build candidates and save them
 * 5. Handle user confirmation (accept/reject)
 * 6. Write accepted skills to the skill directory
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { LlmInvokeFn } from "../compile/compiler.js";
import type { TraceStore } from "../trace/trace-store.js";
import type { CrystallizationCandidate, InteractionPattern, OptimizerConfig } from "../types.js";
import { CandidateStore } from "./candidate-store.js";
import { detectPatterns } from "./pattern-detector.js";
import {
  buildCandidate,
  buildSkillGenerationPrompt,
  detectSkillRelations,
} from "./skill-generator.js";

export type CrystallizerInit = {
  traceStore: TraceStore;
  candidateStore: CandidateStore;
  config: OptimizerConfig["crystallize"];
  /** Directory where new skills are written (user skill directory). */
  skillOutputDir: string;
};

export type CrystallizeResult = {
  /** Newly created candidates. */
  newCandidates: CrystallizationCandidate[];
  /** Patterns that are emerging but not yet ready. */
  emergingCount: number;
  /** Total skillless sessions analyzed. */
  analyzedCount: number;
};

export class Crystallizer {
  private readonly traceStore: TraceStore;
  private readonly candidateStore: CandidateStore;
  private readonly config: OptimizerConfig["crystallize"];
  private readonly skillOutputDir: string;

  constructor(init: CrystallizerInit) {
    this.traceStore = init.traceStore;
    this.candidateStore = init.candidateStore;
    this.config = init.config;
    this.skillOutputDir = init.skillOutputDir;
  }

  /**
   * Run the crystallization pipeline: detect patterns, generate candidates.
   *
   * @param existingSkillNames - Set of current skill names for dedup.
   * @param existingSkillDescriptions - Map of skill name → description.
   * @param invokeLlm - LLM call function (same as compiler uses).
   */
  async run(
    existingSkillNames: Set<string>,
    existingSkillDescriptions: Map<string, string>,
    invokeLlm: LlmInvokeFn,
  ): Promise<CrystallizeResult> {
    if (!this.config.enabled) {
      return { newCandidates: [], emergingCount: 0, analyzedCount: 0 };
    }

    // Step 1: Build sessions and detect patterns.
    const sessions = await this.traceStore.buildSessions();
    const detection = detectPatterns(sessions, this.config, existingSkillNames);

    // Step 2: Filter against rejection list and existing candidates.
    const rejectedFingerprints = await this.candidateStore.getRejectedFingerprints();
    const readyPatterns: InteractionPattern[] = [];

    for (const pattern of detection.readyPatterns) {
      if (rejectedFingerprints.has(pattern.fingerprint)) continue;
      if (await this.candidateStore.hasPatternCandidate(pattern.fingerprint)) continue;
      readyPatterns.push(pattern);
    }

    // Step 3: Check candidate limit.
    const pendingCandidates = await this.candidateStore.list("pending");
    const availableSlots = this.config.maxCandidates - pendingCandidates.length;
    const patternsToProcess = readyPatterns.slice(0, Math.max(0, availableSlots));

    // Step 4: Generate candidates.
    const newCandidates: CrystallizationCandidate[] = [];

    for (const pattern of patternsToProcess) {
      try {
        const candidate = await this.generateCandidate(
          pattern,
          [...existingSkillNames],
          existingSkillDescriptions,
          invokeLlm,
        );
        await this.candidateStore.save(candidate);
        newCandidates.push(candidate);
      } catch {
        // Skip failed generations gracefully; log in production.
      }
    }

    return {
      newCandidates,
      emergingCount: detection.emergingPatterns.length,
      analyzedCount: detection.analyzedCount,
    };
  }

  /**
   * Accept a candidate: write its SKILL.md to the skill output directory.
   */
  async accept(candidateId: string): Promise<{ skillPath: string } | { error: string }> {
    const candidate = await this.candidateStore.load(candidateId);
    if (!candidate) {
      return { error: `Candidate ${candidateId} not found` };
    }
    if (candidate.status !== "pending") {
      return { error: `Candidate ${candidateId} is already ${candidate.status}` };
    }

    // Create skill directory and write SKILL.md.
    const skillDir = path.join(this.skillOutputDir, candidate.proposedName);
    await fsp.mkdir(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");

    // Ensure the frontmatter includes the crystallization origin metadata.
    let content = candidate.proposedContent;
    if (!content.includes("origin: crystallized")) {
      content = injectOriginMetadata(content, candidate);
    }

    await fsp.writeFile(skillPath, content, "utf8");
    await this.candidateStore.updateStatus(candidateId, "accepted");

    return { skillPath };
  }

  /**
   * Reject a candidate: mark it as rejected so the pattern won't be proposed again.
   */
  async reject(candidateId: string): Promise<boolean> {
    return this.candidateStore.updateStatus(candidateId, "rejected");
  }

  /** List pending candidates. */
  async listPending(): Promise<CrystallizationCandidate[]> {
    return this.candidateStore.list("pending");
  }

  // -- Private helpers --

  private async generateCandidate(
    pattern: InteractionPattern,
    existingSkillNames: string[],
    existingSkillDescriptions: Map<string, string>,
    invokeLlm: LlmInvokeFn,
  ): Promise<CrystallizationCandidate> {
    // Detect relationships with existing skills.
    const relations = detectSkillRelations(
      pattern,
      existingSkillNames,
      existingSkillDescriptions,
    );

    // Check if there's high overlap — if so, lower confidence.
    const hasHighOverlap = relations.some((r) => r.relationship === "overlapping");
    const baseConfidence = hasHighOverlap ? 0.5 : 0.8;

    // Adjust confidence by success rate and occurrence count.
    const successRate = pattern.successCount / pattern.occurrenceCount;
    const confidence = Math.min(
      1.0,
      baseConfidence * (0.5 + 0.5 * successRate) * Math.min(1.0, pattern.occurrenceCount / 10),
    );

    // Generate skill content via LLM.
    const generationPrompt = buildSkillGenerationPrompt({
      pattern,
      existingSkillNames,
      existingSkillDescriptions,
    });

    const generatedContent = await invokeLlm(generationPrompt.prompt);

    return buildCandidate({
      pattern,
      generatedContent,
      relatedSkills: relations,
      confidence,
    });
  }
}

/**
 * Inject origin metadata into the frontmatter of a generated SKILL.md.
 */
function injectOriginMetadata(
  content: string,
  candidate: CrystallizationCandidate,
): string {
  const originBlock = [
    `openclaw:`,
    `  origin: crystallized`,
    `  crystallizedFrom: "${candidate.patternFingerprint}"`,
    `  crystallizedAt: "${candidate.createdAt}"`,
    `  confidence: ${candidate.confidence.toFixed(2)}`,
  ].join("\n");

  // Insert before the closing --- of frontmatter.
  const fmEnd = content.indexOf("\n---", 4);
  if (fmEnd === -1) {
    // No frontmatter found — wrap the content.
    return `---\nname: ${candidate.proposedName}\ndescription: "${candidate.proposedDescription}"\n${originBlock}\n---\n\n${content}`;
  }

  return content.slice(0, fmEnd) + "\n" + originBlock + content.slice(fmEnd);
}
