/**
 * Plugin entry point for skill-self-optimizer.
 *
 * This module exports the plugin registration function that OpenClaw
 * calls when the plugin is loaded. It wires up all internal modules:
 * trace collection, compilation, overlay management, and crystallization.
 *
 * The plugin integrates through OpenClaw's standard extension points:
 * - Plugin hooks for passive trace collection
 * - CLI commands for manual control
 * - ContextEngine/before_prompt_build for overlay injection
 */
import path from "node:path";
import { Compiler } from "./compile/compiler.js";
import { CandidateStore } from "./crystallize/candidate-store.js";
import { Crystallizer } from "./crystallize/crystallizer.js";
import { OverlayManager } from "./overlay/overlay-manager.js";
import { TraceCollector } from "./trace/trace-collector.js";
import { TraceStore } from "./trace/trace-store.js";
import { DEFAULT_CONFIG, type OptimizerConfig } from "./types.js";

export type PluginContext = {
  /** Plugin data directory (e.g. ~/.openclaw/plugins/skill-self-optimizer/). */
  dataDir: string;
  /** User's skill directory where new crystallized skills are written. */
  skillDir: string;
  /** Plugin configuration (merged with defaults). */
  config?: Partial<OptimizerConfig>;
};

export type PluginInstance = {
  /** The trace collector — attach to plugin hooks. */
  collector: TraceCollector;
  /** The overlay manager — use in before_prompt_build. */
  overlayManager: OverlayManager;
  /** The compiler — run manually or on auto-compile triggers. */
  compiler: Compiler;
  /** The crystallizer — run periodically to discover new skills. */
  crystallizer: Crystallizer;
  /** The trace store — query for status/debugging. */
  traceStore: TraceStore;
  /** The candidate store — manage crystallization candidates. */
  candidateStore: CandidateStore;
  /** Resolved configuration. */
  config: OptimizerConfig;
};

/**
 * Create and initialize the plugin instance.
 *
 * This is the main factory function called during plugin registration.
 * It constructs all internal modules with the correct wiring.
 */
export function createPlugin(context: PluginContext): PluginInstance {
  const config = mergeConfig(context.config);

  // Construct data directory paths.
  const tracesDir = path.join(context.dataDir, "traces");
  const candidatesDir = path.join(context.dataDir, "candidates");

  // Create core modules.
  const traceStore = new TraceStore({
    dataDir: tracesDir,
    config: config.trace,
  });

  const overlayManager = new OverlayManager();
  const candidateStore = new CandidateStore(candidatesDir);

  const compiler = new Compiler({
    traceStore,
    overlayManager,
    config,
  });

  const crystallizer = new Crystallizer({
    traceStore,
    candidateStore,
    config: config.crystallize,
    skillOutputDir: context.skillDir,
  });

  const collector = new TraceCollector({
    store: traceStore,
    enabled: config.trace.enabled,
  });

  return {
    collector,
    overlayManager,
    compiler,
    crystallizer,
    traceStore,
    candidateStore,
    config,
  };
}

/**
 * Merge user-provided partial config with defaults.
 */
function mergeConfig(partial?: Partial<OptimizerConfig>): OptimizerConfig {
  if (!partial) return { ...DEFAULT_CONFIG };

  return {
    trace: { ...DEFAULT_CONFIG.trace, ...partial.trace },
    compile: { ...DEFAULT_CONFIG.compile, ...partial.compile },
    crystallize: { ...DEFAULT_CONFIG.crystallize, ...partial.crystallize },
  };
}

// Re-export public API for external consumers.
export type {
  OptimizerConfig,
  CompiledOverlay,
  FewShotDemo,
  CrystallizationCandidate,
  TraceEvent,
  TraceSession,
  InteractionPattern,
} from "./types.js";
export { DEFAULT_CONFIG } from "./types.js";
