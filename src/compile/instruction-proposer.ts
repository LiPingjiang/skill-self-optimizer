/**
 * Instruction Proposer — generates optimized skill instructions from traces.
 *
 * Inspired by DSPy's GroundedProposer but with key improvements:
 * - No self-referential meta-prompt套 (uses direct structured prompts)
 * - Grounded in real traces (not synthetic teacher outputs)
 * - Generates diff-friendly instructions for human review
 * - Cost-aware: respects token budgets
 *
 * This module produces the _prompt template_ for instruction generation.
 * The actual LLM call is delegated to the caller (the compilation engine),
 * keeping this module pure and testable.
 */
import type { FewShotDemo, TraceSession } from "../types.js";

export type InstructionProposalInput = {
  /** The original skill name. */
  skillName: string;
  /** The original SKILL.md content. */
  originalInstructions: string;
  /** High-quality trace sessions for this skill. */
  traceSessions: TraceSession[];
  /** Already-extracted few-shot demos. */
  demos: FewShotDemo[];
  /** Optional: specific weakness patterns observed. */
  weaknessPatterns?: string[];
};

export type InstructionProposal = {
  /** The generated prompt to send to an LLM for instruction optimization. */
  prompt: string;
  /** Estimated token count for this prompt. */
  estimatedTokens: number;
};

/**
 * Build a structured prompt that asks an LLM to generate improved
 * skill instructions based on real interaction traces.
 */
export function buildInstructionProposalPrompt(input: InstructionProposalInput): InstructionProposal {
  const sections: string[] = [];

  sections.push("You are an expert prompt engineer optimizing an AI skill's instructions.");
  sections.push("Your goal: produce improved instructions that lead to higher success rates");
  sections.push("based on real interaction data.\n");

  // Section 1: Current skill.
  sections.push("## Current Skill");
  sections.push(`**Name:** ${input.skillName}`);
  sections.push(`**Current Instructions:**\n${input.originalInstructions}\n`);

  // Section 2: Interaction evidence.
  sections.push("## Real Interaction Evidence");
  sections.push(`Based on ${input.traceSessions.length} traced interactions:\n`);

  // Summarize success/failure patterns.
  const successCount = input.traceSessions.filter((s) => s.success).length;
  const failCount = input.traceSessions.filter((s) => s.success === false).length;
  sections.push(`- Successful: ${successCount}/${input.traceSessions.length}`);
  sections.push(`- Failed: ${failCount}/${input.traceSessions.length}`);

  // Tool usage patterns.
  const toolFreq = new Map<string, number>();
  for (const session of input.traceSessions) {
    for (const tool of session.toolSequence) {
      toolFreq.set(tool, (toolFreq.get(tool) ?? 0) + 1);
    }
  }
  if (toolFreq.size > 0) {
    const sorted = [...toolFreq.entries()].sort((a, b) => b[1] - a[1]);
    sections.push(`\nMost used tools: ${sorted.map(([t, n]) => `${t} (${n}x)`).join(", ")}`);
  }

  // Common failure patterns.
  if (input.weaknessPatterns && input.weaknessPatterns.length > 0) {
    sections.push("\n## Observed Weaknesses");
    for (const pattern of input.weaknessPatterns) {
      sections.push(`- ${pattern}`);
    }
  }

  // Section 3: Few-shot examples.
  if (input.demos.length > 0) {
    sections.push("\n## Best Interaction Examples");
    for (let i = 0; i < input.demos.length; i++) {
      const demo = input.demos[i]!;
      sections.push(`\n### Example ${i + 1} (quality: ${demo.qualityScore.toFixed(2)})`);
      sections.push(`Input: ${demo.input}`);
      sections.push(`Output: ${demo.output}`);
    }
  }

  // Section 4: Output format.
  sections.push("\n## Your Task");
  sections.push("Generate improved instructions for this skill that:");
  sections.push("1. Address the observed weaknesses");
  sections.push("2. Reinforce the patterns that led to successful outcomes");
  sections.push("3. Are specific and actionable (not vague platitudes)");
  sections.push("4. Maintain the original skill's scope and intent");
  sections.push("5. Are concise — no longer than necessary");
  sections.push("\nOutput ONLY the improved instructions text, nothing else.");

  const prompt = sections.join("\n");
  // Rough token estimate: ~4 chars per token for English text.
  const estimatedTokens = Math.ceil(prompt.length / 4);

  return { prompt, estimatedTokens };
}

/**
 * Analyze trace sessions for common weakness patterns.
 * Returns human-readable weakness descriptions.
 */
export function detectWeaknessPatterns(sessions: TraceSession[]): string[] {
  const patterns: string[] = [];

  // Check for high tool failure rates.
  const allToolResults = sessions.flatMap((s) =>
    s.events.filter((e) => e.payload.kind === "tool_result"),
  );
  if (allToolResults.length > 0) {
    const failedTools = allToolResults.filter(
      (e) => e.payload.kind === "tool_result" && !e.payload.success,
    );
    const failRate = failedTools.length / allToolResults.length;
    if (failRate > 0.3) {
      // Count which tools fail most.
      const failedToolNames = new Map<string, number>();
      for (const t of failedTools) {
        if (t.payload.kind === "tool_result") {
          failedToolNames.set(t.payload.toolName, (failedToolNames.get(t.payload.toolName) ?? 0) + 1);
        }
      }
      const worst = [...failedToolNames.entries()].sort((a, b) => b[1] - a[1]);
      patterns.push(
        `High tool failure rate (${(failRate * 100).toFixed(0)}%); most failures in: ${worst
          .slice(0, 3)
          .map(([n, c]) => `${n} (${c}x)`)
          .join(", ")}`,
      );
    }
  }

  // Check for excessive LLM round-trips.
  const avgRoundTrips =
    sessions.reduce((sum, s) => sum + s.events.filter((e) => e.payload.kind === "llm_output").length, 0) /
    Math.max(sessions.length, 1);
  if (avgRoundTrips > 4) {
    patterns.push(
      `Excessive LLM round-trips (avg ${avgRoundTrips.toFixed(1)} per session); instructions may need clearer step-by-step guidance`,
    );
  }

  // Check for sessions that succeed but take too long.
  const successSessions = sessions.filter((s) => s.success);
  if (successSessions.length > 0) {
    const avgDuration =
      successSessions.reduce((sum, s) => {
        const start = new Date(s.startedAt).getTime();
        const end = s.endedAt ? new Date(s.endedAt).getTime() : start;
        return sum + (end - start);
      }, 0) / successSessions.length;
    if (avgDuration > 30_000) {
      patterns.push(
        `Slow successful completions (avg ${(avgDuration / 1000).toFixed(0)}s); may benefit from more direct instructions`,
      );
    }
  }

  return patterns;
}
