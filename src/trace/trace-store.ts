/**
 * TraceStore — persistent append-only storage for interaction traces.
 *
 * Traces are stored as JSONL files, one file per day, under the plugin's
 * data directory. The store handles rotation (max storage), pruning
 * (retention days), and provides query methods for the compilation and
 * crystallization engines.
 */
import path from "node:path";
import type { OptimizerConfig, TraceEvent, TraceSession } from "../types.js";
import { uuid } from "../utils/crypto.js";
import { appendJsonl, getFileSize, pruneOldFiles, readJsonl, rotateJsonl } from "../utils/jsonl.js";

const PREFIX = "[skill-self-optimizer:store]";

export type TraceStoreInit = {
  /** Base directory for trace storage (e.g. ~/.openclaw/plugins/skill-self-optimizer/traces). */
  dataDir: string;
  config: OptimizerConfig["trace"];
  logger?: { debug?: (msg: string) => void; info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void };
};

export class TraceStore {
  private readonly dataDir: string;
  private readonly config: OptimizerConfig["trace"];
  private readonly log: TraceStoreInit["logger"];
  private appendCount = 0;

  constructor(init: TraceStoreInit) {
    this.dataDir = init.dataDir;
    this.config = init.config;
    this.log = init.logger;
  }

  /** Append a single trace event. */
  async append(event: Omit<TraceEvent, "id" | "ts">): Promise<TraceEvent> {
    const full: TraceEvent = {
      ...event,
      id: uuid(),
      ts: new Date().toISOString(),
    };
    const filePath = this.currentFilePath();

    // Check rotation before writing.
    const size = await getFileSize(filePath);
    const maxBytes = this.config.maxStorageMb * 1024 * 1024;
    if (size > maxBytes / 30) {
      // Per-file budget: total budget / 30 days.
      this.log?.info(`${PREFIX} rotating trace file (size=${(size / 1024).toFixed(1)}KB, budget=${(maxBytes / 30 / 1024).toFixed(1)}KB): ${filePath}`);
      await rotateJsonl(filePath);
    }

    this.appendCount++;
    await appendJsonl(filePath, full);
    this.log?.debug?.(`${PREFIX} appended event #${this.appendCount} kind=${event.kind} runId=${event.runId} -> ${filePath}`);
    return full;
  }

  /**
   * Query trace events, optionally filtered by skill name and time range.
   * Returns events in chronological order.
   */
  async query(filter?: {
    skillName?: string;
    since?: string;
    until?: string;
    kinds?: TraceEvent["kind"][];
  }): Promise<TraceEvent[]> {
    const files = await this.listTraceFiles();
    const allEvents: TraceEvent[] = [];

    for (const file of files) {
      const events = await readJsonl<TraceEvent>(file);
      for (const event of events) {
        if (filter?.skillName && event.skillName !== filter.skillName) continue;
        if (filter?.since && event.ts < filter.since) continue;
        if (filter?.until && event.ts > filter.until) continue;
        if (filter?.kinds && !filter.kinds.includes(event.kind)) continue;
        allEvents.push(event);
      }
    }

    return allEvents.sort((a, b) => a.ts.localeCompare(b.ts));
  }

  /**
   * Build TraceSession objects by grouping events by runId.
   * Each session contains all events for a single agent run,
   * with computed summary fields.
   */
  async buildSessions(filter?: {
    skillName?: string;
    since?: string;
  }): Promise<TraceSession[]> {
    const events = await this.query(filter);
    const byRun = new Map<string, TraceEvent[]>();

    for (const event of events) {
      const existing = byRun.get(event.runId);
      if (existing) {
        existing.push(event);
      } else {
        byRun.set(event.runId, [event]);
      }
    }

    const sessions: TraceSession[] = [];
    for (const [runId, runEvents] of byRun) {
      const sorted = runEvents.sort((a, b) => a.ts.localeCompare(b.ts));
      const skillName = sorted.find((e) => e.skillName)?.skillName;
      const sessionId = sorted.find((e) => e.sessionId)?.sessionId;

      // Extract tool sequence from tool_call events.
      const toolSequence = sorted
        .filter((e) => e.payload.kind === "tool_call")
        .map((e) => (e.payload as { toolName: string }).toolName);

      // Determine success from the last llm_output or metric event.
      const lastOutput = [...sorted]
        .reverse()
        .find((e) => e.payload.kind === "llm_output" || e.payload.kind === "metric");
      let success: boolean | undefined;
      let qualityScore: number | undefined;

      if (lastOutput?.payload.kind === "llm_output") {
        success = lastOutput.payload.success;
      } else if (lastOutput?.payload.kind === "metric") {
        success = lastOutput.payload.value >= 0.5;
        qualityScore = lastOutput.payload.value;
      }

      // Simple quality heuristic: success=1.0, partial=0.5, fail=0.0,
      // adjusted by tool success rate.
      if (qualityScore === undefined) {
        const toolResults = sorted.filter((e) => e.payload.kind === "tool_result");
        const toolSuccessRate =
          toolResults.length > 0
            ? toolResults.filter((e) => (e.payload as { success: boolean }).success).length /
              toolResults.length
            : 1.0;
        qualityScore = success === true ? 0.7 + 0.3 * toolSuccessRate : success === false ? 0.2 : 0.5;
      }

      sessions.push({
        runId,
        sessionId,
        events: sorted,
        skillName,
        success,
        qualityScore,
        toolSequence,
        startedAt: sorted[0]!.ts,
        endedAt: sorted.at(-1)?.ts,
      });
    }

    return sessions;
  }

  /** Prune trace files older than the configured retention period. */
  async prune(): Promise<number> {
    this.log?.info(`${PREFIX} pruning trace files older than ${this.config.retentionDays} days`);
    const count = await pruneOldFiles(this.dataDir, this.config.retentionDays);
    this.log?.info(`${PREFIX} pruned ${count} trace files`);
    return count;
  }

  /** Get storage statistics. */
  async stats(): Promise<{ fileCount: number; totalSizeBytes: number }> {
    const files = await this.listTraceFiles();
    let totalSize = 0;
    for (const file of files) {
      totalSize += await getFileSize(file);
    }
    return { fileCount: files.length, totalSizeBytes: totalSize };
  }

  // -- Private helpers --

  private currentFilePath(): string {
    const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    return path.join(this.dataDir, `traces-${date}.jsonl`);
  }

  private async listTraceFiles(): Promise<string[]> {
    const fsp = await import("node:fs/promises");
    try {
      const entries = await fsp.readdir(this.dataDir);
      return entries
        .filter((e) => e.startsWith("traces-") && e.endsWith(".jsonl"))
        .sort()
        .map((e) => path.join(this.dataDir, e));
    } catch {
      return [];
    }
  }
}
