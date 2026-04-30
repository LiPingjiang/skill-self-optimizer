/**
 * SkillDetector — detects which skill is currently active from hook context.
 *
 * OpenClaw's PluginHookAgentContext does not directly expose the active skill
 * name. We detect it through two strategies:
 *
 * 1. System prompt analysis: when a skill is active, the system prompt
 *    typically includes the SKILL.md content (injected by the skill loader).
 *    We match known skill signatures against the system prompt.
 *
 * 2. Session key heuristic: some skill runners prefix session keys with the
 *    skill name (e.g. "skill-name/session-123").
 *
 * The detector maintains a cache of known skill signatures for fast lookups,
 * rebuilt lazily when the skill directory changes.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../utils/crypto.js";

const PREFIX = "[skill-self-optimizer:detector]";

type Logger = {
  debug?: (msg: string) => void;
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string) => void;
};

export type SkillSignature = {
  name: string;
  dir: string;
  /** SHA-256 of the first 500 chars of SKILL.md — used for fast matching. */
  contentPrefix: string;
  /** Distinctive phrases from the skill that can be matched in system prompts. */
  markers: string[];
};

export type DetectionResult = {
  skillName: string | undefined;
  skillPath: string | undefined;
  /** How the skill was detected. */
  method: "system-prompt" | "session-key" | "none";
};

export class SkillDetector {
  private readonly skillDir: string;
  private readonly log?: Logger;
  private signatures: SkillSignature[] = [];
  private lastScanTime = 0;
  /** Re-scan skill directory at most every 60 seconds. */
  private readonly scanIntervalMs = 60_000;

  constructor(skillDir: string, logger?: Logger) {
    this.skillDir = skillDir;
    this.log = logger;
  }

  /**
   * Detect the active skill from hook context.
   *
   * @param systemPrompt - The system prompt from llm_input or before_prompt_build.
   * @param sessionKey - The session key from hook context.
   */
  async detect(systemPrompt?: string, sessionKey?: string): Promise<DetectionResult> {
    await this.ensureSignaturesLoaded();

    // Strategy 1: Match system prompt against known skill signatures.
    if (systemPrompt) {
      for (const sig of this.signatures) {
        // Check if any marker phrase appears in the system prompt.
        const matched = sig.markers.some((marker) => systemPrompt.includes(marker));
        if (matched) {
          this.log?.debug?.(`${PREFIX} detected skill "${sig.name}" from system prompt marker`);
          return {
            skillName: sig.name,
            skillPath: path.join(sig.dir, "SKILL.md"),
            method: "system-prompt",
          };
        }
      }
    }

    // Strategy 2: Extract skill name from session key prefix.
    if (sessionKey) {
      const slashIdx = sessionKey.indexOf("/");
      if (slashIdx > 0) {
        const prefix = sessionKey.slice(0, slashIdx);
        const matched = this.signatures.find((s) => s.name === prefix);
        if (matched) {
          this.log?.debug?.(`${PREFIX} detected skill "${matched.name}" from session key prefix`);
          return {
            skillName: matched.name,
            skillPath: path.join(matched.dir, "SKILL.md"),
            method: "session-key",
          };
        }
      }
    }

    return { skillName: undefined, skillPath: undefined, method: "none" };
  }

  /**
   * Force a rescan of the skill directory. Call after crystallizing new skills.
   */
  async rescan(): Promise<void> {
    this.lastScanTime = 0;
    await this.ensureSignaturesLoaded();
  }

  /** Get the number of known skill signatures. */
  get signatureCount(): number {
    return this.signatures.length;
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private async ensureSignaturesLoaded(): Promise<void> {
    const now = Date.now();
    if (now - this.lastScanTime < this.scanIntervalMs) return;

    this.log?.debug?.(`${PREFIX} scanning skill directory: ${this.skillDir}`);
    const newSigs: SkillSignature[] = [];

    try {
      const entries = await fsp.readdir(this.skillDir, { withFileTypes: true });

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;

        const skillPath = path.join(this.skillDir, entry.name, "SKILL.md");
        try {
          const content = await fsp.readFile(skillPath, "utf8");
          const sig = buildSignature(entry.name, path.join(this.skillDir, entry.name), content);
          newSigs.push(sig);
        } catch {
          // No SKILL.md — skip.
        }
      }
    } catch {
      // Skill directory doesn't exist yet.
    }

    this.signatures = newSigs;
    this.lastScanTime = now;
    this.log?.debug?.(`${PREFIX} loaded ${newSigs.length} skill signatures`);
  }
}

/**
 * Build a SkillSignature from a skill's SKILL.md content.
 * Extracts distinctive phrases that can reliably identify this skill
 * when injected into a system prompt.
 */
function buildSignature(name: string, dir: string, content: string): SkillSignature {
  const contentPrefix = sha256(content.slice(0, 500));

  // Extract marker phrases: skill name mentions, unique heading text,
  // and distinctive first-paragraph sentences.
  const markers: string[] = [];

  // Marker 1: The skill name itself appearing as a distinct token.
  // Many skill loaders inject "Use the {skill-name} skill" or similar.
  markers.push(`${name} skill`);
  markers.push(`skill: ${name}`);

  // Marker 2: First heading (after frontmatter).
  const body = content.replace(/^---[\s\S]*?---\s*/, "");
  const headingMatch = body.match(/^#+\s+(.+)$/m);
  if (headingMatch?.[1] && headingMatch[1].length > 10) {
    markers.push(headingMatch[1].trim());
  }

  // Marker 3: Distinctive phrases from the first paragraph.
  const firstPara = body
    .split("\n\n")
    .map((p) => p.trim())
    .find((p) => p.length > 20 && !p.startsWith("#"));
  if (firstPara) {
    // Take a sufficiently long substring that's unlikely to match randomly.
    const snippet = firstPara.slice(0, 80).trim();
    if (snippet.length > 30) {
      markers.push(snippet);
    }
  }

  return { name, dir, contentPrefix, markers };
}
