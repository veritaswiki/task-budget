# Security Policy & Trust Boundaries

## Honest Guardrail Contract (Not a Sandbox)

`task-budget` is a **deterministic anti-spin and wall-clock guardrail** for locally interceptable agent tool calls.

- It is **not** a security sandbox against adversarial models, prompt injection, or untrusted code execution.
- It **cannot** observe or block server-side or hosted tools that do not invoke local harness hooks (for example, Amp's `Task`, `code_exec`, `skill`, and remote MCP servers configured in Amp settings).
- **Same-UID Directory-Swap TOCTOU Out of Scope**: Standard Node.js/Bun `node:fs` does not expose POSIX `openat`/`mkdirat` directory-descriptor syscalls. While `task-budget` enforces `0700`/`0600` permissions, ancestor symlink checks, UID checks, `O_NOFOLLOW`, and post-open `fstat` re-checks, high-frequency directory-swap TOCTOU races against the user's own `0700` state directory by another local process running under the **same UID** are outside this non-sandbox threat model (any same-UID process already holds full user privileges to modify user configuration and plugin code directly).
- Always treat `task-budget` as a productivity and loop-convergence guardrail layered beneath real OS/container isolation and permission controls.

## Trusted Disable Boundary

Untrusted inputs—including user prompts, assistant messages, shell command text, file contents, tool arguments, and repository `.env` files—can **never** disable `task-budget`.

Only three trusted channels can disable or reset guardrails:

1. **Host Process Environment**: `TASK_BUDGET_DISABLE=1` or `true` set in the harness/hook process environment before launch.
2. **Private User Configuration**: `~/.config/task-budget/config.json` (must be a regular non-symlink file owned by the current user with `0600` permissions) or trusted host settings (`amp.configuration`). Project-level repository files are never loaded for guardrail disablement.
3. **Human-Only Escape Commands**: Interactive Amp command palette commands (`task-budget:disable-thread`, `task-budget:reset-readonly-lock`) that LLMs cannot invoke.

Every trusted disable or manual lock reset surfaces `disabled:<source>` on the status bar and appends a salted audit entry to `~/.local/state/task-budget/audit.jsonl` (`0600`).

### Trusted Host Environment Configuration Overrides

For ephemeral sandboxes, Amp Orbs, and CI runners without persistent `~/.config/task-budget/config.json`, `task-budget` also accepts optional configuration variables strictly from the trusted host `process.env`: `TASK_BUDGET_PROFILE`, `TASK_BUDGET_LOCALE`, `TASK_BUDGET_STORAGE_FAILURE_POLICY`, `TASK_BUDGET_MODEL_ALIASES`, `TASK_BUDGET_DEFAULT_MAX_READONLY`, `TASK_BUDGET_DEFAULT_MAX_SAME_FILE_READS`, `TASK_BUDGET_READONLY_TASK_MAX_READONLY`, `TASK_BUDGET_READONLY_TASK_MAX_SAME_FILE_READS`, and `TASK_BUDGET_MAX_READONLY_RECOVERIES`.

- **Precedence**: `~/.config/task-budget/config.json` < `amp.configuration` < trusted host environment variables (`modelAliases` merges shallowly in the same order).
- **Trust Boundary & Fail-Safe Parsing**: Only the host process environment is read—never prompts, tool inputs, shell commands, or repository `.env` files. Unrecognized or malformed values are silently ignored without throwing.

## Local-Only Privacy & Filesystem Hardening

- **Zero Telemetry by Default**: `task-budget` makes zero outbound network calls and includes no remote sync transport.
- **Private State Directory**: State, ledger, audit logs, and per-installation salt live under `$XDG_STATE_HOME/task-budget` (fallback `~/.local/state/task-budget`), never `/tmp` by default. Directories are enforced at `0700` and files at `0600`.
- **Symlink & Ownership Protection**: File reads and writes reject symlinks via `lstat` and `O_NOFOLLOW`, verify file/directory ownership matches the current user UID on POSIX systems, and enforce strict file size bounds.
- **Salted Irreversible Hashing**: `LedgerEntryV2` hashes workspace and session identifiers with a per-installation 32-byte CSPRNG salt (`~/.local/state/task-budget/.salt`, `0600`) using HMAC-SHA256 truncated to 16 hex characters. Raw prompts, full file paths, shell commands, error stacks, and raw thread IDs are never written to the ledger.
- **Zero Free-Text Leakage in Core Effects**: `src/core` emits strictly structured enum/numeric `EngineEffect` values and whitelist-sanitized file basenames (`<= 48` chars). Diagnostic logs strip ANSI/control characters and redact common secret/token patterns.

## Storage Failure Policy

- `observe` and `strict-if-explicit` default to `warn-allow` on storage/lock errors.
- `strict` defaults to `deny-readonly` (blocking only counted read-only exploration tools while never blocking write or reporting tools so work can finish safely).
