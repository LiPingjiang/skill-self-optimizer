# Skill Self-Optimizer

An **[OpenClaw](https://github.com/openclaw/openclaw) plugin** that automatically optimizes existing skills and crystallizes new skills from interaction patterns, inspired by Stanford's [DSPy](https://github.com/stanfordnlp/dspy) declarative self-improving paradigm.

## What It Does

OpenClaw skills are static Markdown files (SKILL.md) that guide the agent's behavior. This plugin makes them **self-improving**:

- **Compiled Overlay** — Optimizes existing skills by generating better instructions and few-shot demonstrations from real interaction traces, without modifying the original SKILL.md files.
- **Skill Crystallization** — Detects recurring successful interaction patterns that no existing skill covers, and automatically proposes new skills from those patterns.
- **Trace Collection** — Passively collects interaction data (LLM inputs/outputs, tool calls, outcomes) through OpenClaw's plugin hook system for analysis and optimization.
- **AutoRunner** — Automatically triggers the compile → crystallize pipeline after each agent session ends, with debouncing to avoid redundant runs.

## Core Concepts

### Trace

A **trace** is a timestamped record of a single interaction event collected through OpenClaw's plugin hooks. Traces include LLM inputs/outputs, tool calls and results, and quality metrics. They are stored as JSONL files in `.data/traces/` and serve as the raw material for both compilation and crystallization. Each trace belongs to a **run** (one agent invocation) and optionally a **session** (a conversation spanning multiple runs).

### Pattern & Fingerprint

A **pattern** is a recurring behavior sequence detected across multiple traces — for example, "read file → edit → run test → commit" appearing consistently. The system assigns each pattern a stable **fingerprint** (a short hash like `fd55985ff115`) that uniquely identifies it. When the same fingerprint appears with enough occurrences and a high success rate, the crystallizer proposes a new skill for it.

### Compiled Overlay

An **overlay** is a JSON file (`.compiled/overlay.json`) placed alongside a skill's SKILL.md. It contains optimized instructions and few-shot demonstrations bootstrapped from high-quality traces. At prompt assembly time, OpenClaw's context engine merges the overlay into the skill's prompt — the original SKILL.md is never modified. Uninstalling the plugin leaves overlays in place (they are user assets).

### Crystallization Candidate

A **candidate** is a proposed new skill generated from a detected pattern. It contains the full SKILL.md content (with frontmatter metadata) ready for human review. Candidates go through a lifecycle: `pending` → `accepted` (written to disk as a real skill) or `rejected` (pattern fingerprint added to exclusion list). Candidates are stored as individual JSON files in `.data/candidates/`.

### Frontmatter

**Frontmatter** is the YAML metadata block at the top of a SKILL.md file, delimited by `---`. It contains the skill's `name`, `description`, and trigger phrases. When the crystallizer generates a candidate, the real skill name and description live inside the `proposedContent` frontmatter, while the outer JSON metadata fields (`proposedName`, `proposedDescription`) may contain generic placeholders.

### AutoRunner

The **AutoRunner** is the orchestration layer that makes optimization fully automatic. It listens for `agent_end` and `session_end` hook events, debounces them (to avoid running the pipeline on every micro-interaction), and then executes the full compile → crystallize pipeline. You can also force an immediate run via `openclaw optimizer run`.

## Architecture

```
┌──────────────────────────────────────────────────────────┐
│                      OpenClaw Core                         │
│  Plugin Hooks: llm_input, llm_output, after_tool_call,    │
│                before_prompt_build, agent_end, session_end │
└──────────┬───────────────────────────────────┬────────────┘
           │ traces                            │ overlay injection
           ▼                                   ▲
┌──────────────────────────────────────────────────────────┐
│               skill-self-optimizer plugin                  │
│                                                           │
│  ┌─────────────┐  ┌──────────────┐  ┌──────────────────┐ │
│  │   Trace      │  │  Compiler    │  │   Crystallizer   │ │
│  │   Store      │──│  (Overlay)   │  │  (New Skills)    │ │
│  │  (JSONL)     │  └──────────────┘  └──────────────────┘ │
│  └─────────────┘          ▲                   ▲           │
│         │                 │                   │           │
│         │          ┌──────────────┐           │           │
│         └─────────▶│  AutoRunner  │───────────┘           │
│                    │ (Orchestrate)│                        │
│                    └──────────────┘                        │
│                           ▲                               │
│                    ┌──────────────┐                        │
│                    │ LLM Invoker  │                        │
│                    └──────────────┘                        │
└──────────────────────────────────────────────────────────┘
           │                              │
           ▼                              ▼
  .compiled/overlay.json          .data/candidates/*.json
  (alongside existing skills)     (proposed new skills)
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

### CLI Commands

```bash
# View trace collection status and optimization statistics
openclaw optimizer status

# View crystallization candidates (auto-detected new skill proposals)
openclaw optimizer candidates

# Accept a crystallization candidate and generate SKILL.md
openclaw optimizer accept <candidate-id>

# Reject a candidate (won't be proposed again for this pattern)
openclaw optimizer reject <candidate-id>

# View compilation and crystallization history
openclaw optimizer history

# Force an immediate optimization run (compile + crystallize)
openclaw optimizer run
```

### Chat Command

Inside a conversation with the agent, type `/optimizer` to see a quick status summary without leaving the chat.

## How It Works

### Compiled Overlay (Existing Skill Optimization)

When you use a skill, the plugin collects traces of the full interaction: what the LLM received, what it produced, which tools were called, and whether the outcome was successful. Once enough traces accumulate for a skill, the compilation engine:

1. Filters traces by a quality metric (success rate, user satisfaction signals)
2. Bootstraps few-shot demonstrations from the best traces
3. Generates optimized instructions grounded in real usage patterns
4. Writes a `.compiled/overlay.json` alongside the skill's SKILL.md

The overlay is applied transparently at prompt assembly time. The original SKILL.md is never modified.

### Skill Crystallization (New Skill Discovery)

The plugin monitors interactions that don't match any existing skill. When it detects a recurring pattern (same intent cluster, similar tool sequences, consistent success), it:

1. Extracts the common intent and procedure from exemplar traces
2. Checks for overlap with existing skills to avoid duplicates
3. Generates a candidate SKILL.md with proper frontmatter
4. Proposes it to the user for review (default: `suggest` mode)

Confirmation modes: `suggest` (notify user), `auto` (high-confidence auto-create), `manual` (silent, user checks via CLI).

### Automatic Pipeline (AutoRunner)

By default, the plugin runs the full compile → crystallize pipeline automatically after each agent session ends. The AutoRunner debounces rapid-fire events so only one pipeline run happens per quiet period. This means you never need to manually trigger optimization — it happens in the background as you use OpenClaw normally.

## Data Storage

All plugin data lives under the `.data/` directory (gitignored):

- `.data/traces/` — JSONL trace files, one per session, auto-rotated by size/age
- `.data/candidates/` — Individual JSON files for each crystallization candidate
- `.data/patterns/` — Detected interaction pattern state

Compiled overlays are stored alongside the skills they optimize (not in `.data/`), since they are user-facing assets.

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
        "qualityThreshold": 0.7,
        "maxDemos": 3,
        "maxCompileTokens": 50000
      },
      "crystallize": {
        "enabled": true,
        "confirmationMode": "suggest",
        "minOccurrences": 3,
        "minSuccessRate": 0.7,
        "windowDays": 7,
        "maxCandidates": 10
      }
    }
  }
}
```

## Design Philosophy

This plugin takes DSPy's core insight — that prompts should be compiled from data, not hand-tuned — and adapts it for OpenClaw's skill ecosystem:

- **Incremental optimization** instead of full recompilation
- **Cost-aware** compilation with token budgets
- **Human-in-the-loop** confirmation for new skills (configurable)
- **Persistent trace identity** instead of fragile `id(predictor)` keying
- **Overlay architecture** that never modifies source skills
- **Deduplication** against the existing skill registry via pattern fingerprints
- **Automatic triggering** via AutoRunner — no manual intervention required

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
