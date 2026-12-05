# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Every released version has its own section, newest first. Entries are thematic summaries, not per-commit lists; short hashes mark only notable changes. Sections before 0.7.0 were reconstructed from the git history and the annotated release tags.

> [!WARNING]
> Pre-1.0 (`0.x`): minor releases may contain breaking changes; see the Upgrade notes of each release. Annotated git tags remain the authoritative release history.

## [Unreleased]

## [0.8.0] - 2026-12-05

### Added
- **Time-stamped task folders.** A task created locally lives in `.agents/data/tasks/<YYYYMMDD-HHmm>-<task-id>/` (local time), so the folders sort by creation time. Artifact paths in task state and in every phase packet carry the new name.
- **Dashboard write token.** When the dashboard binds to a non-loopback address, write actions need a token; the launcher prints and opens the URL with `?token=…`. Responses carry a content security policy, and artifact reads never follow symlinks.
- **Coordination service.**
  - Optional per-credential workspace allowlist (`MCP_WORKSPACE_ALLOWLIST`), named reviewers (`MCP_FLEET_REVIEWER_TOKENS`) and several tokens per role for rotation.
  - Audit trail: the principal and request id on state events, and a `fleet_events` log.
  - Per-credential rate limit and a cap on concurrent `workspace_wait` calls (`MCP_RATE_LIMIT_PER_MINUTE`, `MCP_MAX_CONCURRENT_WAITS`), optional `MCP_ALLOWED_HOSTS`.
  - Idempotency keys are bound to the caller and the request; rows older than `MCP_IDEMPOTENCY_TTL_DAYS` are removed.
  - One shared PostgreSQL pool (`MCP_POSTGRES_POOL_MAX`, `MCP_POSTGRES_ACQUIRE_TIMEOUT_MS`, `MCP_POSTGRES_STATEMENT_TIMEOUT_MS`).
  - A generated tool contract (`services/aidlc-coordination/contract/tools.json`), the `service_info` tool and an authenticated `GET /metrics`.
- **Lifecycle CLI.** JSON errors of coded lifecycle failures carry a `code`; `--source-stdin` and `--reason-stdin` read long text from standard input; `state.mjs gate present <task-id>` runs the gate check, sets the wait and prints the gate view in one step.
- **Continuous integration, ready but not scheduled.** A GitHub Actions workflow that runs lint, the test suite and the service tests against PostgreSQL 16 is in the repository; it starts only by hand until its triggers are enabled.
- **Type checking of the lifecycle core.** `npm run lint` also checks `lib/core` and `lib/constants` through `tsconfig.core.json`.

### Changed
- **Follow-up commands are shell-safe.** Values in the commands the CLI prints are quoted only where a shell would act on them.
- **Fleet client.** A token is not sent over plain `http` to a host other than loopback unless `AIDLC_FLEET_ALLOW_INSECURE_HTTP=1`; responses are capped at 32 MiB; a mutation is replayed once after a transport failure; a rate-limited or busy service is retried with a wait.
- **Loop.**
  - Git commands run on an agent's behalf no longer run the project's hooks, except pushes, and do not see provider keys or workflow tokens.
  - Agent processes run in their own process group and are stopped as a group; the first Ctrl-C lets the current turn finish.
  - Local and fleet workers share one container runner; fleet containers run with `--rm` and carry the project label.
  - Worker images pin the base image by digest and each agent CLI by version.
  - A lease renewal tolerates up to three transport failures while the lease still covers two more intervals.
- **Coordination service.** Unexpected failures return `INTERNAL` with a request id instead of their raw message; a busy database returns the retryable `UNAVAILABLE`; lease renewals no longer fail on an unrelated revision change; reads never create workspace rows.
- **`assignment.mjs`.** A directory without an installed workflow (`.agents/aidlc`) is refused with a message naming the fix, instead of creating stray folders.
- **State lock.** A stale lock is taken over by rename, and a lock held by a dead process on the same machine expires at once.
- **Evaluator suite 2.7.0.** Artifacts of tasks the agent creates are checked through task state.
- **Low-tier evaluator runner.** `opencode-hy4-flash` (`opencode-go/hy4-flash`) replaces `opencode-beam`, whose model is no longer served; the loop documentation examples use the new model.

### Fixed
- Markdown links in the dashboard can no longer carry script URLs.
- An empty `--host` no longer binds the dashboard to every interface.
- Concurrent identical board requests replay instead of conflicting.
- A lost PostgreSQL connection fails one request instead of ending the service.
- Three tests read the developer's installed `.agents/` and failed in a clean checkout; the container end-to-end tests now skip when their worker image has not been built.

### Upgrade notes
- **Breaking: task folders.** New local tasks use the time-stamped folder. Existing folders are not renamed; tasks created through the coordination service and by loop intake keep the plain name. Scripts and dashboards older than this version do not understand stamped folders, and no migration is provided. An artifact written to the plain `tasks/<task-id>/` path of a stamped task blocks the gate with `ARTIFACT_MISPLACED` and an instruction naming both paths; a task id that is ambiguous with an existing stamped folder name is rejected at create.
- **Breaking: coordination service database.** Migrations 2 to 4 are applied at start unless `MCP_STATE_MIGRATE_ON_START=0`. On SQLite stop every older service process first and keep a backup to roll back; on PostgreSQL run `npm run migrate` in a quiet window. See "Upgrading" in `docs/coordination-service.md`.
- **Coordination service defaults.** 600 requests per minute and 16 concurrent waits per credential; a pool of 10 PostgreSQL connections with a 10 s acquire timeout and a 30 s statement timeout; a board idempotency key reused with a different request is refused; idempotency rows are removed after 7 days, and a request replayed later than that is treated as new (the revision check still prevents a second application); the access log is structured JSON.
- **Plain http to a remote service.** Set `AIDLC_FLEET_ALLOW_INSECURE_HTTP=1` in the environment of the loop or CLI if the service is reached over `http` on a trusted network. In fleet mode `.agents/loop.env` is not loaded, so export it in the shell.
- **Git hooks.** Hooks that ran on worker commits no longer run; the build phase's own verification still does.
- **Release check.** Evaluation evidence recorded for suite 2.6.0 no longer certifies a release; record a run of suite 2.7.0 first.

## [0.7.0] - 2026-11-27

### Added
- **Small-change track (opt-in).** With `smallChange.enabled`, `task create --small` lets one human confirmation at Confirm requirements also record Approve plan. Eligibility is machine-checked, and Review implementation still needs its own approval (`b19be02`).
- **Worker tags.** A build item can declare `--requires <tag,...>`; only a worker carrying every tag takes it, and tagged workers are kept free for the items that need them (`6017100`).
- **Token accounting.** The loop records token usage per turn, cached tokens included, and stops at an optional `limits.maxTotalTokens` budget (`47b070c`).
- **Cross-task path warning.** Approve plan warns when another task owns the same paths (`b8ff702`).
- **Stop hook for Claude Code.** The adapter installs a Stop hook that runs the continuation guard and blocks only for the task the conversation is driving (`3148630`).
- **`workspace_wait` for fleet clients.** Clients wake when the workspace changes instead of polling (`56a5fe7`).
- **Dashboard.** A per-task timeline, and review feedback anchored to diff lines (`9a024bf`, `0e4d4ff`).

### Changed
- Task runtime data (assignments, event logs, run records, intake) is read only from `.agents/data/tasks/<id>/runtime/`; the fallback to the older locations is gone (`7c37c4a`).
- The local gate receipt, which was written but never verified, is no longer produced (`6f10528`).
- The Claude adapter merges its entries into `.claude/settings.local.json` and manages only the lifecycle permission and the Stop hook; every other key is kept.

### Fixed
- Concurrent loop processes no longer lose worker index updates (`f0ee90f`).

### Upgrade notes
- No breaking changes and no required action. Requirements are unchanged from 0.6.0.
- The small-change track, worker tags, and the token budget are off until configured.
- Loop data that a version before the `runtime/` layout left under `.agents/data/loop/` or at the task directory root is moved automatically; `aidlc-kit loop migrate-data` does it on demand.

## [0.6.0] - 2026-11-16

### Added
- **Per-agent models.** The lead and each worker are `{ provider, model? }` entries under `loop.lead` and `loop.workers` (`820a3a5`, `890ccdc`).
- **Disposable workers.** Worker artifacts are cleaned up, worker logs are private and redacted, lead commands are bounded, and worker images can be pinned and are content-addressed (`f04d1fb`, `9d7e03b`).
- **Coordination service operations.** Validated configuration, versioned migrations, graceful shutdown, a readiness endpoint, and a pinned image (`0319e18`).
- **Checkpoint check.** The state store detects a committed checkpoint that differs from the local database (`5e9aa71`).
- **Dashboard operations.** Dashboard logs, environment defaults, configurable origins, and bounded shutdown (`2578c4e`).

### Changed
- Internal restructuring with no intended behaviour change: shared domain constants across scripts, CLI, service and browser; one argument parser, path-safety check and MCP transport; the lifecycle core, loop, dashboard and service split into smaller modules.
- Regenerated state projections are written without `fsync` (`5dad358`).

### Fixed
- The coordination service behaves the same on Postgres as on SQLite: state shape, board conflict payload, negative revisions, database-clock leases, and gate inbox revision type.
- Fleet retries and the MCP timeout take effect, lead commands are serialized, and fleet logs redact credentials (`735e488`).
- The start-up sweep keeps unmerged, dirty, and human-named work (`819efb0`).
- CLI: a root path after a command name, the loop resume tombstone, and the Node version text (`b71856b`).

### Upgrade notes
- `loop.agents` and `loop.models` are replaced by `loop.lead` and `loop.workers`. `init` and `upgrade` migrate an existing configuration; a configuration left in the old form fails validation with a migration hint.

## [0.5.0] - 2026-11-10

### Added
- **Terminal confirmations.** Every confirmation is a Yes/No selection with a labelled default; plan previews are grouped with per-action counts, and `--verbose` shows the detail (`ad96252`).
- **Per-worker integration.** Each worker's result is integrated on its own and blockers are visible; closed tasks appear in a done/closed column (`545d667`).

### Changed
- Task titles are normalized to at most 100 characters in one shared place, and the dashboard derives agent identity from the model (`545d667`).

## [0.4.0] - 2026-11-09

### Added
- **Unified SQLite state store.** One store backs both the embedded workflow and the coordination server. JSON checkpoint projections are regenerated on save so state can still be recovered through git, and archive records stay digest-verified (`e2fa3bb`).
- **Concurrent tasks.** `task create` no longer refuses while another task is actionable; `--switch-from` is optional provenance.

### Changed
- The coordination service reuses the synced lifecycle core instead of its own copy of the logic.

### Upgrade notes
- **Node.js 24 or later is required** (stable `node:sqlite`).
- Existing JSON state is imported into the database once, on first use.

## [0.3.0] - 2026-11-08

### Added
- **Task detail as the work hub.** Containers, logs, durable changes, and settings on one page, with no session token (`e99685a`).
- **Dashboard.** Regions update in place instead of reloading, gate reviews sit in a header bell, a code changes page and a readable live log were added, and gate feedback can be sent without approving (`3a0b1a3`, `72033b9`, `b9f95a1`, `7824223`).
- **One-command local loop** with a zero-configuration environment (`783a4c9`).
- **Leases diagnostic.** Loop leases and locks share one holder primitive (`c97c6e4`).

### Changed
- Per-task loop data moved under `.agents/data/tasks/<id>/runtime/`; `.agents/data/loop/` keeps only daemon state and leases (`60e203f`).

### Fixed
- Claims of failed local workers are released when the batch stops (`239519b`).
- `loop.sh` and `loop.cmd` run the CLI that installed the workflow (`8afe2de`).
- The coordination service's Postgres board watch filter, cursor, and claim-expiry notices match SQLite (`155bc5a`).

### Upgrade notes
- Loop files from 0.2.0 are moved to the `runtime/` directory at daemon start, or on demand with `aidlc-kit loop migrate-data`; nothing is overwritten or deleted.

## [0.2.0] - 2026-11-06

### Added
- **End-to-end local loop.** A 24/7 multi-task daemon with an OpenCode lead and Docker-isolated workers; per-provider worker images are built automatically (`a1c6e54`, `a41fe77`, `325a0a6`).
- **Web dashboard (Loop UI).** Kanban board, task drawer, live log streaming, gate approval, and system dark mode (`4ff5b98`, `025a08f`, `0986b8a`).
- **Fleet mode** shares the local daemon and dashboard, and work partitions are checked for parallel safety (`9216800`).
- **Reviewer feedback at the approve gate**, in local and fleet mode (`2fe2a94`).
- **CLI.** `--version`, strict argument parsing, `--json` for `status` and `doctor`, and `$schema` in the generated project configuration (`965aa9f`, `c9c4f7f`).
- Loop tasks get a memorable ID and title derived from the requirement, and worker commits follow Conventional Commits (`63567f2`, `c24d46f`).
- Runbooks, a troubleshooting guide, and a design-decisions page.

### Changed
- The coordination service was hardened (`8389c64`).

### Fixed
- Sequential build items that share a path can be dispatched (`22fb265`).
- Archived done tasks stay on the dashboard after a reload (`575e5ec`).

### Upgrade notes
- The loop is experimental: local mode is usable, fleet mode and the coordination service are still in development.

## [0.1.1] - 2026-10-30

### Changed
- The CLI command and the ownership marker are renamed to `aidlc-kit` (`1641ad3`).
- Internal restructuring: state, CLI, installer, and upgrade code split into focused modules.

### Upgrade notes
- Invoke the CLI as `aidlc-kit`.

## [0.1.0] - 2026-10-29

### Added
- **OpenCode adapter** (`7593b36`).
- **Loop orchestration.** A supervised loop in local and fleet mode with an isolated lead (`4bac0d9`, `98f326d`).
- **Descriptive review step names:** Confirm requirements, Approve plan, Review implementation (`262863f`).

## [0.0.1] - 2026-10-29

### Added
- Initial release: a CLI that installs the AI-DLC workflow into a project, with interactive multi-select prompts (`ff0fb42`).
- Adapters configure scoped agent permissions for the lifecycle scripts (`2a580b4`).
- Lifecycle state with a concurrency lock, enforced gate transitions, and provenance for archive and pause (`9fae433`, `27cacd7`).
- An opt-in coordination service over MCP that enforces lifecycle state transactions (`e585365`, `e70bf71`, `fa333e4`).
- Parallel subagent work within a task (`fa0e09e`).

## Related

- [Testing and release](./docs/testing-and-release.md) — verification and the version bump checklist.
- [Design decisions](./docs/design-decisions.md) — D13 records the changelog convention.

[Unreleased]: https://github.com/felixdotgo/aidlc-kit/compare/v0.8.0...HEAD
[0.8.0]: https://github.com/felixdotgo/aidlc-kit/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/felixdotgo/aidlc-kit/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/felixdotgo/aidlc-kit/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/felixdotgo/aidlc-kit/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/felixdotgo/aidlc-kit/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/felixdotgo/aidlc-kit/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/felixdotgo/aidlc-kit/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/felixdotgo/aidlc-kit/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/felixdotgo/aidlc-kit/compare/v0.0.1...v0.1.0
[0.0.1]: https://github.com/felixdotgo/aidlc-kit/releases/tag/v0.0.1
