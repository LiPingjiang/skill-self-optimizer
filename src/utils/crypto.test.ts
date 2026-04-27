import { describe, expect, it } from "vitest";
import { sha256, shortFingerprint, uuid } from "./crypto.js";

describe("sha256", () => {
  it("produces a 64-char hex string", () => {
    const hash = sha256("hello world");
    expect(hash).toHaveLength(64);
    expect(/^[0-9a-f]{64}$/.test(hash)).toBe(true);
  });

  it("is deterministic", () => {
    expect(sha256("test")).toBe(sha256("test"));
  });

  it("produces different hashes for different inputs", () => {
    expect(sha256("a")).not.toBe(sha256("b"));
  });
});

describe("shortFingerprint", () => {
  it("produces a 12-char string", () => {
    expect(shortFingerprint("test")).toHaveLength(12);
  });

  it("is a prefix of the full sha256", () => {
    const full = sha256("test");
    const short = shortFingerprint("test");
    expect(full.startsWith(short)).toBe(true);
  });
});

describe("uuid", () => {
  it("produces a valid UUID v4 format", () => {
    const id = uuid();
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("produces unique values", () => {
    const ids = new Set(Array.from({ length: 100 }, () => uuid()));
    expect(ids.size).toBe(100);
  });
});
