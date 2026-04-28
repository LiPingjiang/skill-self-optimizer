# Lessons Learned: OpenClaw Plugin Development

This document captures the debugging lessons from building the `skill-self-optimizer` plugin
against OpenClaw v2026.4.x. These are hard-won insights that are not yet well documented
in the official plugin SDK docs.

## 1. Two Hook Systems — Use `api.on()`, Not `api.registerHook()`

OpenClaw has two entirely separate hook dispatch paths:

- **`api.registerHook(name, handler)`** — the legacy internal hook system. It stores handlers
  in an internal map but **does not dispatch** the typed hook events (`llm_input`, `llm_output`,
  `after_tool_call`, `before_prompt_build`). Calls succeed silently but hooks never fire.

- **`api.on(hookName, handler)`** — the typed hook system. This registers into
  `registry.typedHooks` and is dispatched by the global `hookRunner`. This is the correct
  API for all plugin hooks.

**Symptom**: Plugin loads, no errors, but hooks never fire. Plugin logs show registration
succeeded. This is because `registerHook` silently accepts any hook name without validation.

**Fix**: Always use `api.on()` for plugin hooks.

## 2. `allowConversationAccess` Gate (v2026.4.24+)

Starting from v2026.4.24, non-bundled plugins must explicitly opt in to receive conversation
hooks. Without this config, `llm_input`, `llm_output`, and `agent_end` hooks are silently
skipped by the hook runner.

The config must be set in `~/.openclaw/openclaw.json`:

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

Note: `after_tool_call` and `before_prompt_build` are **not** gated by this flag.

**Symptom**: `after_tool_call` fires but `llm_input`/`llm_output` do not.

## 3. `registerCli` Requires a Descriptor Object

The `api.registerCli()` method accepts a second argument with command metadata:

```typescript
api.registerCli(registrar, {
  commands: ["optimizer"],
  descriptors: [{
    name: "optimizer",
    description: "...",
    hasSubcommands: true,
  }],
});
```

Without the second argument, the CLI registration is silently discarded by the plugin
loader. No error, no warning — the command simply does not appear.

**Symptom**: `openclaw optimizer status` returns "unknown command 'optimizer'".

## 4. Version Mismatch Between Dev CLI and Installed CLI

When developing against a monorepo checkout (e.g., `openclaw/openclaw`), the dev CLI
(`pnpm openclaw`) runs the version built from that checkout. If the checkout is older
than the globally installed version, config keys added in newer versions (like
`allowConversationAccess`) will be rejected by the dev CLI's config validator.

In our case:
- Repo checkout: v2026.4.10 (did not know about `allowConversationAccess`)
- Global install: v2026.4.24 (added the gate)
- Mac app gateway: v2026.4.15+

**Fix**: Use the globally installed `openclaw` binary for testing plugins, not `pnpm openclaw`
from an older repo checkout.

## 5. Plugin Types — Define Locally, Don't Import Core

The plugin SDK docs say to import from `openclaw/plugin-sdk/*`, but in practice this
creates version coupling and import resolution issues. For a lean plugin, define the
PluginApi type locally with only the methods you actually use:

```typescript
type PluginApi = {
  id: string;
  name: string;
  logger: Logger;
  on: <K extends keyof HookHandlerMap>(hookName: K, handler: HookHandlerMap[K]) => void;
  registerCommand: (def: { ... }) => void;
  registerCli: (registrar: Function, opts?: { ... }) => void;
};
```

This avoids the `Cannot find package 'openclaw'` error that occurs when the plugin is
loaded via `--link` from a directory that doesn't have `openclaw` as a resolvable dependency.

## 6. Crystallize Pipeline: "Skillless" Session Detection

The crystallizer only processes sessions where `skillName` is empty/missing. This is by
design — it finds patterns in sessions that weren't guided by any existing skill, then
proposes those patterns as new skill candidates.

For the compile pipeline, the opposite is true: it only processes sessions **with** a
`skillName` tag. If all your traces lack skill names (which is the case during initial
development), compile will report 0 compilable skills. This is expected behavior, not a bug.

## 7. Debugging Plugin Hook Registration

When hooks aren't firing, check in this order:

1. Are you using `api.on()` (not `api.registerHook()`)?
2. Is the plugin actually loaded? Check `openclaw plugins list`.
3. Is `allowConversationAccess` set for conversation hooks?
4. Is the OpenClaw version recent enough to support your hooks?
5. Check plugin logs: the plugin writes to OpenClaw's plugin logger, visible via
   `openclaw plugins logs skill-self-optimizer` or in gateway debug output.

## 8. Data Directory Convention

Plugins should store runtime data in `<rootDir>/.data/` where `rootDir` is provided by
`api.rootDir`. Always add `.data/` to `.gitignore`. The trace store uses JSONL format
for efficient append-only writes and line-by-line reads.
