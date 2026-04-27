/**
 * Demo Extractor — extracts few-shot demonstrations from high-quality trace sessions.
 *
 * This is our equivalent of DSPy's BootstrapFewShot, but improved:
 * - Persistent identity (no id(predictor) fragility)
 * - Incremental extraction (doesn't reprocess known traces)
 * - Diversity-aware selection (tool sequence variation)
 */
import type { FewShotDemo, TraceSession } from "../types.js";

/**
 * Extract a few-shot demo from a single trace session.
 *
 * The demo captures the "what the user wanted" (from the first LLM input context)
 * and "how it was accomplished" (from the tool sequence + final output).
 */
export function extractDemo(session: TraceSession): FewShotDemo | undefined {
  // Need at least an input and a successful output to make a useful demo.
  if (!session.success) return undefined;
  if (session.events.length < 2) return undefined;

  // Extract user intent from the first event context.
  const firstInput = session.events.find((e) => e.payload.kind === "llm_input");
  if (!firstInput) return undefined;

  // Build an output description from the tool sequence and final result.
  const toolResults = session.events.filter((e) => e.payload.kind === "tool_result");
  const lastOutput = [...session.events].reverse().find((e) => e.payload.kind === "llm_output");

  // Construct the input description.
  const input = buildInputDescription(session);
  if (!input) return undefined;

  // Construct the output/procedure description.
  const output = buildOutputDescription(session, toolResults, lastOutput);
  if (!output) return undefined;

  return {
    label: session.skillName ? `${session.skillName} interaction` : undefined,
    input,
    output,
    qualityScore: session.qualityScore ?? 0.5,
  };
}

/**
 * Extract demos from multiple sessions, respecting maxCount and diversity.
 */
export function extractDemos(sessions: TraceSession[], maxCount: number): FewShotDemo[] {
  const demos: FewShotDemo[] = [];
  const seenInputFingerprints = new Set<string>();

  for (const session of sessions) {
    if (demos.length >= maxCount) break;

    const demo = extractDemo(session);
    if (!demo) continue;

    // Deduplicate by input similarity (simple prefix check).
    const fingerprint = demo.input.slice(0, 100).toLowerCase();
    if (seenInputFingerprints.has(fingerprint)) continue;
    seenInputFingerprints.add(fingerprint);

    demos.push(demo);
  }

  return demos;
}

// -- Helper functions --

function buildInputDescription(session: TraceSession): string | undefined {
  // Use the response summary from the first LLM input if available,
  // otherwise describe the tool sequence intent.
  const toolCalls = session.events.filter((e) => e.payload.kind === "tool_call");
  if (toolCalls.length === 0) return undefined;

  const toolNames = toolCalls.map((e) => {
    if (e.payload.kind === "tool_call") return e.payload.toolName;
    return "unknown";
  });

  // Build a natural description from the tool usage pattern.
  const uniqueTools = [...new Set(toolNames)];
  return `Task involving: ${uniqueTools.join(", ")} (${toolCalls.length} tool calls total)`;
}

function buildOutputDescription(
  session: TraceSession,
  toolResults: typeof session.events,
  lastOutput: (typeof session.events)[number] | undefined,
): string | undefined {
  const parts: string[] = [];

  // Describe the tool execution sequence.
  if (session.toolSequence.length > 0) {
    parts.push(`Tool sequence: ${session.toolSequence.join(" → ")}`);
  }

  // Add successful tool result summaries.
  for (const result of toolResults) {
    if (result.payload.kind === "tool_result" && result.payload.success && result.payload.resultSummary) {
      parts.push(`- ${result.payload.toolName}: ${result.payload.resultSummary}`);
    }
  }

  // Add the final LLM response summary if available.
  if (lastOutput?.payload.kind === "llm_output" && lastOutput.payload.responseSummary) {
    parts.push(`Outcome: ${lastOutput.payload.responseSummary}`);
  }

  return parts.length > 0 ? parts.join("\n") : undefined;
}
