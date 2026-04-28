/**
 * Plugin entry point for skill-self-optimizer.
 *
 * This module exports the OpenClaw plugin definition with a `register(api)`
 * function that wires up:
 * - Plugin hooks for passive trace collection (llm_input, llm_output, after_tool_call)
 * - before_prompt_build hook for overlay injection
 * - CLI commands for manual control (openclaw optimizer ...)
 * - Custom /optimizer command for chat-based status
 */
import path from "node:path";
import { Compiler } from "./compile/compiler.js";
import { CandidateStore } from "./crystallize/candidate-store.js";
import { Crystallizer } from "./crystallize/crystallizer.js";
import { OverlayManager } from "./overlay/overlay-manager.js";
import { TraceCollector } from "./trace/trace-collector.js";
import { TraceStore } from "./trace/trace-store.js";
import { DEFAULT_CONFIG, type OptimizerConfig } from "./types.js";
import {
  statusCommand,
  candidatesCommand,
  acceptCommand,
  rejectCommand,
  historyCommand,
} from "./cli/commands.js";

// ---------------------------------------------------------------------------
// Logger type — mirrors OpenClaw's PluginLogger without importing core types.
// ---------------------------------------------------------------------------

type Logger = {
  debug?: (message: string) => void;
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

// ---------------------------------------------------------------------------
// Plugin API type — minimal shape for what we use from OpenClawPluginApi.
// We define this locally to avoid importing core internals.
// ---------------------------------------------------------------------------

// Typed hook event types — mirrors OpenClaw's PluginHookHandlerMap events
// without importing core internals.
type LlmInputEvent = {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  systemPrompt?: string;
  prompt: string;
  historyMessages: unknown[];
  imagesCount: number;
};

type LlmOutputEvent = {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  assistantTexts: string[];
  lastAssistant?: unknown;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
};

type AfterToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  runId?: string;
  toolCallId?: string;
  result?: unknown;
  error?: string;
  durationMs?: number;
};

type BeforePromptBuildEvent = {
  prompt: string;
  messages: unknown[];
};

type AgentContext = {
  agentId?: string;
  sessionKey?: string;
  [key: string]: unknown;
};

// Hook handler map — only the hooks we use.
type HookHandlerMap = {
  llm_input: (event: LlmInputEvent, ctx: AgentContext) => Promise<void> | void;
  llm_output: (event: LlmOutputEvent, ctx: AgentContext) => Promise<void> | void;
  after_tool_call: (event: AfterToolCallEvent, ctx: AgentContext) => Promise<void> | void;
  before_prompt_build: (event: BeforePromptBuildEvent, ctx: AgentContext) => Promise<void> | void;
};

type PluginApi = {
  id: string;
  name: string;
  source: string;
  rootDir?: string;
  config: Record<string, unknown>;
  pluginConfig?: Record<string, unknown>;
  logger: Logger;
  /** Typed hook registration — hooks are dispatched by the plugin hook runner. */
  on: <K extends keyof HookHandlerMap>(
    hookName: K,
    handler: HookHandlerMap[K],
    opts?: { priority?: number },
  ) => void;
  registerCommand: (def: {
    name: string;
    description: string;
    acceptsArgs?: boolean;
    handler: (ctx: Record<string, unknown>) => { text: string } | Promise<{ text: string }>;
  }) => void;
  registerCli: (
    registrar: (ctx: { program: unknown; config: unknown; logger: Logger }) => void,
    opts?: {
      commands?: string[];
      descriptors?: Array<{ name: string; description: string; hasSubcommands: boolean }>;
    },
  ) => void;
};

// ---------------------------------------------------------------------------
// Public types for createPlugin
// ---------------------------------------------------------------------------

export type PluginContext = {
  /** Plugin data directory (e.g. ~/.openclaw/plugins/skill-self-optimizer/). */
  dataDir: string;
  /** User's skill directory where new crystallized skills are written. */
  skillDir: string;
  /** Plugin configuration (merged with defaults). */
  config?: Partial<OptimizerConfig>;
  /** Logger instance provided by OpenClaw. */
  logger?: Logger;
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

const PREFIX = "[skill-self-optimizer]";

/**
 * Create and initialize the plugin instance.
 *
 * This is the main factory function called during plugin registration.
 * It constructs all internal modules with the correct wiring.
 */
export function createPlugin(context: PluginContext): PluginInstance {
  const log = context.logger;
  const config = mergeConfig(context.config);

  log?.info(`${PREFIX} initializing (trace=${config.trace.enabled}, autoCompile=${config.compile.autoCompile}, crystallize=${config.crystallize.enabled})`);

  // Construct data directory paths.
  const tracesDir = path.join(context.dataDir, "traces");
  const candidatesDir = path.join(context.dataDir, "candidates");

  log?.debug?.(`${PREFIX} data dirs: traces=${tracesDir}, candidates=${candidatesDir}`);

  // Create core modules — pass logger to each for structured diagnostics.
  const traceStore = new TraceStore({
    dataDir: tracesDir,
    config: config.trace,
    logger: log,
  });

  const overlayManager = new OverlayManager({ logger: log });
  const candidateStore = new CandidateStore(candidatesDir);

  const compiler = new Compiler({
    traceStore,
    overlayManager,
    config,
    logger: log,
  });

  const crystallizer = new Crystallizer({
    traceStore,
    candidateStore,
    config: config.crystallize,
    skillOutputDir: context.skillDir,
    logger: log,
  });

  const collector = new TraceCollector({
    store: traceStore,
    enabled: config.trace.enabled,
    logger: log,
  });

  log?.info(`${PREFIX} initialized successfully`);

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

// ---------------------------------------------------------------------------
// OpenClaw plugin definition — default export for the plugin loader
// ---------------------------------------------------------------------------

export default {
  id: "skill-self-optimizer",
  name: "Skill Self-Optimizer",
  description:
    "Automatic skill optimization and crystallization powered by DSPy-inspired compilation",

  register(api: PluginApi): void {
    const log = api.logger;
    log.info(`${PREFIX} registering plugin (source=${api.source})`);

    // Resolve data directory: use the plugin's rootDir or fall back to a
    // well-known path under the user's home .openclaw directory.
    const dataDir = api.rootDir
      ? path.join(api.rootDir, ".data")
      : path.join(
          process.env["HOME"] ?? process.env["USERPROFILE"] ?? ".",
          ".openclaw",
          "plugins",
          "skill-self-optimizer",
        );

    // Resolve user skill directory from config or default.
    const skillDir =
      (api.pluginConfig?.["skillDir"] as string | undefined) ??
      path.join(
        process.env["HOME"] ?? process.env["USERPROFILE"] ?? ".",
        ".catpaw",
        "skills",
      );

    log.info(`${PREFIX} dataDir=${dataDir}, skillDir=${skillDir}`);

    // Create the plugin instance with all modules wired up.
    const instance = createPlugin({
      dataDir,
      skillDir,
      config: api.pluginConfig as Partial<OptimizerConfig> | undefined,
      logger: log,
    });

    // ------------------------------------------------------------------
    // Register typed hooks: passive trace collection
    // Uses api.on() which registers into the typed hook runner
    // (registry.typedHooks), not the legacy internal hook system.
    // ------------------------------------------------------------------

    // llm_input — observe every LLM request for trace data.
    api.on("llm_input", (event) => {
      log.info(`${PREFIX} hook:llm_input fired runId=${event.runId} model=${event.model} provider=${event.provider}`);
      instance.collector.onLlmInput({
        runId: event.runId ?? "unknown",
        sessionId: event.sessionId,
        model: event.model,
        provider: event.provider,
        systemPrompt: event.systemPrompt,
        messageCount: Array.isArray(event.historyMessages)
          ? event.historyMessages.length
          : undefined,
        estimatedTokens: undefined,
      }).catch((err: unknown) => {
        log.error(`${PREFIX} hook:llm_input failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    // llm_output — observe every LLM response.
    api.on("llm_output", (event) => {
      log.info(`${PREFIX} hook:llm_output fired runId=${event.runId} model=${event.model} outputTokens=${event.usage?.output}`);
      instance.collector.onLlmOutput({
        runId: event.runId ?? "unknown",
        sessionId: event.sessionId,
        model: event.model,
        provider: event.provider,
        success: true,
        outputTokens: event.usage?.output,
        hasToolUse: undefined,
        responseSummary: Array.isArray(event.assistantTexts)
          ? event.assistantTexts.join("\n").slice(0, 500)
          : undefined,
      }).catch((err: unknown) => {
        log.error(`${PREFIX} hook:llm_output failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    // after_tool_call — observe tool executions.
    api.on("after_tool_call", (event) => {
      const toolName = event.toolName ?? "unknown";
      const success = !event.error;
      const durationMs = event.durationMs;
      log.info(`${PREFIX} hook:after_tool_call fired tool=${toolName} success=${success} duration=${durationMs ?? "?"}ms`);

      // Record both the call and its result in a single hook invocation.
      const runId = event.runId ?? "unknown";
      instance.collector.onToolCall({
        runId,
        toolName,
        argsSummary: event.params
          ? JSON.stringify(event.params).slice(0, 200)
          : undefined,
      }).catch((err: unknown) => {
        log.error(`${PREFIX} hook:after_tool_call (call) failed: ${err instanceof Error ? err.message : String(err)}`);
      });

      instance.collector.onToolResult({
        runId,
        toolName,
        success,
        resultSummary:
          typeof event.result === "string"
            ? event.result.slice(0, 300)
            : undefined,
        durationMs,
      }).catch((err: unknown) => {
        log.error(`${PREFIX} hook:after_tool_call (result) failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    // before_prompt_build — inject compiled overlay into the system prompt.
    api.on("before_prompt_build", async (_event) => {
      // This hook is a placeholder for overlay injection. In a full
      // implementation, we would read the overlay for the active skill
      // and return prependSystemContext / appendSystemContext.
      // For now, log that the hook fired so we can verify registration.
      log.info(`${PREFIX} hook:before_prompt_build fired`);
    });

    log.info(`${PREFIX} registered 4 hooks (llm_input, llm_output, after_tool_call, before_prompt_build)`);

    // ------------------------------------------------------------------
    // Register /optimizer chat command
    // ------------------------------------------------------------------

    api.registerCommand({
      name: "optimizer",
      description: "Show skill optimizer status (trace collection, compilable skills, candidates)",
      async handler() {
        log.debug?.(`${PREFIX} command:/optimizer invoked`);
        try {
          const status = await statusCommand({
            traceStore: instance.traceStore,
            compiler: instance.compiler,
            crystallizer: instance.crystallizer,
            traceEnabled: instance.config.trace.enabled,
          });

          const lines: string[] = [
            "**Skill Self-Optimizer Status**",
            "",
            `Trace collection: ${status.trace.enabled ? "enabled" : "disabled"}`,
            `Trace files: ${status.trace.fileCount} (${status.trace.totalSizeMb} MB)`,
            "",
          ];

          if (status.compile.compilableSkills.length > 0) {
            lines.push("Compilable skills:");
            for (const s of status.compile.compilableSkills) {
              lines.push(`  - ${s.skillName}: ${s.traceCount} traces, avg quality ${s.avgQuality.toFixed(2)}`);
            }
          } else {
            lines.push("No skills ready for compilation yet.");
          }

          lines.push("");
          lines.push(`Pending candidates: ${status.crystallize.pendingCandidates}`);

          log.info(`${PREFIX} command:/optimizer completed`);
          return { text: lines.join("\n") };
        } catch (err) {
          log.error(`${PREFIX} command:/optimizer failed: ${err instanceof Error ? err.message : String(err)}`);
          return { text: `Optimizer status error: ${err instanceof Error ? err.message : String(err)}` };
        }
      },
    });

    log.info(`${PREFIX} registered /optimizer command`);

    // ------------------------------------------------------------------
    // Register CLI subcommands (openclaw optimizer ...)
    // ------------------------------------------------------------------

    api.registerCli((ctx) => {
      // Minimal Commander-like type for subcommand registration.
      type Cmd = {
        description: (desc: string) => Cmd;
        command: (name: string) => Cmd;
        argument: (name: string, desc: string) => Cmd;
        action: (fn: (...args: unknown[]) => void | Promise<void>) => Cmd;
      };

      const program = ctx.program as { command: (name: string) => Cmd };

      const cmd = program.command("optimizer").description("Skill Self-Optimizer commands");

      // openclaw optimizer status
      cmd.command("status").description("Show optimizer status").action(async () => {
        log.info(`${PREFIX} cli:optimizer status`);
        const status = await statusCommand({
          traceStore: instance.traceStore,
          compiler: instance.compiler,
          crystallizer: instance.crystallizer,
          traceEnabled: instance.config.trace.enabled,
        });
        console.log(JSON.stringify(status, null, 2));
      });

      // openclaw optimizer candidates
      cmd.command("candidates").description("List pending crystallization candidates").action(async () => {
        log.info(`${PREFIX} cli:optimizer candidates`);
        const result = await candidatesCommand({
          crystallizer: instance.crystallizer,
        });
        if (result.candidates.length === 0) {
          console.log("No pending candidates.");
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
      });

      // openclaw optimizer accept <id>
      cmd.command("accept").description("Accept a crystallization candidate")
        .argument("<id>", "Candidate ID to accept")
        .action(async (candidateId: unknown) => {
        log.info(`${PREFIX} cli:optimizer accept ${candidateId}`);
        const result = await acceptCommand({
          crystallizer: instance.crystallizer,
          candidateId: candidateId as string,
        });
        if (result.success) {
          console.log(`Accepted! Skill written to: ${result.skillPath}`);
        } else {
          console.error(`Failed: ${result.error}`);
        }
      });

      // openclaw optimizer reject <id>
      cmd.command("reject").description("Reject a crystallization candidate")
        .argument("<id>", "Candidate ID to reject")
        .action(async (candidateId: unknown) => {
        log.info(`${PREFIX} cli:optimizer reject ${candidateId}`);
        const result = await rejectCommand({
          crystallizer: instance.crystallizer,
          candidateId: candidateId as string,
        });
        console.log(result.success ? "Rejected." : "Failed to reject.");
      });

      // openclaw optimizer history
      cmd.command("history").description("Show compilation and crystallization history").action(async () => {
        log.info(`${PREFIX} cli:optimizer history`);
        const result = await historyCommand({
          overlayManager: instance.overlayManager,
          crystallizer: instance.crystallizer,
          skillDirs: [], // Populated at runtime from active skill list.
        });
        if (result.entries.length === 0) {
          console.log("No history yet.");
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
      });
    }, {
      commands: ["optimizer"],
      descriptors: [{
        name: "optimizer",
        description: "Skill Self-Optimizer commands (status, candidates, accept, reject, history)",
        hasSubcommands: true,
      }],
    });

    log.info(`${PREFIX} registered CLI subcommands (optimizer status|candidates|accept|reject|history)`);
    log.info(`${PREFIX} registration complete`);
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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
