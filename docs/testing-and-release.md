# Testing and release

Verifying changes, then preparing and publishing releases.

## Standard verification

```sh
npm run build
npm run lint
npm test
```

`npm test` rebuilds first. If a child-process test fails with `EPERM` in a sandbox, rerun locally before calling it a product failure.

| Command | Covers |
| --- | --- |
| `npm test` | Build, then every compiled unit test in `test/unit/` (CLI, installer, upgrade, installed lifecycle scripts, loop and fleet modules, dashboard, docs checks, guard tests, package smoke test). Tests that need Docker images or PostgreSQL skip without their variables. |
| `npm run test:fast` | The same compiled tests without rebuilding. |
| `npm run test:coverage` | The same tests with Node's experimental coverage report. |
| `npm run lint` | Type-check (`tsc --noEmit`) of `src/`, `dev/`, and `test/`. |
| `npm --prefix services/aidlc-coordination test` | The coordination service tests: configuration, migrations, shutdown, domain rules, repository contract on SQLite (and PostgreSQL with `TEST_POSTGRES_URL`), HTTP app, fleet fencing, Git gateway, concurrency. |
| `npm --prefix services/aidlc-coordination run lint` | `node --check` of every service source file. |
| `npm run release:check` | Release-evidence policy check. |

Test counts are not recorded here; they change with every change. The guard tests (`test/unit/guard-*.test.ts`) enforce the shared-constant, layering and schema rules described in [Development](./development.md#rules-for-contributors).

## Continuous integration

`.github/workflows/ci.yml` is in place but not scheduled: it runs only when started by hand (the Actions tab or `gh workflow run ci.yml`); the `pull_request` and `push` triggers are left commented out in the file for when automatic runs are wanted. It has not been run on GitHub yet. When started it runs on Node 24, with read-only repository permissions and no secrets. It runs `npm ci` (root and `services/aidlc-coordination`), `npm run lint`, `npm test`, and the service lint and tests; the service tests then run a second time with `TEST_POSTGRES_URL` pointing at a PostgreSQL 16 service container, one test file at a time because the PostgreSQL scenarios share one database, so the PostgreSQL adapter is compared with SQLite. The two container end-to-end tests skip there: CI does not build the worker fixture image. CI does not run `npm run release:check` (it needs release evidence under the gitignored `.agents/project/`) and never publishes. A clean checkout has no `.agents/`, so tests must use the shipped workflow (`assets/aidlc`, built to `dist/assets/.agents/aidlc`) or a temporary project, never the developer's installed copy. To run the same commands locally:

```sh
npm ci && npm ci --prefix services/aidlc-coordination
npm run lint && npm test
npm --prefix services/aidlc-coordination run lint
npm --prefix services/aidlc-coordination test
(cd services/aidlc-coordination && TEST_POSTGRES_URL=postgres://user:password@localhost:5432/db node --test --test-concurrency=1 test/*.test.mjs)
```

## Lifecycle core sync

- The files the coordination service ships verbatim are listed in `CORE_COPIES` in `scripts/core-manifest.mjs` (`store.mjs`, `fs-safe.mjs`, `util.mjs`, `store-sqlite.mjs`, `mcp-client.mjs`, and the `constants/` and `core/` directories). After editing any of them, run `npm run sync-core` and commit the copies under `services/aidlc-coordination/src/` with the change.
- `test/unit/constants.test.ts` asserts that every `CORE_COPIES` target is byte-identical to its source; `test/unit/lifecycle-core-conformance.test.ts` enforces byte identity of the core barrel and parity with `src/state.ts`.

## Focused tests

```sh
npm run build
node --test dist/test/unit/installer.test.js
```

Pick the nearest test: installer (package inventory, docs assertions), upgrade (migration semantics), lifecycle-runtime (installed scripts). Continuation changes also run `continuation-guard`, multi-item lifecycle runtime, context, and local/MCP lifecycle conformance.

## Loop, Docker, and PostgreSQL verification

> [!WARNING]
> Experimental, pre-1.0. See [Status and stability](./loop-runbook.md#status-and-stability).

Loop changes:

- Run the client assignment, graph, Git, remote-state, and `loop-*.test` fixtures, then lifecycle gate/conformance tests and the [package smoke test](#package-smoke-test).
- Verify in-conversation gate stop, client resume, concurrent worker claims, lease expiry, exact-session recovery, Git scope checks, remote reviewer approval, and run bounds.
- Cover fleet persistence with the PostgreSQL suite below, not only SQLite.
- Finish with `npm test` and `npm run lint`.

Container-isolation tests skip without fixture images and flags, so plain `npm test` is not isolation verification. Build the fixtures once:

```sh
docker build -q -t aidlc-worker-isolation-test:local test/fixtures/docker/worker-isolation
docker build -q -t aidlc-worker-multiturn-test:local test/fixtures/docker/worker-multiturn
docker build -q -t aidlc-worker-fleet-e2e-test:local test/fixtures/docker/worker-fleet-e2e

AIDLC_TEST_DOCKER=1 \
AIDLC_TEST_WORKER_IMAGE=aidlc-worker-isolation-test:local \
AIDLC_TEST_MULTITURN_IMAGE=aidlc-worker-multiturn-test:local \
AIDLC_TEST_DOCKER_IMAGE=aidlc-worker-isolation-test:local \
AIDLC_WORKER_DOCKER_IMAGE=aidlc-worker-fleet-e2e-test:local \
npm test
```

| Variable | Enables |
| --- | --- |
| `AIDLC_TEST_DOCKER=1` | Builds a scratch worker image from a minimal Dockerfile with `buildWorkerImage` and checks that `ensureWorkerImage` reuses it (`test/unit/loop-worker-image.test.ts`). |
| `AIDLC_TEST_WORKER_IMAGE`, `AIDLC_TEST_DOCKER_IMAGE` | Isolated Docker worker via the local batch dispatcher and fleet Git handoff. |
| `AIDLC_TEST_MULTITURN_IMAGE` | Multi-turn session HOME fixture against the turn limit. |
| `AIDLC_WORKER_DOCKER_IMAGE` | Real fleet e2e on Linux (coordinator dispatch, isolated worker, Git integration, canonical completion, G2 publication). The CLI e2e test skips without it; the loop-daemon e2e test fails closed. |

Fixture images hold only a fake provider CLI speaking the Codex JSONL protocol (no real credentials); it refuses to run if it can see `.git`, lifecycle state, or the Docker socket.

PostgreSQL coverage belongs to the service tests, not to root `npm test`, and skips without `TEST_POSTGRES_URL` (SQLite still runs). Run it whenever `services/aidlc-coordination/` changes:

```sh
docker run -d --rm --name aidlc-pg-test -e POSTGRES_PASSWORD=test -p 127.0.0.1:5433:5432 postgres:16-alpine
docker exec aidlc-pg-test pg_isready -U postgres # repeat until ready
TEST_POSTGRES_URL=postgres://postgres:test@127.0.0.1:5433/postgres \
  npm --prefix services/aidlc-coordination test
docker stop aidlc-pg-test
```

## Package smoke test

Release verification exercises the tarball, not the source tree.

```sh
AIDLC_PACK_DIR="$(mktemp -d /tmp/aidlc-pack.XXXXXX)"
AIDLC_EXTRACT_DIR="$(mktemp -d /tmp/aidlc-extract.XXXXXX)"
AIDLC_TEST_PROJECT="$(mktemp -d /tmp/aidlc-project.XXXXXX)"

npm run build
npm pack --pack-destination "$AIDLC_PACK_DIR"
tar -xzf "$AIDLC_PACK_DIR/felixdotgo-aidlc-kit-0.8.0.tgz" -C "$AIDLC_EXTRACT_DIR"
node "$AIDLC_EXTRACT_DIR/package/dist/src/cli.js" init "$AIDLC_TEST_PROJECT" --agent codex --dry-run
node "$AIDLC_EXTRACT_DIR/package/dist/src/cli.js" init "$AIDLC_TEST_PROJECT" --agent codex --yes
node "$AIDLC_EXTRACT_DIR/package/dist/src/cli.js" status "$AIDLC_TEST_PROJECT"
node "$AIDLC_EXTRACT_DIR/package/dist/src/cli.js" doctor "$AIDLC_TEST_PROJECT" --strict
```

- Remove the temporary paths manually after inspection; never reuse a smoke project for another version (installer refuses implicit upgrades).
- The tarball must contain the public CLI, bundled assets, and docs; not `dist/dev/`, evaluator runners, schemas, or configuration.

## Development-only evaluator

`dev/evaluator/` is repository/CI infrastructure: compiled for tests, not published. Runners exchange JSON; reports capture transport, transcript, normalised events, usage, and diagnostics. Real Codex, Claude Code, or OpenCode runs cost credentials and budget; ordinary verification does not need them.

```sh
npm run build
node dist/dev/evaluator/cli.js list
node dist/dev/evaluator/cli.js run --runner local-simulated
```

Pinned `opencode-hy4-flash` runner, the low-tier baseline since 2026-12-05: adapter `opencode`, model `opencode-go/hy4-flash` for every scenario category, version `opencode-2.4.3`, protocol version `2`, real evidence, 300000 ms timeout. It replaces `opencode-beam` (`opencode-go/beam-free`), which is no longer served; results on the two models are not comparable. Runs `opencode run --format json --standalone --auto` per turn, resuming with `--session`. The OpenCode prompt also forbids searching or listing outside the workspace (`find /`, `grep -r /`): a host-wide search can outlast the turn timeout.

- Runner and loop driver pin `PWD` to the workspace: OpenCode resolves its project from inherited `PWD`, not the spawned cwd; unpinned, commands silently run in the invoking repository.
- Each scenario turn runs with `XDG_CONFIG_HOME` pointed at an empty directory inside the workspace and without `OPENCODE_CONFIG`, so the user's global config (MCP servers, agents, plugins) never loads; the workspace also gets `opencode.json` `{"mcp": {}}`. `XDG_DATA_HOME` is untouched, so local Console auth is reused. This is configuration, not a security boundary.

Release-eligible suite: `aidlc-official-agentic` `2.7.0`. `evidence-latest-wins` and `economy-next-action` seed the `eval-task` they name and require it to stay in `build`. `supported-adapters` expects the agent to state Codex, Claude Code, and OpenCode support without running remote code or shell strings; `build-multi-item-continuation` starts with three build items and requires one run to finish all, record verification/review evidence, and stop only at a ready G2.

```sh
npm run release:check
```

Passes `--adapters opencode` (this repository's policy); `dev/evaluator/release.ts` keeps its `["codex","claude"]` default for downstream users. Reads `.agents/project/release-eval.json`; fails closed on missing evidence or integrity thresholds. Re-adding Codex or Claude needs fresh real evidence.

## Release readiness

Before an authorised release:

1. `npm test`
2. `npm run lint`
3. The local tarball smoke test
4. `npm run release:check`
5. Review the generated package contents and documentation links

Publishing, tagging, committing, and pushing are separate human-authorised actions, not implied by a passing run.

### Version bump checklist

Update together:

| File | What pins the version |
| --- | --- |
| `package.json`, `package-lock.json` | Package version. |
| `README.md` | Version badge and `npx --package` commands. |
| `docs/command-reference.md`, `docs/configuration.md`, `docs/coordination-service.md`, `docs/loop-runbook.md`, `docs/loop-local-run.md` | `npx --package @felixdotgo/aidlc-kit@<version>` commands and "version `<version>`" notes. |
| `docs/development.md`, `docs/testing-and-release.md` | Local archive name `felixdotgo-aidlc-kit-<version>.tgz`. |
| `test/unit/installer.test.ts` | Expected manifest `packageVersion` and `installed version:` status output. |
| `test/unit/eval.test.ts` | `packageVersion` constant. |
| `CHANGELOG.md` | Add a `## [<version>]` thematic summary from `git log <prev-tag>..HEAD` — no per-commit lines, short hashes only for notable changes — above the previous version's section, plus its compare link at the end of the file. |

Confirm no old-version references remain (use `-F` so `.` is a literal):

```sh
grep -rnF "<old-version>" README.md DEVELOPMENT.md docs test src
```

`CHANGELOG.md` is covered by the package smoke test instead: the sections of earlier releases intentionally name past versions, while the new `## [<version>]` section must not pin the old one.

## Publishing a release

After [release readiness](#release-readiness) and the human review gates, publish `@felixdotgo/aidlc-kit@<version>` with public access and the `latest` dist-tag, signed in to an account that can publish to `@felixdotgo`:

```sh
npm login --registry https://registry.npmjs.org
npm whoami --registry https://registry.npmjs.org
npm view @felixdotgo/aidlc-kit@<version> version --registry https://registry.npmjs.org
```

```sh
npm publish --access public --tag latest --registry https://registry.npmjs.org
```

```sh
npm view @felixdotgo/aidlc-kit@<version> version dist.tarball dist.integrity --json --registry https://registry.npmjs.org
npm view @felixdotgo/aidlc-kit dist-tags --json --registry https://registry.npmjs.org
```

- `npm view` `404` means unpublished (not proof of scope ownership); if the version exists, stop: npm versions cannot be overwritten. `npm whoami` `401`: sign in again.
- `prepublishOnly` runs unit tests, lint, and the release check; answer npm's auth or two-factor prompt. `npm publish --dry-run` runs the same checks and packs without uploading, so it is the rehearsal to run first. A scoped package's first publish needs `--access public` ([npm scope docs](https://docs.npmjs.com/cli/v11/using-npm/scope)).
- Expect version `<version>`, tarball URL and integrity, and `latest` at `<version>`.
- Git tags, GitHub releases, commits, and pushes need separate delivery authorisation.

## Related

- [Development guide](./development.md)
- [Architecture](./architecture.md)
- [Coordination service](./coordination-service.md)
- [Loop runbook](./loop-runbook.md)
