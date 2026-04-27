/**
 * Skill Generator — produces new SKILL.md files from detected patterns.
 *
 * This is the "crystallization" step: turning a recurring interaction
 * pattern into a formal skill that OpenClaw can load and use.
 *
 * Like the instruction proposer, this module generates prompts for
 * LLM-based content generation but does not call the LLM directly.
 */
import type { CrystallizationCandidate, InteractionPattern, SkillRelation } from "../types.js";
import { uuid } from "../utils/crypto.js";

export type SkillGenerationInput = {
  /** The detected pattern to crystallize. */
  pattern: InteractionPattern;
  /** Names of all existing skills, for deduplication. */
  existingSkillNames: string[];
  /** Existing skill descriptions, for overlap detection. */
  existingSkillDescriptions: Map<string, string>;
};

export type SkillGenerationPrompt = {
  /** Prompt to send to an LLM for skill content generation. */
  prompt: string;
  /** Estimated token count. */
  estimatedTokens: number;
};

/**
 * Build a prompt that asks an LLM to generate a SKILL.md file
 * from a detected interaction pattern.
 */
export function buildSkillGenerationPrompt(input: SkillGenerationInput): SkillGenerationPrompt {
  const sections: string[] = [];

  sections.push("You are an expert at creating OpenClaw skill files (SKILL.md).");
  sections.push("A skill is a Markdown file with YAML frontmatter that guides the AI agent");
  sections.push("on how to handle a specific type of task.\n");

  sections.push("## Detected Interaction Pattern");
  sections.push(`This pattern has been observed ${input.pattern.occurrenceCount} times`);
  sections.push(`with a ${((input.pattern.successCount / input.pattern.occurrenceCount) * 100).toFixed(0)}% success rate.\n`);

  sections.push(`**Tool sequence:** ${input.pattern.toolSequence.join(" → ") || "(conversational)"}`);
  sections.push(`**Output type:** ${input.pattern.outputStructure}`);
  sections.push(`**Intent cluster:** ${input.pattern.intentCluster}\n`);

  // Include exemplar trace summaries.
  if (input.pattern.exemplarTraces.length > 0) {
    sections.push("## Example Interactions");
    for (let i = 0; i < Math.min(input.pattern.exemplarTraces.length, 3); i++) {
      const trace = input.pattern.exemplarTraces[i]!;
      sections.push(`\n### Example ${i + 1}`);
      sections.push(`Tools used: ${trace.toolSequence.join(", ") || "none"}`);
      sections.push(`Quality: ${(trace.qualityScore ?? 0).toFixed(2)}`);
      sections.push(`Events: ${trace.events.length}`);
    }
  }

  // List existing skills for deduplication awareness.
  if (input.existingSkillNames.length > 0) {
    sections.push("\n## Existing Skills (DO NOT duplicate these)");
    for (const name of input.existingSkillNames.slice(0, 20)) {
      const desc = input.existingSkillDescriptions.get(name);
      sections.push(`- **${name}**: ${desc ?? "(no description)"}`);
    }
  }

  sections.push("\n## Your Task");
  sections.push("Generate a complete SKILL.md file for this pattern.");
  sections.push("The file must include:\n");
  sections.push("1. YAML frontmatter with: name, description (trigger words)");
  sections.push("2. Clear step-by-step instructions for the agent");
  sections.push("3. Any tool-specific guidance based on the observed tool sequence");
  sections.push("4. Edge cases and error handling tips\n");
  sections.push("The description should list natural trigger phrases users might say");
  sections.push("to invoke this skill.\n");
  sections.push("Output ONLY the complete SKILL.md content (frontmatter + body), nothing else.");

  const prompt = sections.join("\n");
  const estimatedTokens = Math.ceil(prompt.length / 4);

  return { prompt, estimatedTokens };
}

/**
 * Detect relationships between a pattern and existing skills.
 */
export function detectSkillRelations(
  pattern: InteractionPattern,
  existingSkillNames: string[],
  existingSkillDescriptions: Map<string, string>,
): SkillRelation[] {
  const relations: SkillRelation[] = [];
  const patternTools = new Set(pattern.toolSequence);

  for (const skillName of existingSkillNames) {
    const desc = existingSkillDescriptions.get(skillName)?.toLowerCase() ?? "";

    // Check if the pattern's tools overlap with tools mentioned in skill descriptions.
    const toolOverlap = [...patternTools].filter(
      (t) => desc.includes(t.toLowerCase()),
    ).length;

    if (toolOverlap > 0 && toolOverlap >= patternTools.size * 0.7) {
      relations.push({ skillName, relationship: "overlapping" });
    } else if (toolOverlap > 0) {
      relations.push({ skillName, relationship: "complementary" });
    }

    // Check for intent-level overlap via keyword matching.
    const intentWords = pattern.intentCluster.toLowerCase().split("+");
    const descMatchCount = intentWords.filter((w) => desc.includes(w)).length;
    if (descMatchCount >= intentWords.length * 0.5 && !relations.find((r) => r.skillName === skillName)) {
      relations.push({ skillName, relationship: "specialization" });
    }
  }

  return relations;
}

/**
 * Create a CrystallizationCandidate from an LLM-generated skill content
 * and the source pattern.
 */
export function buildCandidate(params: {
  pattern: InteractionPattern;
  generatedContent: string;
  relatedSkills: SkillRelation[];
  confidence: number;
}): CrystallizationCandidate {
  // Extract name and description from generated frontmatter.
  const { name, description } = parseFrontmatterFromGenerated(params.generatedContent);

  return {
    id: uuid(),
    proposedName: name,
    proposedDescription: description,
    proposedContent: params.generatedContent,
    confidence: params.confidence,
    patternFingerprint: params.pattern.fingerprint,
    sourceTraceIds: params.pattern.exemplarTraces.map((t) => t.runId),
    relatedSkills: params.relatedSkills,
    createdAt: new Date().toISOString(),
    status: "pending",
    estimatedFrequency: `~${params.pattern.occurrenceCount} times per ${Math.ceil((Date.now() - new Date(params.pattern.firstSeen).getTime()) / (7 * 24 * 60 * 60 * 1000))} weeks`,
  };
}

/**
 * Parse name and description from a generated SKILL.md frontmatter.
 */
function parseFrontmatterFromGenerated(content: string): {
  name: string;
  description: string;
} {
  const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (!frontmatterMatch) {
    return { name: "unnamed-skill", description: "Auto-generated skill" };
  }

  const fm = frontmatterMatch[1]!;
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);

  return {
    name: nameMatch?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "unnamed-skill",
    description: descMatch?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "Auto-generated skill",
  };
}
