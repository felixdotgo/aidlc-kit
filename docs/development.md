# Development guide

Local setup, dogfooding, source ownership, and the rules that keep package runtime and installed workflow aligned. To use the workflow in your own project, start at the [documentation index](./README.md).

## Requirements and dependencies

- Node.js 24 or newer; npm installs the dev dependencies (TypeScript, `@types/node`).
- `@inquirer/prompts` is the only runtime dependency; installed lifecycle scripts are dependency-free.
- Codex, Claude Code, or OpenCode: only for real evaluator drivers; OpenCode also needs a model (a `model` on `loop.lead` / `loop.workers.<id>` in `.agents/config.json` or `AIDLC_OPENCODE_MODEL` in `provider/model[#variant]` form).

```sh
npm install
```

## Platform support

| Platform | Status | Notes |
| --- | --- | --- |
| Linux | Supported | Full CI coverage; Docker worker isolation available. |
| macOS | Supported | Full test coverage; POSIX shell recipes apply. |
| Windows | Best-effort | Use WSL or Git Bash for shell recipes. win32 separators handled in `src/state/guards.ts`, `src/profiles.ts`, installed `lib/core/` and `context-runtime.mjs`; state lock liveness via `process.kill(pid, 0)`. Not in CI. |
| Loop / fleet | Linux only | Needs Docker and a POSIX shell; `loop env` reports an error for local workers on another host, and the worker batch (`loop-local-batch.mjs`) rejects it. E2e tests need `AIDLC_TEST_WORKER_IMAGE` and `AIDLC_WORKER_DOCKER_IMAGE`. |

## Repository layout

```text
assets/aidlc/                Source workflow contracts, schemas, and installed scripts
skills/                      Source thin phase adapters
src/                         Package CLI (src/cli/), installer, shared planning core, lifecycle facades (src/model/, src/state/), dashboard (src/ui/), profiles, migrations
assets/aidlc/scripts/lib/    Installed script library: constants/, core/ (lifecycle core behind store.mjs), loop and fleet modules
assets/ui/                   Dashboard browser scripts and styles
services/aidlc-coordination/ Coordination service (own package.json, Dockerfile, compose.yaml, tests)
dev/evaluator/               Development-only evaluator harness and runners
scripts/build-assets.mjs     Bundles workflow assets for package distribution
scripts/core-manifest.mjs    The list of files copied verbatim into the service (CORE_COPIES) and mirrored into dist (DIST_MIRROR)
scripts/sync-core.mjs        Refreshes the service copies (npm run sync-core)
test/unit/                   Unit and installed-runtime parity tests
docs/                        User, operator, and contributor documentation
dist/                        Generated TypeScript and bundled assets; do not hand-edit
```

Three layouts: source (`assets/aidlc/`, `skills/`), bundle (`dist/assets/.agents/`), installed (consumer `.agents/aidlc/` and `.agents/skills/`). Say which you mean.

## Local commands

| Command | Purpose |
| --- | --- |
| `npm run build` | Bundle workflow assets and compile TypeScript into `dist/`, then run `scripts/finalize-dist.mjs`, which restores the verbatim `.mjs` copies after `tsc` and removes emitted `.d.mts` (`test/unit/dist-verbatim.test.ts` checks the copies are byte-identical). |
| `npm run sync-core` | Copy every entry of `CORE_COPIES` (`scripts/core-manifest.mjs`) into `services/aidlc-coordination/src/` byte-identically, removing stale files in copied directories. |
| `npm run lint` | Type-check without emitting files. |
| `npm test` | Build, then run all compiled unit tests (Node test runner). |
| `npm run test:fast` | Run the compiled unit tests without rebuilding. |
| `node --test dist/test/unit/<file>.test.js` | Run one compiled test after building. |
| `npm --prefix services/aidlc-coordination test` | Service tests (SQLite; PostgreSQL too when `TEST_POSTGRES_URL` is set, see [Testing and release](./testing-and-release.md#loop-docker-and-postgresql-verification)). |
| `npm --prefix services/aidlc-coordination run lint` | Syntax-check every service source file. |
| `npm --prefix services/aidlc-coordination run migrate` | Apply the pending service schema migrations (same environment as the service). |
| `npm run release:check` | Release-evidence policy check. |

## Local build and registry-free installation

Install the checkout's assets into a disposable consumer project via the compiled CLI (no `npm install`, `npx`, or registry). From the repository root:

```sh
AIDLC_REPO="$(pwd)"
AIDLC_LOCAL_PROJECT="$(mktemp -d "${TMPDIR:-/tmp}/aidlc-local-project.XXXXXX")"

npm run build
node "$AIDLC_REPO/dist/src/cli.js" init "$AIDLC_LOCAL_PROJECT" --agent codex --dry-run
node "$AIDLC_REPO/dist/src/cli.js" init "$AIDLC_LOCAL_PROJECT" --agent codex --yes
node "$AIDLC_REPO/dist/src/cli.js" status "$AIDLC_LOCAL_PROJECT"
node "$AIDLC_REPO/dist/src/cli.js" doctor "$AIDLC_LOCAL_PROJECT" --strict
node "$AIDLC_LOCAL_PROJECT/.agents/aidlc/scripts/state.mjs" task list --root "$AIDLC_LOCAL_PROJECT"

printf 'Local test project: %s\n' "$AIDLC_LOCAL_PROJECT"
```

- Use a new empty directory each time (reuse across versions triggers the human-only upgrade protection); remove it manually. On Windows, create it in PowerShell and pass the absolute path.
- Do not target a real project unless its managed files and state are intentional test targets.
- This checks the compiled checkout only, not the published allowlist, bin metadata, or tarball exclusions; run the [package smoke test](./testing-and-release.md#package-smoke-test) before release.

## Run `npx` from a local package archive

```sh
npm pack
npx --package felixdotgo-aidlc-kit-0.7.0.tgz -- aidlc-kit init .
```

Run from the archive's directory; pass a disposable project instead of `.` to avoid writing into the current directory.

## Dogfooding this repository

`.agents/` is gitignored; each contributor installs the repository's own workflow from the checkout.

### Install the workflow from source

```sh
npm install
npm run build
node dist/src/cli.js init . --agent <codex|claude|opencode> --loop-mode off --yes
```

Edit `.agents/config.json` as below (`commands` as executable-and-argument arrays; your adapter id → `"scripted"` in `agentState`), then `node dist/src/cli.js profile validate .`.

```json
{
  "commands": {
    "build": { "command": "npm", "args": ["run", "build"] },
    "test": { "command": "npm", "args": ["test"] },
    "lint": { "command": "npm", "args": ["run", "lint"] }
  },
  "agentState": { "opencode": "scripted" }
}
```

### Check for drift and re-sync

After changing `assets/aidlc/`, check for a stale install (any output means stale; symptom: `loop: Isolated local worker dispatcher is not integrated; loop execution is unavailable`):

```sh
diff -rq assets/aidlc/scripts .agents/aidlc/scripts
```

Re-sync is a human-only upgrade (TTY required); stop the loop daemon first (`node dist/src/cli.js loop down --root .` or `loop stop`), then re-run `diff -rq`:

```sh
npm run build
node dist/src/cli.js upgrade . --dry-run   # preview the plan
node dist/src/cli.js upgrade .             # confirm when prompted
```

### Run the loop from a source checkout

> [!WARNING]
> Experimental, pre-1.0. See [Status and stability](./loop-runbook.md#status-and-stability).

In place of `npx --package @felixdotgo/aidlc-kit@<version> aidlc-kit …`, run the compiled CLI after `npm run build`:

| Task | Command |
| --- | --- |
| Start the daemon and dashboard | `node dist/src/cli.js loop up --root .` |
| Check daemon and task status | `node dist/src/cli.js loop status --root . [--task-id <task-id>]` |
| Serve only the dashboard | `node dist/src/cli.js ui .` |

See [Local loop walkthrough](./loop-local-run.md) and [Command reference](./command-reference.md#loop).

## Ownership boundaries

- `.agents/aidlc/`: package-managed kernel assets.
- `.agents/project/`: project-owned config, profiles, rules, and evaluation material.
- `.agents/data/`: project-owned task state and derived data; never add a second lifecycle board or hand-edit it.

## Mirrored runtime behaviour

- TypeScript powers the package CLI; installed projects use the dependency-free mirror in `assets/aidlc/scripts/`. Lifecycle, state, gate, profile, or context changes keep parity and add coverage for both.
- A public configuration or schema change updates validator, JSON schema, installed assets, package inventory, docs, and tests together.
- Copy sync rule: the files the service ships verbatim are listed in `CORE_COPIES` (`scripts/core-manifest.mjs`). After editing any of them (`store.mjs`, `core/`, `constants/`, `fs-safe.mjs`, `util.mjs`, `store-sqlite.mjs`, `mcp-client.mjs`), run `npm run sync-core`; `test/unit/constants.test.ts` fails when a copy differs from its source. A new sibling module that a copied file imports must be added to `CORE_COPIES` (and to `DIST_MIRROR` when the TypeScript facades need it).

## Code style and conventions

Baseline (decision `D1-convention-standard`, task `refactor-source-readability`):

- **Strict TypeScript.** Keep `strict`; enforce via `npm run lint` (`tsc --noEmit`). No ESLint/Prettier or other tooling deps.
- **Size.** ≤250 lines per file, ≤60 per function; split by responsibility.
- **Modules.** One responsibility each; a facade may re-export a public API (e.g. `src/state.ts`).
- **Naming.** camelCase functions/variables, `PascalCase` types, `SCREAMING_SNAKE_CASE` constants; file name matches primary export.
- **Errors.** Typed one-line errors; never swallow; validate inputs before I/O.
- **Dependencies.** Pass fetch, clock, environment explicitly; no module-level mutable state.
- **Public API.** JSDoc exported symbols with non-obvious contracts.
- **New code.** One statement per line, at most 160 characters per line, 2-space indent, double quotes, semicolons, short English JSDoc on exported functions. Do not reformat code you do not touch.
- **Constants.** Domain values come from the shared constants ([Shared constants](#shared-constants)); a value used by one file is a named constant near the top of that file. Language and platform literals (`typeof x === "string"`, `"ENOENT"`, `process.platform === "win32"`, encodings, path segments) are fine inline.
- **Guard tests.** `test/unit/guard-*.test.ts` enforce the constant, layering and schema rules; run them with the rest of `npm test`.
- **Behavior preservation.** Refactors never change CLI output, state schema, file layout, or installed assets; run parity tests.
- **Verification.** Narrowest test while iterating; `npm test` + `npm run lint` before handoff.

## Shared constants

Every domain value (statuses, phases, gates, modes, providers, roles, event types, error codes, environment variable names, limits, timeouts, ports) has one definition under `assets/aidlc/scripts/lib/constants/`:

- `.mjs` files under `assets/aidlc/scripts/lib/` import `./constants/index.mjs`; scripts directly under `assets/aidlc/scripts/` import `./lib/constants/index.mjs`; service files import their synced copy, `./constants/index.mjs`.
- TypeScript imports the `src/model.ts` barrel (`src/model/constants.ts` re-exports the same module).
- Browser scripts read the generated global `AIDLC` (`/assets/constants.js`, built by `src/ui/client-constants.ts`). Values that only the dashboard needs live in `src/ui/ui-constants.ts`.
- Environment variable names live in the `ENV` table of `constants/runtime.mjs`; document a new variable only after it is added there and read somewhere.

## Extending the codebase

### Add a domain value

1. Add it to the matching file in `assets/aidlc/scripts/lib/constants/` (frozen object, plus a derived array when code needs membership checks). Export it through `constants/index.mjs` if it is in a new file.
2. Use it everywhere a literal would appear; if the browser needs it, add it to the object in `src/ui/client-constants.ts`.
3. Run `npm run sync-core` (the service copies `constants/`), then `npm test`.

### Add a lifecycle command

1. Add the action or group to `constants/cli.mjs` and one entry to the command table in `assets/aidlc/scripts/lib/state-commands.mjs`: the argument schema, the lock policy, and a handler.
2. Put the rule itself in a `core/` module as a pure function over in-memory state; the handler parses arguments, calls the core, and persists through the `LifecycleStore`. A command that must behave identically for the fleet CLI (`remote-state.mjs`) goes in the shared handlers over the `LifecycleStore` port.
3. If `nextAction` should suggest it, add it to `LIFECYCLE_COMMAND` and the formatters in `core/commands.mjs`.
4. Update the usage text, the [command reference](./command-reference.md#installed-lifecycle-scripts), `npm run sync-core`, and tests.

### Add a provider

1. Add the name to `PROVIDER` in `constants/loop.mjs`.
2. Register a descriptor in `assets/aidlc/scripts/lib/loop-providers.mjs` (model variable and validation, forwarded credential keys, container environment); no other module should branch on the provider name.
3. Add its driver in `loop-drivers.mjs`, a `Dockerfile.<provider>` under `assets/aidlc/docker/` (taking `NODE_IMAGE` and a CLI version argument), and the version argument name in `loop-worker-image.mjs`.
4. Update [Configuration](./configuration.md) and the command reference.

### Add a service use case

Paths are relative to `services/aidlc-coordination/`.

1. Write the rule in `services/aidlc-coordination/src/domain/` when it is pure, and the use case in `src/usecases/` as `(tx, input) => result` over a transaction port (`StateTx`, `FleetTx`, or `BoardTx`, see `src/store/tx.mjs`). A use case never touches SQL or a connection.
2. If it needs a query, add it to the port, implement it SQL-only for both backends (`src/store/sqlite-*-tx.mjs` and `src/store/postgres-*-tx.mjs`), and expose it through the facade in `src/usecases/repositories.mjs`.
3. Register the tool in `src/server.mjs`; tool names and schemas are public.
4. Test it on SQLite, and on PostgreSQL with `TEST_POSTGRES_URL`.

### Add a service migration

Append one entry to `MIGRATIONS` in `services/aidlc-coordination/src/store/migrations.mjs` with the next version number, a name, and the statements for `sqlite` and `postgres`. Never edit a migration that has shipped: the version is recorded in the `schema_migrations` table when applied. The service applies pending migrations at start-up (`MCP_STATE_MIGRATE_ON_START`, default `1`) or on `npm run migrate`. Code that constructs a repository class directly must call `await repo.migrate()` before use.

### Add a dashboard client script

1. Create `assets/ui/<name>.js` as a classic script that publishes one namespace, `AIDLC_UI.<name>`, and uses only the namespaces of the scripts it depends on.
2. Add the name to `CLIENT_SCRIPT` and its dependencies to `CLIENT_SCRIPT_DEPENDENCIES` in `src/ui/ui-constants.ts`. The whitelist in `src/ui/assets.ts` and each page's `<script>` order are derived from those two tables; a page requests the script through `pageScripts` in `src/ui/views/layout.ts`.
3. Run `test/unit/ui-client-scripts.test.ts` (it evaluates each page's script list in a Node VM; scripts are not exercised in a real browser by the tests, so open the page once).

## Safe implementation rules

- Resolve project-relative paths through the shared path helpers; reject traversal and symlink escape.
- Keep install, migration, and upgrade plans deterministic and conflict-first.
- Preserve project-owned configuration and state when changing managed assets.
- Never add remote profile discovery, runtime asset downloads, executable plugin hooks, registry checks, or shell-string execution.
- Human-gated lifecycle transitions are atomic, auditable state operations.
- Read [Architecture](./architecture.md) before changing a module boundary, migration, installed script, or bundle layout.

## Contributing to prompt assets

Prompt assets are the contracts under `assets/aidlc/` (`orchestrator.md`, `phase-*.md`) that `context.mjs` turns into phase packets.

- Keep them compact: default packet budget is 16,000 characters (`config.context.maxChars`); optional rules and diagnostics drop first.
- Never truncated (generation fails instead): next-action contract, phase contract, approved decisions, safety/spec anchors, task state, latest applicable evidence.
- Heading invariants enforced by `gate-check.mjs`:
  - Intent (`G0_confirm`): `## 📋 Problem`, `## 🗺️ Affected areas`, `## 💭 Assumptions`, `## ❓ Open questions`, `## 🎯 Scope`.
  - Design (`G1_review`): `## 🧩 Solution per affected area`, `## 📌 Spec traceability`, `## 🔗 Cross-service contracts`, `## ⚠️ Risks / edge cases`.
- After changing contracts, run `npm run release:check` (`--adapters opencode`) and the evaluator suite; update docs and tests in the same change. Rationale: [Design decisions](./design-decisions.md) D6.

## Documentation conventions

Follow [Adding or changing a page](./README.md#adding-or-changing-a-page). In addition:

- A public contract change (command, config field, schema, installed asset) updates its guide and the asserting test in the same change.
- Never duplicate canonical agent instructions from `assets/aidlc/`; link to the installed asset.

## Related

- [Testing and release](./testing-and-release.md)
- [Architecture](./architecture.md)
- [Design decisions](./design-decisions.md)
- [Configuration](./configuration.md)
