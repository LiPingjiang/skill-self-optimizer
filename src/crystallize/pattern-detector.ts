/**
 * Pattern Detector — identifies recurring interaction patterns from traces
 * that are NOT covered by any existing skill.
 *
 * This is the "discovery" side of skill evolution: while the Compiler
 * optimizes existing skills, the PatternDetector finds opportunities
 * for entirely new skills.
 *
 * Detection strategy:
 * 1. Filter to "skillless" sessions (no skill was active)
 * 2. Cluster by tool sequence similarity
 * 3. Within clusters, check frequency + success rate thresholds
 * 4. Generate stable fingerprints for tracking
 */
import type { InteractionPattern, OptimizerConfig, TraceSession } from "../types.js";
import { shortFingerprint } from "../utils/crypto.js";

export type PatternDetectionResult = {
  /** Patterns that meet all thresholds. */
  readyPatterns: InteractionPattern[];
  /** Patterns that are emerging but not yet at threshold. */
  emergingPatterns: InteractionPattern[];
  /** Total skillless sessions analyzed. */
  analyzedCount: number;
};

/**
 * Detect recurring patterns in skillless trace sessions.
 */
export function detectPatterns(
  sessions: TraceSession[],
  config: OptimizerConfig["crystallize"],
  existingSkillNames: Set<string>,
): PatternDetectionResult {
  // Step 1: Filter to sessions without an active skill.
  const skilllessSessions = sessions.filter(
    (s) => !s.skillName || !existingSkillNames.has(s.skillName),
  );

  if (skilllessSessions.length === 0) {
    return { readyPatterns: [], emergingPatterns: [], analyzedCount: 0 };
  }

  // Step 2: Cluster by tool sequence similarity.
  const clusters = clusterByToolSequence(skilllessSessions);

  // Step 3: Build InteractionPattern from each cluster.
  const windowCutoff = new Date(
    Date.now() - config.windowDays * 24 * 60 * 60 * 1000,
  ).toISOString();

  const readyPatterns: InteractionPattern[] = [];
  const emergingPatterns: InteractionPattern[] = [];

  for (const [clusterKey, clusterSessions] of clusters) {
    // Only count sessions within the time window.
    const recentSessions = clusterSessions.filter((s) => s.startedAt >= windowCutoff);
    if (recentSessions.length === 0) continue;

    const successCount = recentSessions.filter((s) => s.success).length;
    const successRate = successCount / recentSessions.length;

    // Build a representative tool sequence from the cluster.
    const toolSequence = buildRepresentativeToolSequence(clusterSessions);

    const pattern: InteractionPattern = {
      fingerprint: shortFingerprint(clusterKey),
      intentCluster: clusterKey,
      toolSequence,
      outputStructure: inferOutputStructure(clusterSessions),
      occurrenceCount: recentSessions.length,
      successCount,
      firstSeen: clusterSessions.reduce(
        (min, s) => (s.startedAt < min ? s.startedAt : min),
        clusterSessions[0]!.startedAt,
      ),
      lastSeen: clusterSessions.reduce(
        (max, s) => (s.startedAt > max ? s.startedAt : max),
        clusterSessions[0]!.startedAt,
      ),
      // Keep top exemplar traces (by quality, max 5).
      exemplarTraces: clusterSessions
        .filter((s) => s.success)
        .sort((a, b) => (b.qualityScore ?? 0) - (a.qualityScore ?? 0))
        .slice(0, 5),
    };

    if (
      recentSessions.length >= config.minOccurrences &&
      successRate >= config.minSuccessRate
    ) {
      readyPatterns.push(pattern);
    } else if (recentSessions.length >= 2) {
      emergingPatterns.push(pattern);
    }
  }

  return {
    readyPatterns: readyPatterns.sort((a, b) => b.occurrenceCount - a.occurrenceCount),
    emergingPatterns: emergingPatterns.sort((a, b) => b.occurrenceCount - a.occurrenceCount),
    analyzedCount: skilllessSessions.length,
  };
}

// -- Clustering helpers --

/**
 * Cluster sessions by tool sequence similarity.
 *
 * Two sessions are in the same cluster if their tool sequences have
 * a Jaccard similarity >= 0.5 (they share at least half their tools).
 * For efficiency, we use a simplified approach: normalize tool sequences
 * to sorted unique tool sets and group by that key.
 */
function clusterByToolSequence(sessions: TraceSession[]): Map<string, TraceSession[]> {
  const clusters = new Map<string, TraceSession[]>();

  for (const session of sessions) {
    // Normalize: sorted unique tool names.
    const key = [...new Set(session.toolSequence)].sort().join("+") || "(no-tools)";
    const existing = clusters.get(key);
    if (existing) {
      existing.push(session);
    } else {
      clusters.set(key, [session]);
    }
  }

  return clusters;
}

/**
 * Build a representative tool sequence from a cluster.
 * Uses the most common ordering across sessions.
 */
function buildRepresentativeToolSequence(sessions: TraceSession[]): string[] {
  // Find the sequence that appears most often.
  const seqCounts = new Map<string, number>();
  for (const session of sessions) {
    const key = session.toolSequence.join(",");
    seqCounts.set(key, (seqCounts.get(key) ?? 0) + 1);
  }

  let bestSeq = "";
  let bestCount = 0;
  for (const [seq, count] of seqCounts) {
    if (count > bestCount) {
      bestSeq = seq;
      bestCount = count;
    }
  }

  return bestSeq ? bestSeq.split(",") : [];
}

/**
 * Infer the output structure from successful sessions in a cluster.
 */
function inferOutputStructure(sessions: TraceSession[]): string {
  const successful = sessions.filter((s) => s.success);
  if (successful.length === 0) return "unknown";

  // Check if outputs tend to involve file creation, text response, etc.
  const hasFileTools = successful.some((s) =>
    s.toolSequence.some((t) => t.includes("write") || t.includes("file") || t.includes("save")),
  );
  const hasReadTools = successful.some((s) =>
    s.toolSequence.some((t) => t.includes("read") || t.includes("search") || t.includes("grep")),
  );
  const hasBashTools = successful.some((s) =>
    s.toolSequence.some((t) => t.includes("bash") || t.includes("terminal") || t.includes("exec")),
  );

  const parts: string[] = [];
  if (hasFileTools) parts.push("file-generation");
  if (hasReadTools) parts.push("information-retrieval");
  if (hasBashTools) parts.push("command-execution");

  return parts.length > 0 ? parts.join(", ") : "conversational";
}
