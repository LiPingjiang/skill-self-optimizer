/**
 * Plugin entry point for skill-self-optimizer.
 *
 * This module exports the OpenClaw plugin definition with a `register(api)`
 * function that wires up:
 * - Plugin hooks for passive trace collection (llm_input, llm_output, after_tool_call)
 * - before_prompt_build hook for overlay injection
 * - agent_end / session_end hooks for automatic compilation and crystallization
 * - Skill detection to tag traces with the active skill name
 * - CLI commands for manual control (openclaw optimizer ...)
 * - Custom /optimizer command for chat-based status
 */
import path from "node:path";
import fsp from "node:fs/promises";
import { Compiler } from "./compile/compiler.js";
import { CandidateStore } from "./crystallize/candidate-store.js";
import { Crystallizer } from "./crystallize/crystallizer.js";
import { createLlmInvoker, type SubagentApi } from "./llm/invoker.js";
import { AutoRunner } from "./orchestrate/auto-runner.js";
import { OverlayManager } from "./overlay/overlay-manager.js";
import { SkillDetector } from "./trace/skill-detector.js";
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

type BeforePromptBuildResult = {
  systemPrompt?: string;
  prependContext?: string;
  prependSystemContext?: string;
  appendSystemContext?: string;
};

type AgentEndEvent = {
  messages: unknown[];
  success: boolean;
  error?: string;
  durationMs?: number;
};

type SessionEndEvent = {
  sessionId: string;
  sessionKey?: string;
  messageCount: number;
  durationMs?: number;
  reason?: string;
  sessionFile?: string;
};

type AgentContext = {
  runId?: string;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  modelProviderId?: string;
  modelId?: string;
  [key: string]: unknown;
};

type SessionContext = {
  agentId?: string;
  sessionId: string;
  sessionKey?: string;
};

// Hook handler map — all hooks we register.
type HookHandlerMap = {
  llm_input: (event: LlmInputEvent, ctx: AgentContext) => Promise<void> | void;
  llm_output: (event: LlmOutputEvent, ctx: AgentContext) => Promise<void> | void;
  after_tool_call: (event: AfterToolCallEvent, ctx: AgentContext) => Promise<void> | void;
  before_prompt_build: (
    event: BeforePromptBuildEvent,
    ctx: AgentContext,
  ) => Promise<BeforePromptBuildResult | void> | BeforePromptBuildResult | void;
  agent_end: (event: AgentEndEvent, ctx: AgentContext) => Promise<void> | void;
  session_end: (event: SessionEndEvent, ctx: SessionContext) => Promise<void> | void;
};

// Plugin runtime type — minimal shape for subagent access.
type PluginRuntime = {
  subagent: SubagentApi;
  [key: string]: unknown;
};

type PluginApi = {
  id: string;
  name: string;
  source: string;
  rootDir?: string;
  config: Record<string, unknown>;
  pluginConfig?: Record<string, unknown>;
  runtime: PluginRuntime;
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
  /** The skill detector — figures out which skill is active. */
  skillDetector: SkillDetector;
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

  const skillDetector = new SkillDetector(context.skillDir, log);

  log?.info(`${PREFIX} initialized successfully`);

  return {
    collector,
    overlayManager,
    compiler,
    crystallizer,
    traceStore,
    candidateStore,
    skillDetector,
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
    // Create the LLM invoker (subagent primary, HTTP fallback).
    // The subagent API is available from the plugin runtime.
    // ------------------------------------------------------------------

    const invokeLlm = createLlmInvoker({
      subagent: api.runtime?.subagent,
      config: {
        provider: api.pluginConfig?.["llmProvider"] as string | undefined,
        model: api.pluginConfig?.["llmModel"] as string | undefined,
      },
      logger: log,
    });

    // ------------------------------------------------------------------
    // Create the AutoRunner for automatic optimization after agent/session end.
    // ------------------------------------------------------------------

    const autoRunner = new AutoRunner({
      compiler: instance.compiler,
      crystallizer: instance.crystallizer,
      overlayManager: instance.overlayManager,
      config: instance.config,
      invokeLlm,
      skillDir,
      logger: log,
    });

    // ------------------------------------------------------------------
    // Shared state: last detected skill per session (populated by llm_input,
    // consumed by all subsequent hooks in the same run).
    // ------------------------------------------------------------------

    const sessionSkillCache = new Map<string, { skillName: string; skillPath: string }>();

    /**
     * Detect the active skill for the current run. Uses cached value if
     * available, otherwise asks the SkillDetector.
     */
    async function detectSkill(
      sessionKey: string | undefined,
      systemPrompt?: string,
    ): Promise<{ skillName?: string; skillPath?: string }> {
      if (sessionKey && sessionSkillCache.has(sessionKey)) {
        return sessionSkillCache.get(sessionKey)!;
      }

      const result = await instance.skillDetector.detect(systemPrompt, sessionKey);
      if (result.skillName && sessionKey) {
        sessionSkillCache.set(sessionKey, {
          skillName: result.skillName,
          skillPath: result.skillPath!,
        });
      }

      return { skillName: result.skillName, skillPath: result.skillPath };
    }

    // ------------------------------------------------------------------
    // Register typed hooks: passive trace collection
    // Uses api.on() which registers into the typed hook runner
    // (registry.typedHooks), not the legacy internal hook system.
    // ------------------------------------------------------------------

    // llm_input — observe every LLM request for trace data + detect skill.
    api.on("llm_input", async (event, ctx) => {
      log.info(`${PREFIX} hook:llm_input fired runId=${event.runId} model=${event.model} provider=${event.provider}`);

      // Detect which skill is active from the system prompt.
      const { skillName, skillPath } = await detectSkill(
        ctx.sessionKey,
        event.systemPrompt,
      );

      if (skillName) {
        log.debug?.(`${PREFIX} detected active skill: ${skillName}`);
      }

      try {
        await instance.collector.onLlmInput({
          runId: event.runId ?? "unknown",
          sessionId: event.sessionId,
          model: event.model,
          provider: event.provider,
          systemPrompt: event.systemPrompt,
          messageCount: Array.isArray(event.historyMessages)
            ? event.historyMessages.length
            : undefined,
          estimatedTokens: undefined,
          activeSkillName: skillName,
          activeSkillPath: skillPath,
        });
      } catch (err: unknown) {
        log.error(`${PREFIX} hook:llm_input failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // llm_output — observe every LLM response.
    api.on("llm_output", async (event, ctx) => {
      log.info(`${PREFIX} hook:llm_output fired runId=${event.runId} model=${event.model} outputTokens=${event.usage?.output}`);

      const { skillName, skillPath } = await detectSkill(ctx.sessionKey);

      try {
        await instance.collector.onLlmOutput({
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
          activeSkillName: skillName,
          activeSkillPath: skillPath,
        });
      } catch (err: unknown) {
        log.error(`${PREFIX} hook:llm_output failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // after_tool_call — observe tool executions.
    api.on("after_tool_call", async (event, ctx) => {
      const toolName = event.toolName ?? "unknown";
      const success = !event.error;
      const durationMs = event.durationMs;
      log.info(`${PREFIX} hook:after_tool_call fired tool=${toolName} success=${success} duration=${durationMs ?? "?"}ms`);

      const { skillName, skillPath } = await detectSkill(ctx.sessionKey);
      const runId = event.runId ?? "unknown";

      try {
        await instance.collector.onToolCall({
          runId,
          toolName,
          argsSummary: event.params
            ? JSON.stringify(event.params).slice(0, 200)
            : undefined,
          activeSkillName: skillName,
          activeSkillPath: skillPath,
        });
      } catch (err: unknown) {
        log.error(`${PREFIX} hook:after_tool_call (call) failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      try {
        await instance.collector.onToolResult({
          runId,
          toolName,
          success,
          resultSummary:
            typeof event.result === "string"
              ? event.result.slice(0, 300)
              : undefined,
          durationMs,
          activeSkillName: skillName,
          activeSkillPath: skillPath,
        });
      } catch (err: unknown) {
        log.error(`${PREFIX} hook:after_tool_call (result) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // before_prompt_build — inject compiled overlay + notify pending candidates.
    api.on("before_prompt_build", async (_event, ctx) => {
      log.info(`${PREFIX} hook:before_prompt_build fired`);

      const appendParts: string[] = [];

      // Part 1: Overlay injection (only when a skill is active).
      const { skillName, skillPath } = await detectSkill(ctx.sessionKey);

      if (skillName && skillPath) {
        const skillDir = path.dirname(skillPath);
        try {
          let skillContent: string | undefined;
          try {
            skillContent = await fsp.readFile(skillPath, "utf8");
          } catch {
            log.debug?.(`${PREFIX} SKILL.md not readable at ${skillPath}, skipping overlay`);
          }

          if (skillContent) {
            const readResult = await instance.overlayManager.read(skillDir, skillContent);

            if (readResult.status === "found") {
              const formatted = instance.overlayManager.formatForPrompt(readResult.overlay);
              if (formatted) {
                log.info(`${PREFIX} injecting overlay for skill "${skillName}" (${formatted.length} chars)`);
                appendParts.push(
                  `<!-- skill-self-optimizer: compiled overlay for "${skillName}" -->`,
                  formatted,
                  "<!-- /skill-self-optimizer -->",
                );
              }
            } else if (readResult.status === "stale") {
              log.info(`${PREFIX} overlay for "${skillName}" is stale: ${readResult.reason}`);
              const formatted = instance.overlayManager.formatForPrompt(readResult.overlay);
              if (formatted) {
                appendParts.push(
                  `<!-- skill-self-optimizer: compiled overlay for "${skillName}" (stale) -->`,
                  formatted,
                  "<!-- /skill-self-optimizer -->",
                );
              }
            } else {
              log.debug?.(`${PREFIX} no overlay for skill "${skillName}" (status=${readResult.status})`);
            }
          }
        } catch (err: unknown) {
          log.error(`${PREFIX} overlay injection failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // Part 2: Pending candidate notification (suggest mode).
      // When crystallization has discovered new skill candidates, inject a
      // brief note into the prompt so the agent can inform the user.
      if (instance.config.crystallize.confirmationMode === "suggest") {
        try {
          const pending = await instance.candidateStore.list("pending");
          if (pending.length > 0) {
            const candidateLines = pending.slice(0, 3).map(
              (c) => `  - "${c.proposedName}" (confidence: ${c.confidence.toFixed(2)}) — ${c.proposedDescription}`,
            );
            const remaining = pending.length > 3 ? `\n  ... and ${pending.length - 3} more` : "";
            appendParts.push(
              "<!-- skill-self-optimizer: pending skill candidates -->",
              "[Skill Self-Optimizer] I've identified recurring interaction patterns that could become new skills:",
              ...candidateLines,
              remaining,
              `To accept a candidate, the user can run: /optimizer or \`openclaw optimizer candidates\``,
              "Please briefly mention these discoveries to the user when relevant.",
              "<!-- /skill-self-optimizer:candidates -->",
            );
            log.info(`${PREFIX} injected ${pending.length} pending candidate notifications`);
          }
        } catch (err: unknown) {
          log.error(`${PREFIX} candidate notification failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (appendParts.length > 0) {
        return {
          appendSystemContext: "\n" + appendParts.join("\n"),
        } satisfies BeforePromptBuildResult;
      }
    });

    // agent_end — trigger automatic optimization after agent completes.
    api.on("agent_end", (event, ctx) => {
      log.info(`${PREFIX} hook:agent_end fired success=${event.success} durationMs=${event.durationMs ?? "?"}`);

      // Clear cached skill detection for this session since the agent run ended.
      if (ctx.sessionKey) {
        sessionSkillCache.delete(ctx.sessionKey);
      }

      // Schedule automatic optimization (debounced).
      if (instance.config.compile.autoCompile || instance.config.crystallize.enabled) {
        autoRunner.onAgentEnd();
      }
    });

    // session_end — trigger automatic optimization after session closes.
    api.on("session_end", (event, ctx) => {
      log.info(`${PREFIX} hook:session_end fired sessionId=${event.sessionId} messageCount=${event.messageCount} reason=${event.reason ?? "?"}`);

      // Clean up skill cache for this session.
      if (ctx.sessionKey) {
        sessionSkillCache.delete(ctx.sessionKey);
      }

      // Session end is a stronger trigger for optimization.
      if (instance.config.compile.autoCompile || instance.config.crystallize.enabled) {
        autoRunner.onSessionEnd();
      }
    });

    log.info(`${PREFIX} registered 6 hooks (llm_input, llm_output, after_tool_call, before_prompt_build, agent_end, session_end)`);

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

      // openclaw optimizer run — force an immediate optimization run.
      cmd.command("run").description("Force an immediate optimization run (compile + crystallize)").action(async () => {
        log.info(`${PREFIX} cli:optimizer run`);
        console.log("Running optimization...");
        const result = await autoRunner.runNow();
        console.log(JSON.stringify(result, null, 2));
      });
    }, {
      commands: ["optimizer"],
      descriptors: [{
        name: "optimizer",
        description: "Skill Self-Optimizer commands (status, candidates, accept, reject, history, run)",
        hasSubcommands: true,
      }],
    });

    log.info(`${PREFIX} registered CLI subcommands (optimizer status|candidates|accept|reject|history|run)`);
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
