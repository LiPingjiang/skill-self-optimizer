# Skill Self-Optimizer

A self-improving AI agent plugin for [OpenClaw](https://github.com/openclaw/openclaw). It observes how you interact with your agent, learns from successful patterns, and automatically produces better skill prompts and entirely new skills — no manual prompt engineering required.

Inspired by Stanford [DSPy](https://github.com/stanfordnlp/dspy)'s declarative self-improving paradigm. Applies few-shot bootstrap, metric-driven evaluation, and grounded instruction proposal to OpenClaw's TypeScript plugin architecture.

## Why Use This

OpenClaw skills are static Markdown files. They work well out of the box, but they don't learn. Over time your workflows evolve, you repeat complex multi-step patterns, and your skills fall behind.

This plugin closes that gap. Once installed, it runs silently in the background:

- **Your existing skills get better over time.** The plugin compiles optimized overlays (improved instructions + few-shot demonstrations) from real interaction traces. The original skill files are never touched.
- **New skills emerge automatically.** When you repeat a successful pattern that no existing skill covers — for example "search Jira → read tickets → summarize in Markdown" — the plugin detects it, crystallizes a candidate skill, and surfaces it for your review.
- **Zero manual intervention.** The full optimization pipeline triggers automatically after each agent session. You just use OpenClaw as usual.

## Installation

```bash
openclaw plugins install skill-self-optimizer
```

From source:

```bash
git clone https://github.com/LiPingjiang/skill-self-optimizer.git
cd skill-self-optimizer
npm install && npm run build
openclaw plugins install --path .
```

After installation, the plugin activates immediately. No additional configuration is needed for default behavior.

## Architecture

```
┌───────────────────────────────────────────────────────────┐
│                       OpenClaw Core                         │
│  Plugin Hooks: llm_input · llm_output · after_tool_call    │
│                before_prompt_build · agent_end · session_end│
└────────────┬──────────────────────────────────┬────────────┘
             │ interaction traces                │ overlay injection
             ▼                                   ▲
┌───────────────────────────────────────────────────────────┐
│                skill-self-optimizer plugin                  │
│                                                            │
│   ┌────────────┐    ┌────────────┐    ┌────────────────┐  │
│   │   Trace    │    │  Compiler  │    │  Crystallizer  │  │
│   │   Store    │───▶│  (Overlay) │    │  (New Skills)  │  │
│   │  (JSONL)   │    └────────────┘    └────────────────┘  │
│   └────────────┘           ▲                  ▲           │
│         │                  │                  │           │
│         │           ┌─────────────┐           │           │
│         └──────────▶│  AutoRunner │───────────┘           │
│                     │(Orchestrate)│                        │
│                     └──────┬──────┘                        │
│                            │                               │
│                     ┌──────▼──────┐                        │
│                     │ LLM Invoker │                        │
│                     └─────────────┘                        │
└───────────────────────────────────────────────────────────┘
             │                               │
             ▼                               ▼
    .compiled/overlay.json           .data/candidates/*.json
    (next to each skill)             (proposed new skills)
```

The plugin hooks into six lifecycle events. Traces flow in from the left; optimized prompts flow back out on the right. The AutoRunner orchestrates everything — you don't need to trigger it.

## How It Works

### Path 1 — Compiled Overlay (existing skill optimization)

Every time you use a skill, the plugin records the interaction: LLM input, output, tool calls, and outcome signals. Once enough high-quality traces accumulate (default: 5 per skill), the compiler:

1. Selects traces above a quality threshold (success rate, diversity, user signals)
2. Bootstraps few-shot demonstrations from the best examples
3. Generates improved instructions grounded in real usage
4. Writes `.compiled/overlay.json` alongside the skill's SKILL.md

At prompt assembly time, OpenClaw merges the overlay into the skill prompt transparently. The original SKILL.md is never modified — if you uninstall the plugin or delete an overlay, the skill reverts to its original behavior.

### Path 2 — Skill Crystallization (new skill discovery)

The plugin also watches interactions that don't match any existing skill. It clusters them by intent and tool-call sequence, assigning each cluster a stable fingerprint. When a cluster reaches enough occurrences with a high success rate, the crystallizer:

1. Extracts the common procedure from exemplar traces
2. Deduplicates against existing skills and prior candidates
3. Generates a full SKILL.md candidate (with frontmatter, steps, trigger phrases)
4. Stores it as a pending candidate for your review

You then accept or reject via CLI. Accepted candidates become real skills; rejected fingerprints are excluded from future proposals.

### Automatic Pipeline

The AutoRunner listens for `agent_end` and `session_end` events. After a debounce window (avoiding redundant runs during rapid interactions), it executes the full pipeline: compile all eligible skills → detect patterns → crystallize candidates. This runs in the background with no user action needed.

## CLI Reference

The plugin is designed to work automatically. These commands exist for inspection and manual control when needed:

```bash
openclaw optimizer status       # Trace stats, compilable skills, pending candidates
openclaw optimizer candidates   # List crystallization candidates awaiting review
openclaw optimizer accept <id>  # Accept a candidate → write SKILL.md to disk
openclaw optimizer reject <id>  # Reject a candidate → exclude its pattern
openclaw optimizer history      # Compilation and crystallization event log
openclaw optimizer run          # Force an immediate pipeline run
```

Inside a chat session, `/optimizer` shows a quick status summary.

## Configuration

All settings are optional. Defaults work well for most users.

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

Confirmation modes for crystallization: `suggest` (notify on new candidates), `auto` (high-confidence candidates auto-accepted), `manual` (silent — user checks via CLI).

## Concepts Reference

For readers who want to understand the internals:

**Trace** — A timestamped record of one interaction event (LLM call, tool invocation, or metric). Stored as JSONL in `.data/traces/`, grouped by session. Each trace carries a `runId` (one agent invocation) and optional `sessionId` (a conversation). Traces are the raw data that powers both compilation and crystallization.

**Pattern & Fingerprint** — A pattern is a recurring behavior sequence detected across traces (e.g. "read file → edit → test → commit"). Each pattern gets a stable fingerprint hash (like `fd55985ff115`) that persists across runs. The fingerprint is used to track pattern frequency, link candidates to their source pattern, and prevent re-proposing rejected patterns.

**Compiled Overlay** — A `.compiled/overlay.json` file placed alongside a skill. Contains optimized system instructions and few-shot demonstrations bootstrapped from real traces. Applied at prompt assembly time by OpenClaw's context engine. Never modifies the source SKILL.md.

**Crystallization Candidate** — A proposed new skill stored in `.data/candidates/<id>.json`. Contains the full SKILL.md content with frontmatter (name, description, trigger phrases) plus metadata (confidence score, source trace IDs, pattern fingerprint, estimated usage frequency). Lifecycle: `pending` → `accepted` or `rejected`.

**Frontmatter** — The YAML metadata block at the top of a SKILL.md, delimited by `---`. Contains `name`, `description`, and trigger phrases that OpenClaw uses for skill routing. The crystallizer generates candidates with complete frontmatter ready for production use.

**AutoRunner** — The orchestration layer that listens for `agent_end`/`session_end` hook events, debounces them, and runs the compile → crystallize pipeline. Ensures optimization happens continuously without manual triggers.

**Quality Metrics** — A composite score combining success signals, tool-call completion rates, output diversity, and implicit user feedback. Used to filter which traces qualify for compilation and which patterns qualify for crystallization.

## Data Storage

```
.data/
├── traces/          # JSONL trace files, one per session, auto-rotated
├── candidates/      # Individual JSON per crystallization candidate
└── patterns/        # Detected pattern state and fingerprint index

<skill-dir>/
└── .compiled/
    └── overlay.json # Compiled overlay (lives next to the skill it optimizes)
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

---

**Keywords:** openclaw plugin, skill optimization, prompt compilation, few-shot learning, self-improving agent, DSPy, automatic prompt engineering, skill crystallization, interaction traces, pattern detection, LLM optimization, agent skills, auto-optimization, compiled overlay, trace collection, prompt tuning
