import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendJsonl, fileExists, getFileSize, readJsonl } from "./jsonl.js";

describe("JSONL utilities", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "jsonl-test-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe("appendJsonl + readJsonl", () => {
    it("writes and reads a single object", async () => {
      const file = path.join(tmpDir, "test.jsonl");
      await appendJsonl(file, { id: 1, name: "foo" });
      const results = await readJsonl<{ id: number; name: string }>(file);
      expect(results).toEqual([{ id: 1, name: "foo" }]);
    });

    it("appends multiple objects", async () => {
      const file = path.join(tmpDir, "test.jsonl");
      await appendJsonl(file, { id: 1 });
      await appendJsonl(file, { id: 2 });
      await appendJsonl(file, { id: 3 });
      const results = await readJsonl<{ id: number }>(file);
      expect(results).toHaveLength(3);
      expect(results.map((r) => r.id)).toEqual([1, 2, 3]);
    });

    it("creates parent directories", async () => {
      const file = path.join(tmpDir, "sub", "deep", "test.jsonl");
      await appendJsonl(file, { ok: true });
      const results = await readJsonl<{ ok: boolean }>(file);
      expect(results).toEqual([{ ok: true }]);
    });

    it("returns empty array for non-existent file", async () => {
      const results = await readJsonl(path.join(tmpDir, "missing.jsonl"));
      expect(results).toEqual([]);
    });

    it("skips malformed lines", async () => {
      const file = path.join(tmpDir, "test.jsonl");
      await fsp.writeFile(file, '{"a":1}\nnot-json\n{"b":2}\n', "utf8");
      const results = await readJsonl<Record<string, number>>(file);
      expect(results).toEqual([{ a: 1 }, { b: 2 }]);
    });
  });

  describe("getFileSize", () => {
    it("returns size for existing file", async () => {
      const file = path.join(tmpDir, "sized.jsonl");
      await fsp.writeFile(file, "hello world", "utf8");
      const size = await getFileSize(file);
      expect(size).toBe(11);
    });

    it("returns 0 for non-existent file", async () => {
      const size = await getFileSize(path.join(tmpDir, "nope.jsonl"));
      expect(size).toBe(0);
    });
  });

  describe("fileExists", () => {
    it("returns true for existing file", async () => {
      const file = path.join(tmpDir, "exists.txt");
      await fsp.writeFile(file, "x", "utf8");
      expect(await fileExists(file)).toBe(true);
    });

    it("returns false for non-existent file", async () => {
      expect(await fileExists(path.join(tmpDir, "nope.txt"))).toBe(false);
    });
  });
});
