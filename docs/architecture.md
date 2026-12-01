# Architecture

One Node.js/TypeScript package: the CLI installs and maintains static AI-DLC workflow assets; installed projects run dependency-free scripts locally.

## Source-to-consumer flow

```text
assets/aidlc/ + skills/
        │ build-assets.mjs
        ▼
dist/assets/.agents/ + dist/src/
        │ package CLI: init / upgrade
        ▼
consumer project: .agents/aidlc/ + .agents/skills/ + project-owned .agents/data/
```

Layouts: **source** (editable `assets/aidlc/`, `skills/`), **bundle** (generated `dist/assets/.agents/`, never hand-edited), **installed** (consumer `.agents/`); bundle and package-smoke tests keep them aligned.

## Module boundaries

| Boundary | Modules | Responsibility |
| --- | --- | --- |
| CLI and installation | `src/cli.ts` + `src/cli/` (`argv`, `options`, `prompt`, `commands`), `src/installer.ts`, `src/workflow.ts`, `src/adapters.ts`, `src/mcp-setup.ts` | Parse commands, select adapters, plan deterministic writes, install managed assets (incl. coordination-service template), status/doctor. |
| Shared planning core | `src/managed-planning.ts` | Manifest reading, inventory keys, managed-file planning ladder (create/skip/update/conflict), init vs upgrade policies. |
| Lifecycle domain | `src/model/` (barrel `src/model.ts`), `src/state/` (barrel `src/state.ts`), `src/context-runtime.ts` | Typed facades over the installed script library: state validation, transitions, gate checks and views, next actions, profile resolution, and phase packets all delegate to `assets/aidlc/scripts/lib/` ([Installed script library](#installed-script-library)). |
| Profiles | `src/profiles.ts` | Resolve and validate config/profiles (incl. schema-only `tracker`), expand effective rules. |
| Migration | `src/upgrade.ts`, `src/project-migration.ts`, `src/legacy.ts`, `src/upgrade-board.ts` | Legacy-data and version-layout migration (incl. legacy `BOARD.md`) with audit backups. |
| Web dashboard | `src/task-ui.ts` (barrel) over `src/ui/`; browser scripts `assets/ui/*.js` | Serve `aidlc-kit ui` dependency-free; mutations only spawn installed scripts, never write state. |
| Shared file semantics | `src/project-path.ts`, `src/managed-content.ts` | Path containment, unsafe-symlink rejection, managed-block marker format. |
| Development evaluator | `dev/evaluator/` | Repository-only; never in the published CLI. |

`src/state/`: `shared` (typed re-exports of the canonical lifecycle core), `guards`, `paths`, `migrate`. Domain values come from `src/model/constants.ts`, which re-exports the shared constants.

### Web dashboard modules

- `src/ui/server`: server construction, the route table (`ROUTES`), dispatch, and bounded shutdown (`closeUiServer`). `src/ui/routing` holds the route matchers and `RouteContext`.
- `src/ui/handlers/`: one module per route family (`pages`, `api`, `actions`); the three POST actions (resume, feedback, approve) share one `withTask` wrapper.
- `src/ui/authority` (port `UiAuthority`), `authority-local`, `authority-fleet`, `authority-factory`: the authority is chosen once at start-up from `loop.mode`; data functions and handlers call it and never compare the mode. The fleet implementation runs `loop-entry.mjs` and passes the reviewer credential only to the child it spawns.
- `src/ui/security`: Host and request-shape checks (Origin, `Sec-Fetch-Site`, custom header); there is no session token. `src/ui/options` resolves port, host, and allowed origins (`resolveUiSettings`) and holds the child-process credential hygiene.
- `src/ui/log`: JSON log lines on stderr; repeated errors are limited to one line per minute per event.
- `src/ui/task-detail` (`loadTaskDetail`: all I/O for the detail page, returning plain data) and `src/ui/views/task-panels` (pure panel functions composed by `src/ui/views/task`). `src/ui/gate-info` holds the one gate table; `src/ui/task-state` the one waiting-at-gate predicate.
- `src/ui/containers`: per-task worker container index and raw log tail (`.agents/data/tasks/<id>/runtime/workers/`), with `docker ps` enrichment.
- `src/ui/changes`: code changes with one source order for every mode (fleet snapshot, assignments, task range from `baseCommit`/`finalCommit`, working tree), using Git without a shell.
- `src/ui/data`: local and fleet reads; `src/ui/daemon`: daemon status, health, spawned script actions.
- `src/ui/live`, `src/ui/sse`: `/api/live` regions and `/api/events`.
- `src/ui/files`, `src/ui/request`, `src/ui/http`, `src/ui/markdown`: byte-range file reads that refuse symlinked path components, request-body helpers, HTTP helpers, Markdown rendering.
- `src/ui/docs`: read-only packaged `docs/*.md` via the fixed `DOC_PAGES` whitelist.
- `src/ui/assets`, `src/ui/client-constants`, `src/ui/ui-constants`: whitelisted static files from `assets/ui/`, the generated `/assets/constants.js`, and the values only the dashboard needs.
- `src/ui/views/`: `layout`, `components`, `board`, `task`, `task-panels`, `changes`, `docs`.

**Browser scripts** (`assets/ui/*.js`) are classic scripts. `constants.js` is generated from the shared constants plus `src/ui/ui-constants.ts` and defines the frozen global `AIDLC`; it always loads first. Shared modules `settings`, `http`, `notify`, `modal`, `morph`, `drawer`, `live`, `clipboard`, `settings-dialog`, and `editor` each publish one `AIDLC_UI.<name>` namespace and may use only the namespaces of the modules they depend on. `common.js` bootstraps the page shell, and the page scripts (`dashboard`, `detail`, `live-log`, `changes`) follow. The `<script>` order of each page is derived from one dependency table (`CLIENT_SCRIPT_DEPENDENCIES` in `src/ui/ui-constants.ts`, applied by `scriptLoadOrder` in `src/ui/assets.ts`).

New page: route in `ROUTES` (`src/ui/server.ts`), a handler in `src/ui/handlers/`, and a view in `src/ui/views/`.

### Dependency direction

- Inward only: CLI, installation, migration depend on planning core, lifecycle, shared helpers.
- Planning core depends only on `model`, `workflow`, `managed-content`, `profiles`; never on CLI, installer, or upgrade.
- Migration never imports installation (`upgrade.ts` uses `managed-planning.ts` directly); the only `installer.ts` → `project-migration.ts` edge is init-time legacy-layout planning.
- Lifecycle never depends on installation; the evaluator may provision one but is not published runtime.
- `tracker` config is schema-only (`TrackerConfig`).
- In the installed script library, `constants/` imports nothing from the library, and `core/*` imports only `constants/`, `fs-safe`, `util`, and `store-sqlite`; everything else reaches the lifecycle core through the `store.mjs` barrel.

## Installed workflow runtime

Kernel: contracts, templates, schemas, profiles, dependency-free scripts in `.agents/aidlc/`, reached via thin adapter instructions. Customisation stays outside:

| Location | Ownership | Purpose |
| --- | --- | --- |
| `.agents/aidlc/` | Package managed | Lifecycle contracts, schemas, scripts. |
| `.agents/data/` | Project owned | Canonical state, task artifacts, derived indexes, memory, evidence. |
| `.agents/project/` | Project owned | Local profiles, rules, evaluation material. |

State machine enforces the lifecycle; gates need human approval; evidence is append-only; no `aidlc-kit` executable or duplicate board file needed.

### Loop runtime

> [!WARNING]
> Experimental, pre-1.0. See [Status and stability](./loop-runbook.md#status-and-stability).

Dispatch derives from task `nextAction` and dependency-ready work; assignment records are operational metadata; phase, evidence, gates stay canonical. Selecting a mode only configures; `loop start` (or `loop up`) runs.

| Variant | Authority | How it runs |
| --- | --- | --- |
| Interactive | Local `.agents/data/state/` — the `aidlc.db` SQLite database, with `aidlc-state.json` as a commit-friendly checkpoint | In the current agent conversation; native workers claim and checkpoint via assignment records in the task's `runtime/` directory. |
| Local | Local `.agents/data/state/` — the same `aidlc.db` SQLite database | Singleton daemon (`loop start` or `loop.sh up`): host-executed lead, Docker-isolated workers; gate approval only via trusted host terminal or dashboard. |
| Fleet | Coordination service | Service owns supervisor leases, gate checkpoints, reviewer approval; Docker workers hold own credentials; Git uses fenced lead/worker claims with commit handoff. SQLite single-host, PostgreSQL multi-host. |

Every variant is a wrapper around the same data: the canonical task state (including `baseCommit`/`finalCommit`, written by `state.mjs` locally and `remote-state.mjs` in fleet mode through the shared core) and the task directory `.agents/data/tasks/<id>/` (named `<YYYYMMDD-HHmm>-<id>` for a task created locally with `state.mjs task create`; the plain `<id>` for older tasks, loop intake and fleet tasks; every lookup goes through `resolveTaskDir` in `task-runtime.mjs`, which prefers the newest `<stamp>-<id>` folder over a plain `<id>` one; a breaking change before 1.0.0, older scripts and dashboards do not understand stamped folders). Review artifacts (`intent.md`, `design.md`, `workplan.md`) sit at its root; everything operational sits under `runtime/`, identical for the no-loop workflow, the local loop, and fleet (one helper, `lib/task-runtime.mjs`, names every path and refuses symlinked components):

| `.agents/data/tasks/<id>/runtime/` | Written by | Purpose |
| --- | --- | --- |
| `assignments.json`, `assignments.lock` | `assignment.mjs` (interactive), local supervisor | worker claims (local only; fleet claims live in the service) |
| `events.jsonl` (+ `.1`) | `loop-stream.mjs` | the task's event history (dashboard live log) |
| `run.json` | `loop-runtime.mjs` | the loop run record (run id, agent, status, session, checkpoint) |
| `intake.json`, `requirement.md` | loop intake | loop ownership and the requirement text |
| `workers/index.json`, `workers/<assignment>.log` | local and fleet workers | container index and raw output |

`.agents/data/loop/` holds only daemon and process state: `daemon.lock`, `daemon.log`, `daemon.stop`, the global `ui-events.jsonl`, `ui.json`/`cli.json`, task leases (`<id>.lease`), the lead checkpoint (`<id>.supervisor.json`). A `<id>.gate-receipt.json` from an earlier version is an obsolete leftover that can be deleted. Both directories are operational: never committed, handed off, or clean-checked, and the installer's `.agents/.gitignore` excludes them. Files written by versions before this layout are not read by any reader; `aidlc-kit loop migrate-data` or the daemon at start moves them ([Command reference](./command-reference.md#loop)).

**Agent support.**

- Lead turns run on the host: Codex, Claude Code, OpenCode.
- Docker workers (local and fleet): all three; OpenCode uses environment credentials, XDG roots redirected into the ephemeral worker HOME (`lib/loop-worker-docker.mjs`). Provider-specific knowledge (model variable and validation, forwarded credential keys, container environment) lives in one descriptor table, `lib/loop-providers.mjs`.

**Leases, locks, and claims.** One holder-file primitive (`lib/loop-holder.mjs`), three meanings:

- **Lock:** short mutex around a file write (assignment records).
- **Lease:** process ownership of the singleton daemon or one task's loop run (replacing separate runner and supervisor leases); its `activity` (`waiting` or `turn`) gates approval.
- **Claim:** a worker's ownership of an item and its paths.

One file format and liveness rule; 15 s renewal, 60 s TTL; a `<file>.guard` serializes reclaim, renewal, release. `aidlc-kit loop leases` lists them; details: [Troubleshooting](./troubleshooting.md#loop-leases-locks-and-claims).

### Installed entry points

A shared strict argv parser validates command shape before root discovery, lock acquisition, and state reads. Explicit roots must be validated project directories; implicit roots use nearest-ancestor `.agents/aidlc/` discovery, never an arbitrary cwd.

## Installed script library

`assets/aidlc/scripts/lib/` is dependency-free ESM, installed to `.agents/aidlc/scripts/lib/`. The entry scripts under `assets/aidlc/scripts/` (`state.mjs`, `remote-state.mjs`, `task-next.mjs`, `gate-check.mjs`, `gate-view.mjs`, `render.mjs`, `context.mjs`, `assignment.mjs`, `loop.mjs`, `loop-entry.mjs`, `loop-gate.mjs`) parse arguments and call into it.

| Layer | Modules | Responsibility |
| --- | --- | --- |
| Shared constants | `constants/` (`lifecycle`, `loop`, `runtime`, `service`, `ids`, `cli`, `install`, barrel `index.mjs`) | The single source of domain values (statuses, phases, gates, modes, providers, roles, event and error codes, environment variable names `ENV`, limits, ports). TypeScript re-exports them through `src/model/constants.ts`; the dashboard receives them as the generated `AIDLC` global. |
| Lifecycle core | `core/*` behind the barrel `store.mjs` | Pure rules and persistence of lifecycle state, one responsibility per module: `paths`, `shared`, `validate`, `items`, `evidence`, `lock`, `persist`, `archive`, `migrate`, `lessons`, `memory`, `commands`, `next-action`, `gates`, `mutations`, `task-list`, `render`. `store-sqlite.mjs` is the embedded database. |
| Low-level helpers | `fs-safe` (symlink guard, `writeAtomic` with fsync, `writeProjection` without), `util` (digests, sleep), `cli` (one argument parser with a policy per script family, one failure reporter), `mcp-client` (the single MCP HTTP transport) | Shared by the scripts and, through the copy manifest, by the service. |
| Lifecycle store port | `lifecycle-store.mjs` (port and factory), `lifecycle-store-local.mjs`, `lifecycle-store-remote.mjs`, `state-commands.mjs` | `state-commands.mjs` is the command table of `state.mjs` (argument schema, lock policy, handler per command). Handlers shared by `state.mjs` and `remote-state.mjs` talk to a `LifecycleStore` (`load`, `loadTask`, `beginUpdate`, `nextAction`, `saveTasks`) and never to a backend. `core/commands.mjs` describes follow-up commands as data (`{ op, taskId, args }`) with one formatter per CLI. |
| Authority ports | `loop-authority.mjs` (factory), `loop-authority-shared.mjs` (ports, shared intake and resume flows), `loop-authority-local.mjs`, `loop-authority-fleet.mjs` | `LoopRunner` (`mode`, `prepare`, `listActionable`, `runTask`, `intake`, `resumeTask`, `status`) is implemented by both authorities; `ReviewPort` (`listTasks`, `getTask`, `gate`, `approve`, `feedback`) only by the fleet authority. `loop-entry.mjs` builds the authority once and checks the capability. |
| Providers | `loop-providers.mjs` (descriptor table), `loop-drivers.mjs` (turn execution per provider), `loop-worker-docker.mjs`, `loop-worker-image.mjs`, `loop-container.mjs` | Adding a provider is one descriptor registration plus a driver and a Dockerfile. |
| Local loop | `loop-daemon.mjs`, `loop-supervisor*.mjs`, `loop-runtime.mjs`, `loop-local-workers.mjs` (`prepareBatch`, `executeJobs`, `integrateResults`) with `loop-local-batch`, `-outcome`, `-docker`, `-git`, `-disposal`, `-sweep`, `-gate-receipt` (the supervisor checkpoint reader) | Singleton daemon, one supervised lead run per task, and the isolated worker batch with its pure planning and outcome helpers. |
| Fleet loop | `loop-fleet-config.mjs` (the only reader of the fleet environment), `loop-fleet-cli.mjs` (one function per role: coordinator, feature, supervisor, worker), `loop-fleet.mjs`, `loop-fleet-supervisor.mjs`, `loop-fleet-remote.mjs`, `remote-state-client.mjs` | Roles of the fleet runner over the coordination service. |
| Shared loop pieces | `loop-shared.mjs` (barrel over `loop-feedback`, `loop-limits`, `loop-heartbeat`, `loop-worker-prompt`, `loop-snapshot`), `claims.mjs`, `loop-holder.mjs`, `loop-lease.mjs`, `loop-leases.mjs`, `loop-redact.mjs`, `loop-worker-log.mjs`, `loop-stream.mjs`, `loop-env.mjs` | Logic used by both loops: one claim record shape, one holder-file primitive, secret redaction, worker logs, the event stream, and the single resolver of loop settings (worker image, worktrees root, per-agent model). |
| Runtime data | `task-runtime.mjs`, `task-runtime-migrate.mjs`, `assignment-store.mjs`, `feature-store.mjs`, `context-runtime.mjs` | Per-task runtime paths, assignment records, feature manifests, and phase packet compilation. |

## Coordination service

`services/aidlc-coordination/` is an HTTP (MCP) service with SQLite or PostgreSQL storage. Paths in the table below are relative to that directory.

| Part | Modules | Responsibility |
| --- | --- | --- |
| Entry points | `src/main.mjs` (loads configuration, migrates or checks the schema, listens, installs shutdown handlers), `src/migrate.mjs` (`npm run migrate`), `src/server.mjs` (`createApp` and `buildServer`; importing it has no side effects, running it directly delegates to `main.mjs`) | Process wiring. |
| Configuration | `src/config.mjs`, `src/shutdown.mjs` | The only module that reads the environment (`loadConfig`); graceful shutdown. |
| Domain | `src/domain/` (`state-rules`, `gates`, `fleet-commands`, `board`) | Pure rules: no I/O. |
| Use cases | `src/usecases/` (`state`, `state-gates`, `state-common`, `fleet`, `board`, `repositories`) | One script per use case, written once as `(tx, input) => result` over a transaction port (`StateTx`, `FleetTx`, `BoardTx`, defined in `src/store/tx.mjs`). `repositories.mjs` builds the repository facades that run one use case per call in one transaction. |
| Store | `src/store/` | `schema.mjs` (DDL as data), `migrations.mjs` and `migration-runner.mjs` (versioned migrations), table query modules, and per backend (`sqlite-*`, `postgres-*`) a transaction runner and SQL-only port implementations. SQLite transactions are `BEGIN IMMEDIATE` behind a per-connection async mutex. |
| Facades | `src/repository.mjs`, `src/fleet.mjs`, `src/coordination.mjs` | Barrels that keep the repository class names and method signatures. |

**How the copies reach the service.** The service ships the lifecycle core verbatim. `scripts/core-manifest.mjs` lists every copy in `CORE_COPIES` (source under `assets/aidlc/scripts/lib/` to a path under `services/aidlc-coordination/src/`): `store.mjs` as `lifecycle-core.mjs`, `fs-safe.mjs`, `util.mjs`, `store-sqlite.mjs`, `mcp-client.mjs`, and the `constants/` and `core/` directories. `npm run sync-core` (`scripts/sync-core.mjs`) refreshes them and removes stale files in copied directories. `DIST_MIRROR` in the same file lists what `scripts/build-assets.mjs` mirrors into `dist/assets/aidlc/scripts/lib/` for the compiled TypeScript facades.

## Trust and safety boundaries

- Assets are local (manifest `remoteUpdates: false`); status/doctor never consult a registry.
- Install/upgrade plans: conflict-first, path-contained, no unsafe symlink traversal.
- Upgrade is human-only (interactive confirmation); agents never run or discover upgrades.
- Codex: project-scoped `.codex/config.toml`, `.codex/rules/aidlc.rules`. Claude Code: lifecycle-script permission via local settings and phase skills. OpenCode: owner-scoped `AGENTS.md` block only; `.opencode/` read for detection only.
- Project commands: executable-and-argument arrays, never shell strings.
- Canonical state, terminal records, and rendered workplans reject symlink traversal; writes are same-directory atomic replaces.
- State lock: guard-serialized; release verifies the owner token directly, so a contended guard cannot strand it; stale when its pid is gone and it is 30 s old.
- Loop holders (`lib/loop-holder.mjs`) re-read the token under the guard on reclaim, so a reclaimer never deletes a newer holder.
- The compact master catalog is archive authority; recovery replaces only a valid, unreferenced terminal orphan matching the active catalog task by `id` and `createdAt`; referenced, malformed, or identity-conflicting records fail closed.

## Change impact guide

| If you change… | Also inspect… |
| --- | --- |
| A lifecycle/state rule | Installed scripts, schemas, gate/context rendering, runtime parity tests. |
| An asset or adapter | Asset builder, package inventory, installer, adapter tests, tarball smoke test. |
| A configuration/profile field | Validator, schema, effective-profile behaviour, docs, tests. |
| Migration semantics | Upgrade plan/apply logic, path safety, transaction rollback, migration tests. |
| A public command | CLI parsing, README/setup guidance, command reference, package tests. |

## Related

- [Development guide](./development.md)
- [Testing and release](./testing-and-release.md)
- [Design decisions](./design-decisions.md)
- [Coordination service](./coordination-service.md)
