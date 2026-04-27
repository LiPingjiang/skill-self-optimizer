/**
 * Candidate Store — persists crystallization candidates and their lifecycle state.
 *
 * Candidates are stored as individual JSON files in the plugin's data directory.
 * This allows easy inspection, manual editing, and atomic state transitions.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { CrystallizationCandidate } from "../types.js";
import { fileExists } from "../utils/jsonl.js";

export class CandidateStore {
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  /** Save a new candidate. */
  async save(candidate: CrystallizationCandidate): Promise<void> {
    await fsp.mkdir(this.dataDir, { recursive: true });
    const filePath = this.candidatePath(candidate.id);
    await fsp.writeFile(filePath, JSON.stringify(candidate, null, 2) + "\n", "utf8");
  }

  /** Load a candidate by ID. */
  async load(id: string): Promise<CrystallizationCandidate | undefined> {
    const filePath = this.candidatePath(id);
    if (!(await fileExists(filePath))) return undefined;
    const raw = await fsp.readFile(filePath, "utf8");
    return JSON.parse(raw) as CrystallizationCandidate;
  }

  /** List all candidates, optionally filtered by status. */
  async list(
    status?: CrystallizationCandidate["status"],
  ): Promise<CrystallizationCandidate[]> {
    try {
      const entries = await fsp.readdir(this.dataDir);
      const candidates: CrystallizationCandidate[] = [];

      for (const entry of entries) {
        if (!entry.endsWith(".json")) continue;
        const filePath = path.join(this.dataDir, entry);
        try {
          const raw = await fsp.readFile(filePath, "utf8");
          const candidate = JSON.parse(raw) as CrystallizationCandidate;
          if (!status || candidate.status === status) {
            candidates.push(candidate);
          }
        } catch {
          // Skip malformed files.
        }
      }

      return candidates.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      );
    } catch {
      return [];
    }
  }

  /** Update a candidate's status. */
  async updateStatus(
    id: string,
    status: CrystallizationCandidate["status"],
  ): Promise<boolean> {
    const candidate = await this.load(id);
    if (!candidate) return false;
    candidate.status = status;
    await this.save(candidate);
    return true;
  }

  /** Check if a pattern fingerprint already has a candidate. */
  async hasPatternCandidate(fingerprint: string): Promise<boolean> {
    const all = await this.list();
    return all.some(
      (c) => c.patternFingerprint === fingerprint && c.status !== "rejected",
    );
  }

  /** Get rejected pattern fingerprints (exclusion list). */
  async getRejectedFingerprints(): Promise<Set<string>> {
    const rejected = await this.list("rejected");
    return new Set(rejected.map((c) => c.patternFingerprint));
  }

  private candidatePath(id: string): string {
    return path.join(this.dataDir, `${id}.json`);
  }
}
