/**
 * Compiled Overlay schema validation using Zod.
 *
 * The overlay.json file lives alongside a skill's SKILL.md in a .compiled/
 * subdirectory. It contains optimized instructions and few-shot demos that
 * augment (but never replace) the original skill file.
 */
import { z } from "zod";

export const FewShotDemoSchema = z.object({
  label: z.string().optional(),
  input: z.string().min(1),
  output: z.string().min(1),
  qualityScore: z.number().min(0).max(1),
});

export const CompiledOverlaySchema = z.object({
  schemaVersion: z.literal(1),
  baseSkillHash: z.string().length(64),
  optimizedInstructions: z.string().optional(),
  fewShotDemos: z.array(FewShotDemoSchema).max(10).optional(),
  compiledAt: z.string().datetime(),
  traceCount: z.number().int().positive(),
  avgQualityScore: z.number().min(0).max(1),
  engineVersion: z.string(),
});

export type ValidatedOverlay = z.infer<typeof CompiledOverlaySchema>;
