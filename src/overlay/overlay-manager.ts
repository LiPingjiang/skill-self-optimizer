/**
 * OverlayManager — reads, writes, and validates compiled overlay files.
 *
 * Each skill can have an overlay at:
 *   <skill-dir>/.compiled/overlay.json
 *
 * The manager handles:
 * - Writing new overlays after compilation
 * - Reading existing overlays for prompt injection
 * - Validating overlay schema and baseSkillHash freshness
 * - Invalidating stale overlays when the base SKILL.md changes
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { CompiledOverlay, FewShotDemo } from "../types.js";
import { sha256 } from "../utils/crypto.js";
import { fileExists } from "../utils/jsonl.js";
import { CompiledOverlaySchema } from "./overlay-schema.js";

export const OVERLAY_DIR = ".compiled";
export const OVERLAY_FILENAME = "overlay.json";
export const ENGINE_VERSION = "0.1.0";

export type OverlayReadResult =
  | { status: "found"; overlay: CompiledOverlay }
  | { status: "not_found" }
  | { status: "stale"; overlay: CompiledOverlay; reason: string }
  | { status: "invalid"; error: string };

export class OverlayManager {
  /**
   * Resolve the overlay file path for a given skill directory.
   * The skill directory is the parent of the SKILL.md file.
   */
  overlayPath(skillDir: string): string {
    return path.join(skillDir, OVERLAY_DIR, OVERLAY_FILENAME);
  }

  /** Read and validate an overlay for a skill. */
  async read(skillDir: string, currentSkillContent?: string): Promise<OverlayReadResult> {
    const overlayFile = this.overlayPath(skillDir);

    if (!(await fileExists(overlayFile))) {
      return { status: "not_found" };
    }

    try {
      const raw = await fsp.readFile(overlayFile, "utf8");
      const parsed = JSON.parse(raw);
      const result = CompiledOverlaySchema.safeParse(parsed);

      if (!result.success) {
        return { status: "invalid", error: result.error.message };
      }

      const overlay = result.data as CompiledOverlay;

      // Check if the base skill has changed since compilation.
      if (currentSkillContent !== undefined) {
        const currentHash = sha256(currentSkillContent);
        if (overlay.baseSkillHash !== currentHash) {
          return {
            status: "stale",
            overlay,
            reason: "Base SKILL.md has changed since compilation",
          };
        }
      }

      return { status: "found", overlay };
    } catch (err) {
      return {
        status: "invalid",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Write a compiled overlay to disk. */
  async write(skillDir: string, overlay: CompiledOverlay): Promise<void> {
    const overlayFile = this.overlayPath(skillDir);
    const dir = path.dirname(overlayFile);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(overlayFile, JSON.stringify(overlay, null, 2) + "\n", "utf8");
  }

  /** Delete an overlay file. */
  async remove(skillDir: string): Promise<boolean> {
    const overlayFile = this.overlayPath(skillDir);
    try {
      await fsp.unlink(overlayFile);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Build a CompiledOverlay object from compilation results.
   * This is a factory helper used by the compilation engine.
   */
  buildOverlay(params: {
    baseSkillContent: string;
    optimizedInstructions?: string;
    fewShotDemos?: FewShotDemo[];
    traceCount: number;
    avgQualityScore: number;
  }): CompiledOverlay {
    return {
      schemaVersion: 1,
      baseSkillHash: sha256(params.baseSkillContent),
      optimizedInstructions: params.optimizedInstructions,
      fewShotDemos: params.fewShotDemos,
      compiledAt: new Date().toISOString(),
      traceCount: params.traceCount,
      avgQualityScore: params.avgQualityScore,
      engineVersion: ENGINE_VERSION,
    };
  }

  /**
   * Format an overlay's content for injection into the system prompt.
   * Returns the augmented instructions + few-shot block, or undefined
   * if the overlay has no useful content.
   */
  formatForPrompt(overlay: CompiledOverlay): string | undefined {
    const parts: string[] = [];

    if (overlay.optimizedInstructions) {
      parts.push(overlay.optimizedInstructions);
    }

    if (overlay.fewShotDemos && overlay.fewShotDemos.length > 0) {
      parts.push("");
      parts.push("## Examples from successful interactions");
      parts.push("");
      for (const demo of overlay.fewShotDemos) {
        const label = demo.label ? ` (${demo.label})` : "";
        parts.push(`### Example${label}`);
        parts.push("");
        parts.push(`**User request:** ${demo.input}`);
        parts.push("");
        parts.push(`**Recommended approach:** ${demo.output}`);
        parts.push("");
      }
    }

    const result = parts.join("\n").trim();
    return result.length > 0 ? result : undefined;
  }
}
