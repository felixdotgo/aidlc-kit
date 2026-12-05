# Configuration

Each installed project owns `.agents/config.json`: topology profiles, specification roots, verification commands, local rules, and the optional `mcp` and `loop.*` settings. CLI flags and environment variables: [Command reference](./command-reference.md); loop setup: [Loop setup runbook](./loop-runbook.md).

## Minimal configuration

```json
{
  "schemaVersion": 2,
  "extends": ["topology/single"],
  "specs": { "roots": ["docs/specs"] },
  "commands": {
    "test": { "command": "npm", "args": ["test"] },
    "lint": { "command": "npm", "args": ["run", "lint"] }
  },
  "rules": { "include": [".agents/project/rules/*.md"] },
  "risk": { "default": "normal" },
  "context": { "maxChars": 16000 },
  "agentState": {}
}
```

- Commands are executable and argument arrays, never shell strings.
- Every gate still requires an explicit human approval; configuration cannot auto-pass a gate. The opt-in small track (below) lets one human confirmation at Confirm requirements also record Approve plan; Review implementation is never combined.

## Optional `$schema` key

- `init` writes a top-level `$schema` of `./aidlc/schemas/config.schema.json` (installed under `.agents/aidlc/schemas/`); existing installs can add it by hand.
- Editors use it for autocompletion and validation; it has no runtime effect.
- Must be a string of at most 512 characters; the relative path keeps validation offline.

## Configuration layers

Later applicable layers take precedence:

```text
kernel → built-in topology → local profile parents/child → project config/rules → approved task decisions
```

- Built-in topology profiles: `topology/generic`, `topology/single`, `topology/workspace`, `topology/git-submodules`.
- Arrays are stable-deduplicated; command keys are last-wins, so a project can replace a profile command.
- Validate the resolved chain with `npx --package @felixdotgo/aidlc-kit@0.8.0 aidlc-kit profile validate .` (source checkout: [development guide](./development.md)).

## Rules, project data, and managed assets

| Location | Ownership | Use it for |
| --- | --- | --- |
| `.agents/aidlc/` | Package managed | Kernel contracts, phases, schemas, and dependency-free runtime scripts. |
| `.agents/data/` | Project owned | Lifecycle state, task artifacts, indexes, memory, and evidence. |
| `.agents/project/` | Project owned | Profiles, rules, and project-specific evaluation material. |

Keep business/domain rules in `.agents/project/rules/`. Never edit managed kernel files; a later install or upgrade may report conflicts for modified managed content.

## Agent permissions

Each adapter grants only what the lifecycle needs; general commands stay unapproved.

| Adapter | Installed files | What is allowed | Notes |
| --- | --- | --- | --- |
| Codex | A managed block in `AGENTS.md`, `.codex/config.toml` (`approval_policy = "on-request"`, `sandbox_mode = "workspace-write"`), and `.codex/rules/aidlc.rules` | The execpolicy allowlists only the seven lifecycle entry points under `node .agents/aidlc/scripts/` (`state`, `task-next`, `context`, `gate-check`, `gate-view`, `render`, `assignment`). | Loaded only after the user trusts the project; network access stays disabled unless the project enables it. |
| Claude Code | A managed block in `CLAUDE.md`, `.claude/settings.local.json`, and phase skills | Only `node .agents/aidlc/scripts/*`. | Other Bash commands stay unapproved. |
| OpenCode | An owner-scoped managed block in `AGENTS.md` only | Nothing: no OpenCode configuration, MCP, or permission file is written. | Reads `.opencode/` only to detect the adapter; OpenCode settings are never overridden. |

- Codex allowlist rule: run each lifecycle command as its own exec invocation. Commands joined with `&`, `&&`, `;`, or `|` create shell segments that a single prefix rule does not cover.
- Codex and OpenCode blocks are independently owned and merge in the same `AGENTS.md` when both are installed.
- `init --force --yes` is only for an intentional initial install that replaces an unmanaged conflicting file, never an upgrade ([Command reference](./command-reference.md#init)).

## Optional small-change track

```json
"smallChange": { "enabled": true, "maxFiles": 3 }
```

- Opt-in; an absent key, `enabled: false`, or a missing or unreadable config means disabled. `maxFiles` is an integer from 1 to 20 (default 3).
- `task create <id> --title <title> --small` creates a small-track task only when `smallChange.enabled` is true, the authority is local (not fleet), the risk is `low` or `normal`, the base commit (`HEAD`, or `--base-commit`) resolves, and the working tree equals it outside `.agents/data/` (no uncommitted changes and no untracked, non-ignored files), so every change seen at Review implementation belongs to the task. Otherwise it fails and names each unmet condition; a project that is not a git repository, or has no commits yet, cannot use the small track. Loop intake never creates small-track tasks.
- Clarify writes the intent, the design, and the build items. The Confirm requirements check then also runs every Approve plan check (artifacts, design headings, unresolved decisions, partition, cross-task overlap). One explicit human confirmation records two approvals in one step: Confirm requirements, then Approve plan with the source suffix ` (small change: combined confirmation)`. The task moves straight to build.
- If the conditions stop holding before the confirmation (track disabled, risk raised, fleet authority), the check fails with `SMALL_CHANGE_INELIGIBLE`; run `task track <id> --standard` (allowed only in clarify) to continue on the standard track. A loop-owned task falls back to separate approvals (`SMALL_CHANGE_FALLBACK` warning).
- At Review implementation, the files changed since the task's `baseCommit` (tracked and untracked, excluding lifecycle data under `.agents/data/`) must number at most `maxFiles` and must not touch `.agents/`, `assets/aidlc/schemas/`, or a path with a `migrations`, `migration`, or `migrate` directory (matched in any letter case). Otherwise, or when the diff cannot be computed (no `baseCommit`, not a git repository, git failure), the check fails with `SMALL_CHANGE_EXCEEDED`: record a handoff and run `task reopen <id> --to plan`, which returns the task to the standard track and the Approve plan gate.
- Gitignored protected files are invisible to `git diff`, so everything ignored under `.agents/` and `assets/aidlc/schemas/` is checked with an mtime heuristic, except `.agents/data/` and `.agents/loop.env`, which are local data and never checked (git is told to skip them). Tracked files are caught by the diff. A file counts as changed when its own modification time (symlinks not followed) is later than the task's `createdAt`. Touching a file without editing it also counts; restoring an old mtime would hide an edit.
- Limits: when the project root is a subdirectory of the git repository, changes outside the root are not seen; changes inside a dirty submodule are not counted.

## Context and risk

- `context.maxChars` bounds a phase packet. The runtime preserves lifecycle instructions, approved decisions, and mandatory invariants, and fails clearly rather than silently truncating them.
- Set `risk.default` deliberately: planning, migrations, cross-service contracts, and security-sensitive changes deserve a stronger reviewer or an explicit human decision even at `normal`.

## Optional AI-DLC Coordination

`mcp` is absent (or `{ "enabled": false }`) by default. Enabled, it requires an HTTP(S) `endpoint` and non-empty `workspace`, and may name a token environment variable, a polling interval from 1,000 to 3,600,000 ms, and the enabled Jira/Trello/GitHub Issues preflight providers. Experimental ([Status and stability](./loop-runbook.md#status-and-stability)); contract in [AI-DLC Coordination service](./coordination-service.md).

## Optional loop configuration

> [!WARNING]
> Experimental, pre-1.0. See [Status and stability](./loop-runbook.md#status-and-stability).

The `loop` object selects the loop mode, agents, and limits, set through `init`, the human-run upgrade preview, or a deliberate edit. It installs and starts nothing, authorizes no upgrade, grants no gate approval, and holds no provider credentials.

```json
{
  "loop": {
    "mode": "local",
    "lead": { "provider": "codex" },
    "workers": { "worker-a": { "provider": "codex" }, "worker-b": { "provider": "opencode" } },
    "pollMs": 5000,
    "limits": { "maxTurns": 12, "turnTimeoutMs": 600000, "maxStallTurns": 2, "maxTotalTokens": 5000000 }
  }
}
```

### Mode and agents

- `loop.mode` is `off`, `local`, or `fleet`; an absent `loop` means `off`. Selecting a mode starts nothing: run `./.agents/aidlc/scripts/loop.sh up` (or `aidlc-kit loop start`).
- Both enabled modes run one lock-enforced multi-task daemon per project. It polls its authority — canonical local state, or the coordination service in `fleet` mode — and auto-picks every actionable **loop-owned** task without prompting for a requirement.
- A task is loop-owned when created through loop intake (dashboard **New task**, `aidlc-kit loop intake`, `loop-entry.mjs intake`) or, locally, when it has a loop run record; fleet ownership is `.agents/data/tasks/<id>/runtime/intake.json` with `authority: "fleet"`. Interactive-lead tasks are never picked up.
- `loop.lead` and `loop.workers` (named workers) are set together; each is an object `{ "provider": "codex" | "claude" | "opencode", "model"?: "<model>" }`, independently of `mcp.providers`. The legacy forms — a bare provider string (`"lead": "codex"`) and the `loop.agents` wrapper — are rejected; `init` and the human-run upgrade migrate them.

### Models

Give the lead or any named worker its own model with an optional `model` next to its `provider`:

```json
"loop": {
  "mode": "local",
  "lead": { "provider": "opencode", "model": "opencode-go/gpt-6-luna" },
  "workers": {
    "worker-1": { "provider": "opencode", "model": "opencode-go/hy4-flash" },
    "coder": { "provider": "codex", "model": "gpt-5.2-codex" },
    "reviewer": { "provider": "claude" }
  }
}
```

- A `model` on the lead or a worker always beats the shared fallback; without one it keeps the provider's own default (for `opencode`: `AIDLC_OPENCODE_MODEL`, then `"model"` in `opencode.json`).
- `opencode` models use `provider/model[#variant]`; `codex` and `claude` use the model name their CLI accepts (passed as `--model`). Model names are not secrets, so they belong in this committed file; credentials stay in `.agents/loop.env`.
- The lead accepts only `provider` and `model`; a worker also accepts `tags` ([Worker tags](#worker-tags)). Any other key, or a malformed model, fails `loop start`/`loop env` and names the entry (for example `loop.workers.coder.model`).
- Fleet mode does not read the per-entry `model` yet: fleet agents keep the shared `AIDLC_OPENCODE_MODEL`.
- Editing models requires a daemon restart (`loop.sh down`, then `up`).

### Worker tags

A build item can require worker capabilities with `task item <task-id> <item-id> ... --requires <tag,...>`; only a worker carrying every required tag takes it. Declare capabilities with an optional `tags` list on a worker:

```json
"workers": {
  "gpu-box": { "provider": "claude", "tags": ["gpu", "cuda"] },
  "coder": { "provider": "codex" }
}
```

- Each tag matches `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`; at most 16 distinct tags per worker (the same limit applies to an item's `--requires`). The lead takes no tags.
- Every worker also carries two implicit tags: its own worker ID and its provider name. `--requires claude` therefore means "any Claude worker", and `--requires coder` pins the item to that worker.
- Items are assigned in order. In a local batch, among the eligible workers not yet used, the one that later tagged items need least is chosen (each later item counts in inverse proportion to how many workers can take it, so a rare-tag worker stays free for its items), then the least-loaded one (ties: roster order); it never assigns fewer items than plain least-loaded-first would. Fleet mode schedules one item at a time, so there the choice is by tags, then load, then roster order. An item without `--requires` can go to any worker, and without any `--requires` the least-loaded worker wins exactly as before.
- An item whose eligible workers are all busy waits for a later batch (`build_deferred` with reason `capacity`). An item no configured worker can take is deferred with reason `no eligible worker`; when nothing else can run, the run pauses with an error naming the item and its required tags. Fix the roster or the item's `--requires`.
- Fleet mode passes the tags to the coordinator as `AIDLC_FLEET_WORKER_TAGS` (JSON `{ "<worker-id>": ["<tag>", …] }`), derived from `loop.workers` like `AIDLC_FLEET_WORKER_PROVIDERS`; an explicitly set value must match the configuration, and every key must be a configured worker ID. Absent means no configured tags. The provider tag is known only when `AIDLC_FLEET_WORKER_PROVIDERS` is set.
- Editing tags requires a daemon restart.

### Polling and limits

| Field | Range | Default | Meaning |
| --- | --- | --- | --- |
| `loop.pollMs` | integer `1000`–`300000` | `5000` | Daemon poll interval. |
| `loop.limits.maxTurns` | `1`–`1000` | `12` | Turn budget of **one supervised lead run**; a resumed run starts a fresh budget. |
| `loop.limits.turnTimeoutMs` | `1`–`3600000` | `600000` | Caps a single agent turn. |
| `loop.limits.maxStallTurns` | `1`–`20` | `2` | Pauses after that many consecutive turns without observable progress. |
| `loop.limits.maxTotalTokens` | `1`–`1000000000000` | none (unlimited) | Optional token budget, `local` mode only: pauses the run with `token budget reached` once the run record's cumulative `inputTokens + cachedInputTokens + outputTokens` reaches it. |

The `local` loop records token usage in the run record (`.agents/data/tasks/<id>/runtime/run.json`) as `usage: { inputTokens, cachedInputTokens, outputTokens, costUsd, turns }`:

- `inputTokens` is uncached input, `cachedInputTokens` is prompt-cache input (cache reads and cache writes), and `outputTokens` is output including reasoning tokens. `maxTotalTokens` bounds their sum, so cached tokens count in full, not at their discounted price.
- Per provider: claude reports `input_tokens` without the cache, so `cache_read_input_tokens + cache_creation_input_tokens` become `cachedInputTokens`. opencode's `tokens.cache.read + tokens.cache.write` become `cachedInputTokens` and `tokens.reasoning` is added to `outputTokens`. codex's `input_tokens` already includes `cached_input_tokens` and `cache_write_input_tokens` and its `output_tokens` already includes reasoning (per the codex-rs source, not checked against a captured live stream), so those subsets are moved out of `inputTokens` into `cachedInputTokens` rather than added again.
- Usage covers every lead turn and every completed worker turn, whether or not the job integrated: a rejected, blocked, or failed job, and a batch in which nothing integrates, still count. A turn whose agent process fails before reporting usage (crash, timeout, cancellation) records nothing, so the total is a lower bound. The budget is checked between turns, so one lead turn or one worker batch can overshoot it.
- `costUsd` is what the provider reports (`null` when none does, as codex never does). The total is cumulative for the record: a resumed run keeps counting, so `maxTotalTokens` also counts earlier runs of the task. A record written before usage accounting reads as zero, and one written before `cachedInputTokens` existed reads it as zero.
- `loop.mjs run|resume|status` show it, and `loop.mjs run|resume` accept `--max-total-tokens N`. Fleet mode ignores `maxTotalTokens` and does not record usage yet.

In `fleet` mode these become `AIDLC_FLEET_MAX_TURNS`, `AIDLC_FLEET_TURN_TIMEOUT_MS`, `AIDLC_FLEET_MAX_STALL_TURNS`, and `AIDLC_FLEET_POLL_MS`; an exported value overrides the config.

### Worker image

`loop.workerImage` maps a provider to a worker Docker image tag (for example `{ "opencode": "aidlc-worker-opencode:1a2b3c4d5e6f" }`), recorded by `aidlc-kit loop worker-image`. The image of a provider is chosen in this order: an explicit argument, `AIDLC_WORKER_DOCKER_IMAGE` (shell, then env file), `loop.workerImage.<provider>`, then the default tag `aidlc-worker-<provider>:<12 hex>`, a digest of the packaged Dockerfile and the build arguments that is auto-built when missing (a changed Dockerfile or build pin selects a new tag). `AIDLC_WORKER_NODE_IMAGE` and `AIDLC_WORKER_CLI_VERSION` pin the base image and the agent CLI version ([Command reference](./command-reference.md#loop-environment-local-mode)). `aidlc-kit loop env` shows which source won for each provider.

### Provider credentials and OpenCode

Provider credentials go in the git-ignored `.agents/loop.env` (or the shell), never in this file; env-file and auto-detection rules are in [Command reference](./command-reference.md#loop).

- Any `opencode` provider needs a model as `provider/model[#variant]` (for example `opencode-go/gpt-6-luna`): its `model` on `loop.lead` / `loop.workers.<id>` ([Models](#models)), else `AIDLC_OPENCODE_MODEL` in `.agents/loop.env` or the shell, else `"model"` in `opencode.json` (detected locally). Without a valid value the provider turn fails closed and `loop start`/`loop up` stop before the daemon starts.
- **Lead and Docker workers.** The lead runs on the host. Local worker batches and fleet worker containers accept OpenCode, authenticating from the key matching the model prefix (`openai/` → `OPENAI_API_KEY`, `anthropic/` → `ANTHROPIC_API_KEY`, otherwise `OPENCODE_API_KEY`) and redirecting OpenCode's XDG data/config roots into the worker's ephemeral HOME.

### Parallel work partition

With `loop.mode` `local` or `fleet`, the Approve plan gate check requires owned paths on every open build item (`PARTITION_SCOPE`) and no overlapping paths between items that can run concurrently (`PARTITION_OVERLAP`). With the loop `off` both are warnings and the gate passes; see [Troubleshooting](./troubleshooting.md#parallel-work-partition-partition_overlap--partition_scope).

## Related

- [Loop setup runbook](./loop-runbook.md) — loop setup.
- [Command reference](./command-reference.md#loop) — loop actions and environment.
- [AI-DLC Coordination service](./coordination-service.md) — fleet operations.
- [Operating the workflow](./operating-workflow.md) — lifecycle and gates.
