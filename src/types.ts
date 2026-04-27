/**
 * Core type definitions for the skill-self-optimizer plugin.
 *
 * These types define the data model shared across all modules:
 * trace collection, compilation, overlay, and crystallization.
 */

// ---------------------------------------------------------------------------
// Trace types — raw interaction data collected from plugin hooks
// ---------------------------------------------------------------------------

export type TraceEventKind = "llm_input" | "llm_output" | "tool_call" | "tool_result" | "metric";

export type TraceEvent = {
  /** Unique event identifier. */
  id: string;
  /** ISO-8601 timestamp. */
  ts: string;
  /** Which hook produced this event. */
  kind: TraceEventKind;
  /** Agent run identifier (groups events within a single agent invocation). */
  runId: string;
  /** Session identifier (groups runs within a conversation). */
  sessionId?: string;
  /** The skill that was active when this event was recorded, if any. */
  skillName?: string;
  /** The skill file path, if a skill was active. */
  skillPath?: string;
  /** Payload varies by kind. */
  payload: TracePayload;
};

export type TracePayload =
  | LlmInputPayload
  | LlmOutputPayload
  | ToolCallPayload
  | ToolResultPayload
  | MetricPayload;

export type LlmInputPayload = {
  kind: "llm_input";
  /** Model identifier (e.g. "sonnet-4.6"). */
  model?: string;
  /** Provider identifier. */
  provider?: string;
  /** System prompt hash (not the full prompt, for privacy). */
  systemPromptHash?: string;
  /** Number of messages in the conversation. */
  messageCount?: number;
  /** Total estimated input tokens. */
  estimatedTokens?: number;
};

export type LlmOutputPayload = {
  kind: "llm_output";
  model?: string;
  provider?: string;
  /** Whether the LLM response completed successfully. */
  success: boolean;
  /** Output token count. */
  outputTokens?: number;
  /** Latency in milliseconds. */
  latencyMs?: number;
  /** If tool use was requested in the response. */
  hasToolUse?: boolean;
  /** Truncated/summarized response for few-shot demo extraction. */
  responseSummary?: string;
};

export type ToolCallPayload = {
  kind: "tool_call";
  toolName: string;
  /** Sanitized argument summary (no secrets or PII). */
  argsSummary?: string;
};

export type ToolResultPayload = {
  kind: "tool_result";
  toolName: string;
  success: boolean;
  /** Truncated result summary. */
  resultSummary?: string;
  /** Duration in milliseconds. */
  durationMs?: number;
};

export type MetricPayload = {
  kind: "metric";
  /** Metric name (e.g. "user_satisfaction", "task_completed"). */
  name: string;
  /** Metric value (0-1 normalized). */
  value: number;
  /** How this metric was derived. */
  source: "explicit" | "inferred";
};

// ---------------------------------------------------------------------------
// Trace Session — a complete interaction sequence
// ---------------------------------------------------------------------------

export type TraceSession = {
  /** Session/run identifier. */
  runId: string;
  sessionId?: string;
  /** Ordered events in this session. */
  events: TraceEvent[];
  /** Which skill was invoked (if any). */
  skillName?: string;
  /** Overall success metric for this session. */
  success?: boolean;
  /** Computed quality score (0-1). */
  qualityScore?: number;
  /** Tool call sequence (ordered tool names). */
  toolSequence: string[];
  /** Start time. */
  startedAt: string;
  /** End time. */
  endedAt?: string;
};

// ---------------------------------------------------------------------------
// Overlay types — compiled optimization artifacts
// ---------------------------------------------------------------------------

export type CompiledOverlay = {
  /** Schema version for forward compatibility. */
  schemaVersion: 1;
  /** SHA-256 hash of the base SKILL.md content; used for auto-invalidation. */
  baseSkillHash: string;
  /** Optimized instructions to replace or augment the skill's instructions. */
  optimizedInstructions?: string;
  /** Few-shot demonstrations extracted from high-quality traces. */
  fewShotDemos?: FewShotDemo[];
  /** Compilation metadata. */
  compiledAt: string;
  /** Number of traces used for this compilation. */
  traceCount: number;
  /** Average quality score of traces used. */
  avgQualityScore: number;
  /** Compilation engine version. */
  engineVersion: string;
};

export type FewShotDemo = {
  /** Human-readable label for this demo. */
  label?: string;
  /** The user's input/request in this demo. */
  input: string;
  /** The ideal response/procedure. */
  output: string;
  /** Quality score of the source trace. */
  qualityScore: number;
};

// ---------------------------------------------------------------------------
// Crystallization types — new skill proposals
// ---------------------------------------------------------------------------

export type CrystallizationCandidate = {
  /** Unique candidate identifier. */
  id: string;
  /** Proposed skill name. */
  proposedName: string;
  /** Proposed skill description (trigger words). */
  proposedDescription: string;
  /** Proposed SKILL.md body content. */
  proposedContent: string;
  /** Confidence score (0-1). */
  confidence: number;
  /** Source pattern fingerprint. */
  patternFingerprint: string;
  /** Run IDs of the traces that contributed to this candidate. */
  sourceTraceIds: string[];
  /** Relationship to existing skills. */
  relatedSkills: SkillRelation[];
  /** When this candidate was generated. */
  createdAt: string;
  /** Current status. */
  status: "pending" | "accepted" | "rejected";
  /** Estimated usage frequency description. */
  estimatedFrequency?: string;
};

export type SkillRelation = {
  skillName: string;
  relationship: "complementary" | "overlapping" | "specialization" | "generalization";
};

// ---------------------------------------------------------------------------
// Pattern Detection types
// ---------------------------------------------------------------------------

export type InteractionPattern = {
  /** Stable fingerprint for this pattern. */
  fingerprint: string;
  /** Semantic intent cluster label. */
  intentCluster: string;
  /** Typical tool call sequence. */
  toolSequence: string[];
  /** Output structure description. */
  outputStructure: string;
  /** How many times this pattern has been observed. */
  occurrenceCount: number;
  /** How many times it completed successfully. */
  successCount: number;
  /** First observation timestamp. */
  firstSeen: string;
  /** Most recent observation timestamp. */
  lastSeen: string;
  /** Representative trace sessions (capped). */
  exemplarTraces: TraceSession[];
};

// ---------------------------------------------------------------------------
// Plugin Configuration
// ---------------------------------------------------------------------------

export type OptimizerConfig = {
  trace: {
    /** Whether trace collection is enabled. */
    enabled: boolean;
    /** Maximum storage in MB before rotation. */
    maxStorageMb: number;
    /** Days to retain traces. */
    retentionDays: number;
  };
  compile: {
    /** Auto-compile when enough traces accumulate. */
    autoCompile: boolean;
    /** Minimum traces required before compiling a skill. */
    minTracesPerSkill: number;
    /** Minimum quality score for traces to be included. */
    qualityThreshold: number;
    /** Maximum few-shot demos per overlay. */
    maxDemos: number;
    /** Maximum LLM tokens to spend per compilation. */
    maxCompileTokens: number;
  };
  crystallize: {
    /** Whether crystallization is enabled. */
    enabled: boolean;
    /** How candidates are surfaced. */
    confirmationMode: "suggest" | "auto" | "manual";
    /** Minimum pattern occurrences before crystallization. */
    minOccurrences: number;
    /** Minimum success rate for a pattern. */
    minSuccessRate: number;
    /** Rolling window in days for pattern detection. */
    windowDays: number;
    /** Maximum concurrent candidates. */
    maxCandidates: number;
  };
};

export const DEFAULT_CONFIG: OptimizerConfig = {
  trace: {
    enabled: true,
    maxStorageMb: 100,
    retentionDays: 30,
  },
  compile: {
    autoCompile: true,
    minTracesPerSkill: 5,
    qualityThreshold: 0.7,
    maxDemos: 3,
    maxCompileTokens: 50_000,
  },
  crystallize: {
    enabled: true,
    confirmationMode: "suggest",
    minOccurrences: 3,
    minSuccessRate: 0.7,
    windowDays: 7,
    maxCandidates: 10,
  },
};
