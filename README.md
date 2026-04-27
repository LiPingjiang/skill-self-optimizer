# Skill Self-Optimizer

An **[OpenClaw](https://github.com/openclaw/openclaw) plugin** that automatically optimizes existing skills and crystallizes new skills from interaction patterns, inspired by Stanford's [DSPy](https://github.com/stanfordnlp/dspy) declarative self-improving paradigm.

## What It Does

OpenClaw skills are static Markdown files (SKILL.md) that guide the agent's behavior. This plugin makes them **self-improving**:

- **Compiled Overlay** — Optimizes existing skills by generating better instructions and few-shot demonstrations from real interaction traces, without modifying the original SKILL.md files.
- **Skill Crystallization** — Detects recurring successful interaction patterns that no existing skill covers, and automatically proposes new skills from those patterns.
- **Trace Collection** — Passively collects interaction data (LLM inputs/outputs, tool calls, outcomes) through OpenClaw's plugin hook system for analysis and optimization.
- **DSPy-Inspired Compilation** — Adapts DSPy's core ideas (bootstrap few-shot, grounded instruction proposal, metric-driven evaluation) to OpenClaw's TypeScript plugin architecture, with improvements in incremental learning, cost awareness, and human-in-the-loop confirmation.

## Architecture

```
┌─────────────────────────────────────────────────────┐
│                   OpenClaw Core                      │
│  Plugin Hooks: llm_input, llm_output, after_tool_call│
│  ContextEngine: before_prompt_build                  │
└──────────┬──────────────────────────────┬────────────┘
           │ traces                       │ injection
           ▼                              ▲
┌──────────────────────────────────────────────────────┐
│              skill-self-optimizer plugin              │
│                                                      │
│  ┌─────────────┐  ┌──────────────┐  ┌─────────────┐ │
│  │    Trace     │  │  Compiled    │  │    Skill     │ │
│  │   Store      │──│  Overlay     │  │ Crystallizer │ │
│  │  (JSONL)     │  │  Engine      │  │              │ │
│  └─────────────┘  └──────────────┘  └─────────────┘ │
│         │          ┌──────────────┐        │         │
│         └─────────▶│  Compilation │◀───────┘         │
│                    │   Engine     │                   │
│                    │ (Optimizer)  │                   │
│                    └──────────────┘                   │
└──────────────────────────────────────────────────────┘
           │                              │
           ▼                              ▼
  .compiled/overlay.json          new SKILL.md files
  (alongside existing skills)     (in user skill directory)
```

## Installation

```bash
openclaw plugins install skill-self-optimizer
```

Or install from source:

```bash
git clone https://github.com/LiPingjiang/skill-self-optimizer.git
cd skill-self-optimizer
npm install
npm run build
openclaw plugins install --path .
```

## Usage

```bash
# View trace collection status and optimization statistics
openclaw optimizer status

# Manually trigger compilation for all skills with sufficient traces
openclaw optimizer compile

# Compile a specific skill
openclaw optimizer compile --skill my-skill-name

# View crystallization candidates (auto-detected new skill proposals)
openclaw optimizer candidates

# Accept a crystallization candidate and generate SKILL.md
openclaw optimizer accept <candidate-id>

# Reject a candidate (won't be proposed again)
openclaw optimizer reject <candidate-id>

# View optimization and crystallization history
openclaw optimizer history

# Configure thresholds and behavior
openclaw optimizer config
```

## How It Works

### Compiled Overlay (Existing Skill Optimization)

When you use a skill, the plugin collects traces of the full interaction: what the LLM received, what it produced, which tools were called, and whether the outcome was successful. Once enough traces accumulate for a skill, the compilation engine:

1. Filters traces by a quality metric (success rate, user satisfaction signals)
2. Bootstraps few-shot demonstrations from the best traces
3. Generates optimized instructions grounded in real usage patterns
4. Writes a `.compiled/overlay.json` alongside the skill's SKILL.md

The overlay is applied transparently at prompt assembly time. The original SKILL.md is never modified. Uninstalling the plugin leaves overlays in place (they're user assets), but stops generating new ones.

### Skill Crystallization (New Skill Discovery)

The plugin monitors interactions that don't match any existing skill. When it detects a recurring pattern (same intent cluster, similar tool sequences, consistent success), it:

1. Extracts the common intent and procedure from exemplar traces
2. Checks for overlap with existing skills to avoid duplicates
3. Generates a candidate SKILL.md with proper frontmatter
4. Proposes it to the user for review (default: `suggest` mode)

Confirmation modes: `suggest` (notify user), `auto` (high-confidence auto-create), `manual` (silent, user checks via CLI).

## Design Philosophy

This plugin takes DSPy's core insight — that prompts should be compiled from data, not hand-tuned — and adapts it for OpenClaw's skill ecosystem with several improvements over vanilla DSPy:

- **Incremental optimization** instead of full recompilation
- **Cost-aware** compilation with token budgets
- **Human-in-the-loop** confirmation for new skills
- **Persistent trace identity** instead of fragile `id(predictor)` keying
- **Overlay architecture** that never modifies source skills
- **Deduplication** against the existing skill registry

## Configuration

Configuration lives in OpenClaw's plugin config:

```json
{
  "plugins": {
    "skill-self-optimizer": {
      "trace": {
        "enabled": true,
        "maxStorageMb": 100,
        "retentionDays": 30
      },
      "compile": {
        "autoCompile": true,
        "minTracesPerSkill": 5,
        "qualityThreshold": 0.7
      },
      "crystallize": {
        "enabled": true,
        "confirmationMode": "suggest",
        "minOccurrences": 3,
        "minSuccessRate": 0.7,
        "windowDays": 7
      }
    }
  }
}
```

## Development

```bash
git clone https://github.com/LiPingjiang/skill-self-optimizer.git
cd skill-self-optimizer
npm install
npm run build
npm test
```

## License

Apache License 2.0 — see [LICENSE](./LICENSE) for details.
