/**
 * Public API barrel — the external contract for this plugin.
 *
 * Other packages should import from "skill-self-optimizer/api" for
 * type-only or lightweight runtime imports, not from deep internal paths.
 */
export { createPlugin } from "./index.js";
export type { PluginContext, PluginInstance } from "./index.js";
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
export { OverlayManager, OVERLAY_DIR, OVERLAY_FILENAME } from "./overlay/index.js";
export { CompiledOverlaySchema } from "./overlay/index.js";
