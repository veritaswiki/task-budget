# task-budget

Deterministic wall-clock time budgets, span-aware anti-spin circuit breakers, and compact live progress tracking for AI coding agent harnesses.

[中文文档](./README.zh-CN.md) · [Security & Trust Boundaries](./SECURITY.md) · [Harness Capability Matrix](./docs/harness-matrix.md)

## Honest Scope

`task-budget` is a **deterministic anti-spin and wall-clock guardrail** for locally interceptable agent tool calls. It is **not** a security sandbox against malicious models or untrusted code, and it cannot intercept server-side or hosted tools that bypass local plugin hooks. See [SECURITY.md](./SECURITY.md) and [docs/harness-matrix.md](./docs/harness-matrix.md) for exact coverage and blind spots.

## Architecture

Single npm package (`task-budget`) with strict unidirectional module boundaries enforced in CI:

- `src/core/` — Zero-I/O pure state machine (`reduceEvent`, `evaluateWallClockCheckpoints`), bilingual directive parser, shell/tool classifier, interval-aware `coveredSpans` tracker, and convergence-aware error fingerprinting. Produces strictly structured `EngineEffect` objects with zero free-text leakage.
- `src/format/` — Pure display layer (zero I/O): English (`en`, default) and Chinese (`zh`) templates, `auto` prompt-language matching, `<= 7 words` live thread card formatting, public model badge normalization with user-supplied `modelAliases`, and log secret redaction.
- `src/storage/` — Local-only state store, symlink-safe `0700`/`0600` private storage boundaries, salted HMAC-SHA256 JSONL ledger (`ledger.jsonl`) and audit trail (`audit.jsonl`), and trusted user config loader (`~/.config/task-budget/config.json`).
- `src/adapters/amp/` — Amp (`@ampcode/plugin`) adapter: live thread card status (`set_thread_status`), dual-lock circuit breaking (`timeLocked` + recoverable `readonlyLock`), deduplicated parent thread alerts, interactive `statusItem` & `ui.notify`, and human-only command palette escape hatches.

## Profiles & Language Defaults

Public repository defaults are designed for safe out-of-the-box adoption:

| Setting | Public Default | Options |
|---|---|---|
| `profile` | `"strict-if-explicit"` | `"observe"` (never blocks), `"strict-if-explicit"` (enforces only when `[budget: ...]` / `budget:` is declared), `"strict"` (always enforces read-only/same-file breakers) |
| `locale` | `"en"` | `"en"`, `"zh"`, `"auto"` (automatically matches English or Chinese prompts) |
| `storageFailurePolicy` | `"warn-allow"` (`"deny-readonly"` in `strict`) | `"warn-allow"`, `"deny-readonly"` |

Directive parsing is **natively bilingual** regardless of `locale`. Both English and Chinese duration units (`ms`, `s`, `m`, `h`, `秒`, `分`, `分钟`, `小时`) and natural ranges work out of the box.

## Budget Directives

```text
# Structured bracket directive (recommended)
[budget: min=6m, max=15m, max_readonly=40, max_same_file_reads=6, parent=T-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx]

# With optional model / effort hints
[budget: min=6m, max=15m, model=openai/gpt-5, effort=high]

# Unbracketed key-value syntax
budget: min=6m max=15m max_readonly=40

# Bilingual natural ranges
budget: 6-15m
预期耗时：6-15分钟
```

Read-only review/audit prompts (e.g. `"strictly read-only"`, `"read-only audit"`, `"严格只读"`, `"只读审查"`) automatically relax default read-only limits from `40 / 6` to `80 / 12` unless overridden explicitly.

## Personal High-Defense Configuration (`~/.config/task-budget/config.json`)

To enable always-on anti-spin protection (`profile: "strict"`) with automatic English/Chinese prompt matching (`locale: "auto"`) and custom model badges, create a `0600` user config file (see [examples/personal-strict.config.json](./examples/personal-strict.config.json)):

```bash
mkdir -p ~/.config/task-budget && chmod 700 ~/.config/task-budget
cp examples/personal-strict.config.json ~/.config/task-budget/config.json
chmod 600 ~/.config/task-budget/config.json
```

Example `~/.config/task-budget/config.json`:

```json
{
  "profile": "strict",
  "locale": "auto",
  "storageFailurePolicy": "deny-readonly",
  "defaultMaxReadonly": 40,
  "defaultMaxSameFileReads": 6,
  "readonlyTaskMaxReadonly": 80,
  "readonlyTaskMaxSameFileReads": 12,
  "modelAliases": {
    "openai/gpt-5": "GPT5"
  }
}
```

### Trusted Host Environment Overrides (Ephemeral Sandboxes / Amp Orb / CI)

In ephemeral environments where `~/.config/task-budget/config.json` is not present on disk (such as cloud sandboxes, Amp Orbs, or CI runners), you can configure `task-budget` through trusted host process environment variables:

| Environment Variable | Accepted Values | Notes |
|---|---|---|
| `TASK_BUDGET_PROFILE` | `observe`, `strict-if-explicit`, `strict` | Case-insensitive; invalid values are silently ignored |
| `TASK_BUDGET_LOCALE` | `en`, `zh`, `auto` | Case-insensitive; invalid values are silently ignored |
| `TASK_BUDGET_STORAGE_FAILURE_POLICY` | `warn-allow`, `deny-readonly` | Case-insensitive; invalid values are silently ignored |
| `TASK_BUDGET_MODEL_ALIASES` | JSON object (e.g. `{"openai/gpt-5":"GPT5"}`) or comma-separated `key=value` pairs | Keys and values are trimmed; values are capped at 16 chars; invalid entries are silently ignored |
| `TASK_BUDGET_DEFAULT_MAX_READONLY` | Positive integer (default `40`) | Overrides `defaultMaxReadonly`; empty, zero, negative, or non-integer values are silently ignored |
| `TASK_BUDGET_DEFAULT_MAX_SAME_FILE_READS` | Positive integer (default `6`) | Overrides `defaultMaxSameFileReads`; empty, zero, negative, or non-integer values are silently ignored |
| `TASK_BUDGET_READONLY_TASK_MAX_READONLY` | Positive integer (default `80`) | Overrides `readonlyTaskMaxReadonly`; empty, zero, negative, or non-integer values are silently ignored |
| `TASK_BUDGET_READONLY_TASK_MAX_SAME_FILE_READS` | Positive integer (default `12`) | Overrides `readonlyTaskMaxSameFileReads`; empty, zero, negative, or non-integer values are silently ignored |
| `TASK_BUDGET_MAX_READONLY_RECOVERIES` | Positive integer (default `3`) | Overrides `maxReadonlyRecoveries`; empty, zero, negative, or non-integer values are silently ignored |

Precedence order (lowest to highest): `~/.config/task-budget/config.json` < `amp.configuration` < trusted host environment variables (`modelAliases` merges shallowly in the same order). Only the trusted host `process.env` is read; prompts, shell commands, tool arguments, and repository `.env` files are never parsed for configuration overrides.

## Trusted Escape Hatches (No Untrusted Text Bypass)

Prompt text and shell command text can **never** disable `task-budget`. Only trusted host/human controls are accepted:

1. Host process environment variable: `TASK_BUDGET_DISABLE=1` (or `true`)
2. Trusted user config (`~/.config/task-budget/config.json` with `0600` permissions, or Amp `amp.configuration`)
3. Human-only Amp command palette actions:
   - `task-budget:disable-thread` — Disable guardrails for the active thread
   - `task-budget:reset-readonly-lock` — Lift an active read-only circuit lock (including permanent locks)
   - `task-budget.status` — Inspect current thread budget, dual-lock counters, live card status, and ledger path

Every trusted disable or manual reset shows `disabled:<source>` on the status bar and appends a salted audit record to `~/.local/state/task-budget/audit.jsonl` (`0600`).

## Building & Syncing the Amp Single-File Plugin

```bash
# Typecheck, dependency/sanitization gates, tests, and single-file Amp bundle
bun run check

# Preview sync diff against a target Amp plugin directory (dry-run by default)
./scripts/sync-amp-plugin.sh --target /path/to/amp-plugins/task-budget

# Apply atomically with automatic .backup/*.prev snapshot and import smoke check
./scripts/sync-amp-plugin.sh --target /path/to/amp-plugins/task-budget --apply

# Roll back atomically and verify SHA-256 checksums
./scripts/sync-amp-plugin.sh --target /path/to/amp-plugins/task-budget --rollback
```

## Development

```bash
bun install
bun test
bun run typecheck
bun run check:gates
bun run build
bun run build:amp
```

Built ESM library outputs live under `dist/` (`./core`, `./format`, `./storage`, `./amp` in `package.json` `exports`) and can be imported directly in Node.js 20+:

```bash
node -e "import('./dist/core/index.js').then((m) => console.log(typeof m.reduceEvent, typeof m.getEffectiveDiagnosis))"
```

## License

[MIT](./LICENSE)
