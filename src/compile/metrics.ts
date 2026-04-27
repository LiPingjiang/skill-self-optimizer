/**
 * Metric evaluation for trace sessions.
 *
 * Unlike DSPy's stateless evaluator, we support incremental metric
 * accumulation and composite scoring that combines multiple signals.
 */
import type { TraceSession } from "../types.js";

export type MetricResult = {
  /** Overall score (0-1). */
  score: number;
  /** Individual signal scores for debugging/transparency. */
  signals: Record<string, number>;
  /** Whether this session passes the quality threshold. */
  passes: boolean;
};

export type MetricConfig = {
  /** Minimum score to pass. */
  threshold: number;
  /** Weight for each signal (must sum to ~1.0). */
  weights?: Partial<Record<string, number>>;
};

const DEFAULT_WEIGHTS: Record<string, number> = {
  completion: 0.35,
  toolSuccess: 0.25,
  efficiency: 0.2,
  latency: 0.2,
};

/**
 * Evaluate a trace session's quality using composite metrics.
 *
 * Signals:
 * - completion: did the session end successfully?
 * - toolSuccess: what fraction of tool calls succeeded?
 * - efficiency: fewer LLM round-trips for the same result is better
 * - latency: faster responses score higher (normalized against a baseline)
 */
export function evaluateSession(session: TraceSession, config: MetricConfig): MetricResult {
  const weights = { ...DEFAULT_WEIGHTS, ...config.weights };
  const signals: Record<string, number> = {};

  // Completion signal: binary success/failure.
  signals.completion = session.success === true ? 1.0 : session.success === false ? 0.0 : 0.5;

  // Tool success rate.
  const toolResults = session.events.filter((e) => e.payload.kind === "tool_result");
  if (toolResults.length > 0) {
    const successes = toolResults.filter(
      (e) => e.payload.kind === "tool_result" && e.payload.success,
    ).length;
    signals.toolSuccess = successes / toolResults.length;
  } else {
    signals.toolSuccess = 1.0; // No tools = no tool failures.
  }

  // Efficiency: fewer LLM calls is better. Baseline: 1-3 calls is ideal.
  const llmCalls = session.events.filter((e) => e.payload.kind === "llm_output").length;
  if (llmCalls <= 1) {
    signals.efficiency = 1.0;
  } else if (llmCalls <= 3) {
    signals.efficiency = 0.8;
  } else if (llmCalls <= 6) {
    signals.efficiency = 0.5;
  } else {
    signals.efficiency = 0.3;
  }

  // Latency: normalize against a 30-second baseline for the full session.
  const startMs = new Date(session.startedAt).getTime();
  const endMs = session.endedAt ? new Date(session.endedAt).getTime() : startMs;
  const durationSec = (endMs - startMs) / 1000;
  if (durationSec <= 5) {
    signals.latency = 1.0;
  } else if (durationSec <= 15) {
    signals.latency = 0.8;
  } else if (durationSec <= 30) {
    signals.latency = 0.6;
  } else if (durationSec <= 60) {
    signals.latency = 0.4;
  } else {
    signals.latency = 0.2;
  }

  // Weighted composite score.
  let score = 0;
  let totalWeight = 0;
  for (const [key, w] of Object.entries(weights)) {
    if (signals[key] !== undefined && w !== undefined) {
      score += signals[key]! * w;
      totalWeight += w;
    }
  }
  score = totalWeight > 0 ? score / totalWeight : 0.5;

  return {
    score,
    signals,
    passes: score >= config.threshold,
  };
}

/**
 * Select the top-N sessions by quality score.
 * Uses diversity sampling (similar to DSPy's 50/50 strategy) to ensure
 * demos cover varied interaction patterns rather than N copies of the same thing.
 */
export function selectTopSessions(
  sessions: TraceSession[],
  maxCount: number,
  config: MetricConfig,
): TraceSession[] {
  // First, filter to sessions that pass the threshold.
  const passing = sessions
    .map((s) => ({ session: s, result: evaluateSession(s, config) }))
    .filter((x) => x.result.passes)
    .sort((a, b) => b.result.score - a.result.score);

  if (passing.length <= maxCount) {
    return passing.map((x) => x.session);
  }

  // Diversity sampling: alternate between highest-quality and most-diverse.
  const selected: TraceSession[] = [];
  const selectedToolSeqs = new Set<string>();

  // First half: highest quality.
  const qualityCount = Math.ceil(maxCount / 2);
  for (const item of passing) {
    if (selected.length >= qualityCount) break;
    selected.push(item.session);
    selectedToolSeqs.add(item.session.toolSequence.join(","));
  }

  // Second half: most diverse tool sequences among remaining.
  const remaining = passing.filter((x) => !selected.includes(x.session));
  for (const item of remaining) {
    if (selected.length >= maxCount) break;
    const seqKey = item.session.toolSequence.join(",");
    if (!selectedToolSeqs.has(seqKey)) {
      selected.push(item.session);
      selectedToolSeqs.add(seqKey);
    }
  }

  // Fill any remaining slots with next-best quality.
  for (const item of remaining) {
    if (selected.length >= maxCount) break;
    if (!selected.includes(item.session)) {
      selected.push(item.session);
    }
  }

  return selected;
}
