# Skill Self-Optimizer Architecture

## Overview

The Skill Self-Optimizer is an OpenClaw plugin that passively observes agent sessions
and uses DSPy-inspired compilation techniques to automatically discover and optimize
skills. It has two main pipelines:

- **Crystallize**: discovers new skills from "skillless" sessions by clustering tool-call
  patterns and generating candidate skill definitions.
- **Compile**: optimizes existing skills by evaluating trace quality, selecting top
  sessions as few-shot demonstrations, and producing compiled overlays that get injected
  into the system prompt via `before_prompt_build`.

## Module Map

```
src/
├── index.ts                    # Plugin entry point: register(), hooks, CLI, /optimizer command
├── types.ts                    # Shared types: OptimizerConfig, TraceEvent, CrystallizationCandidate, etc.
├── trace/
│   ├── trace-collector.ts      # Stateless event adapter — converts hook events into TraceEvents
│   └── trace-store.ts          # Persistent session-based trace storage (JSONL files in .data/traces/)
├── compile/
│   └── compiler.ts             # Compile pipeline: select traces → evaluate quality → extract demos → LLM optimize
├── crystallize/
│   ├── crystallizer.ts         # Crystallize pipeline: cluster skillless sessions → generate candidates → accept/reject
│   └── candidate-store.ts      # Persistent storage for crystallization candidates
├── overlay/
│   └── overlay-manager.ts      # Manages compiled overlays injected into prompts
└── cli/
    └── commands.ts             # CLI command implementations: status, candidates, accept, reject, history
```

## Data Flow

```
User session
  │
  ├─ llm_input hook  ──► TraceCollector.onLlmInput()  ──► TraceStore (append JSONL)
  ├─ llm_output hook ──► TraceCollector.onLlmOutput() ──► TraceStore
  ├─ after_tool_call ──► TraceCollector.onToolCall()   ──► TraceStore
  │                      TraceCollector.onToolResult()  ──► TraceStore
  │
  └─ before_prompt_build ──► OverlayManager.getOverlay() ──► inject into system prompt

Manual trigger (CLI / /optimizer):
  openclaw optimizer status       → TraceStore + Compiler + Crystallizer stats
  openclaw optimizer candidates   → Crystallizer.listCandidates()
  openclaw optimizer accept <id>  → Crystallizer.accept() → writes SKILL.md
  openclaw optimizer reject <id>  → Crystallizer.reject()
```

## Hook System

The plugin uses OpenClaw's **typed hook system** (`api.on()`) which registers into
`registry.typedHooks` and is dispatched by the global hook runner. This is distinct from
the legacy `api.registerHook()` which feeds into a different internal handler map.

Four hooks are registered:

| Hook                  | Gated by `allowConversationAccess`? | Purpose                           |
|-----------------------|-------------------------------------|-----------------------------------|
| `llm_input`           | Yes                                 | Record model request metadata     |
| `llm_output`          | Yes                                 | Record model response + tokens    |
| `after_tool_call`     | No                                  | Record tool name, params, result  |
| `before_prompt_build` | No                                  | Inject compiled overlays          |

For non-bundled plugins, `llm_input` and `llm_output` require the user to set:

```json
{
  "plugins": {
    "entries": {
      "skill-self-optimizer": {
        "hooks": {
          "allowConversationAccess": true
        }
      }
    }
  }
}
```

## Configuration

Configuration is defined in `openclaw.plugin.json` and merged with `DEFAULT_CONFIG`
from `types.ts`:

| Section      | Key               | Default | Description                                |
|--------------|-------------------|---------|--------------------------------------------|
| `trace`      | `enabled`         | `true`  | Enable passive trace collection            |
| `trace`      | `maxSizeMb`       | `50`    | Max trace storage size in MB               |
| `compile`    | `autoCompile`     | `false` | Auto-compile when threshold is reached     |
| `compile`    | `minTraces`       | `10`    | Minimum traces before compilation eligible |
| `compile`    | `qualityThreshold`| `0.7`   | Minimum average quality score              |
| `crystallize`| `enabled`         | `true`  | Enable crystallization pipeline            |
| `crystallize`| `minSessions`     | `5`     | Minimum sessions to trigger clustering     |
| `crystallize`| `frequencyThreshold` | `3`  | Minimum pattern occurrences                |
| `crystallize`| `successThreshold`| `0.6`   | Minimum success rate for patterns          |
