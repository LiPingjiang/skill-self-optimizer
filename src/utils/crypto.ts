/**
 * Lightweight crypto utilities for trace fingerprinting and content hashing.
 */
import crypto from "node:crypto";

/** Generate a SHA-256 hex digest of the given string. */
export function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/** Generate a short (12-char) fingerprint from a string. */
export function shortFingerprint(content: string): string {
  return sha256(content).slice(0, 12);
}

/** Generate a UUID v4 identifier. */
export function uuid(): string {
  return crypto.randomUUID();
}
