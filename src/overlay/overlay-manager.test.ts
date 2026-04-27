import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CompiledOverlay } from "../types.js";
import { sha256 } from "../utils/crypto.js";
import { OverlayManager, OVERLAY_DIR, OVERLAY_FILENAME } from "./overlay-manager.js";

describe("OverlayManager", () => {
  let tmpDir: string;
  let manager: OverlayManager;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "overlay-test-"));
    manager = new OverlayManager();
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  const skillContent = "# My Skill\nDo the thing.";
  const makeOverlay = (): CompiledOverlay => ({
    schemaVersion: 1,
    baseSkillHash: sha256(skillContent),
    optimizedInstructions: "Do the thing, but better.",
    fewShotDemos: [
      { input: "make it", output: "done", qualityScore: 0.9 },
    ],
    compiledAt: new Date().toISOString(),
    traceCount: 10,
    avgQualityScore: 0.85,
    engineVersion: "0.1.0",
  });

  describe("overlayPath", () => {
    it("resolves to .compiled/overlay.json", () => {
      const result = manager.overlayPath("/skills/my-skill");
      expect(result).toBe(path.join("/skills/my-skill", OVERLAY_DIR, OVERLAY_FILENAME));
    });
  });

  describe("write and read", () => {
    it("round-trips an overlay", async () => {
      const overlay = makeOverlay();
      await manager.write(tmpDir, overlay);
      const result = await manager.read(tmpDir);
      expect(result.status).toBe("found");
      if (result.status === "found") {
        expect(result.overlay.optimizedInstructions).toBe("Do the thing, but better.");
        expect(result.overlay.fewShotDemos).toHaveLength(1);
      }
    });

    it("detects stale overlay when skill content changes", async () => {
      const overlay = makeOverlay();
      await manager.write(tmpDir, overlay);
      const result = await manager.read(tmpDir, "# Changed skill content");
      expect(result.status).toBe("stale");
    });

    it("returns not_found for missing overlay", async () => {
      const result = await manager.read(tmpDir);
      expect(result.status).toBe("not_found");
    });

    it("returns invalid for malformed JSON", async () => {
      const overlayFile = path.join(tmpDir, OVERLAY_DIR, OVERLAY_FILENAME);
      await fsp.mkdir(path.dirname(overlayFile), { recursive: true });
      await fsp.writeFile(overlayFile, "not json", "utf8");
      const result = await manager.read(tmpDir);
      expect(result.status).toBe("invalid");
    });
  });

  describe("remove", () => {
    it("removes existing overlay", async () => {
      await manager.write(tmpDir, makeOverlay());
      const removed = await manager.remove(tmpDir);
      expect(removed).toBe(true);
      const result = await manager.read(tmpDir);
      expect(result.status).toBe("not_found");
    });

    it("returns false for missing overlay", async () => {
      const removed = await manager.remove(tmpDir);
      expect(removed).toBe(false);
    });
  });

  describe("buildOverlay", () => {
    it("computes baseSkillHash correctly", () => {
      const overlay = manager.buildOverlay({
        baseSkillContent: skillContent,
        traceCount: 5,
        avgQualityScore: 0.8,
      });
      expect(overlay.baseSkillHash).toBe(sha256(skillContent));
      expect(overlay.schemaVersion).toBe(1);
    });
  });

  describe("formatForPrompt", () => {
    it("formats instructions and demos", () => {
      const overlay = makeOverlay();
      const prompt = manager.formatForPrompt(overlay);
      expect(prompt).toContain("Do the thing, but better.");
      expect(prompt).toContain("Examples from successful interactions");
      expect(prompt).toContain("make it");
    });

    it("returns undefined for empty overlay", () => {
      const overlay: CompiledOverlay = {
        ...makeOverlay(),
        optimizedInstructions: undefined,
        fewShotDemos: undefined,
      };
      const prompt = manager.formatForPrompt(overlay);
      expect(prompt).toBeUndefined();
    });
  });
});
