# AI-DLC Coordination service

The optional, Docker-deployable authority for a workflow workspace: remote canonical state for a team, or the fleet loop across machines ([runbook](./loop-runbook.md#fleet-multi-machine)). Disabled by default: without an enabled `mcp` block, installed lifecycle scripts stay local and make no network calls.

> [!WARNING]
> Experimental, pre-1.0. See [Status and stability](./loop-runbook.md#status-and-stability).

## Safe setup

Preview first; outside an interactive terminal, provide all four selection flags:

```sh
npx --package @felixdotgo/aidlc-kit@0.8.0 aidlc-kit mcp setup . --dry-run \
  --deployment docker --storage sqlite --bind localhost --workspace engineering
```

Remove `--dry-run` and confirm to create `.agents/aidlc-coordination/` and update `.agents/config.json`. Setup does not start Docker. Copy `.env.example` to a secret-managed `.env`, review it, then start:

```sh
docker compose --env-file .agents/aidlc-coordination/.env -f .agents/aidlc-coordination/compose.yaml up -d
```

- SQLite only on the local Docker volume; PostgreSQL for multiple hosts.
- The compose file runs schema migrations in a one-shot `migrate` service (SQLite) or `migrate-fleet` service (PostgreSQL) that the app services wait for; the app services run with `MCP_STATE_MIGRATE_ON_START: "0"` ([Configuration and operations](#configuration-and-operations)).
- A network bind requires `MCP_STATE_AUTH_TOKEN` and TLS/reverse-proxy termination. Never commit `.env` or provider credentials.
- Source checkout: [development guide](./development.md).

## State and synchronization contract

- When enabled, the remote workspace is canonical. Import/export is an explicit recovery or migration action; there is no background dual-write or local fallback during an outage.
- Clients pull a revision or read `state_events_since` after a cursor; there are no subscriptions or push notifications.
- To learn about the next change without a fixed sleep, a client calls `workspace_wait { workspace, scope, sinceRevision, waitMs }`, a bounded long-poll. `scope` is `state` (canonical lifecycle state) or `fleet` (the lease and job document); `waitMs` is 1 to 15000 ms, below the client's 20 s HTTP timeout. The call returns `{ revision, changed }` at once when the scope's revision already exceeds `sinceRevision`, as soon as a write to that workspace and scope commits, or with `changed: false` and the current revision when `waitMs` elapses. It reports a revision only; read the scope afterwards. Every credential role may call it; the `fleet` scope exists only in fleet mode.
- The service wakes waiters in the same process right after a write commits (a rolled-back write wakes nobody) and re-reads the revision every second, so a write made by another service instance on the same PostgreSQL database is seen within about a second. Shutdown releases pending waits with `changed: false` before it drains connections.
- Fleet processes use `workspace_wait` where they used to sleep `pollMs`: an idle worker waiting for a job, a coordinator waiting on active jobs (both on `fleet`), and a supervisor waiting at a pending gate (`state`). The wait never exceeds `pollMs`. Against an older service without the tool, or when a call fails, they sleep the remaining `pollMs` exactly as before.

## Multi-machine loop deployment

Storage backends, with no implicit fallback or migration between them (never switch an existing authority automatically):

- **SQLite**: one service on one host, database on a local volume (`MCP_STATE_DATABASE=sqlite`, the default, plus `MCP_STATE_SQLITE_PATH`). Availability and write concurrency are limited to that host.
- **PostgreSQL**: multiple hosts or service instances.

Both backends run the same use cases and return the same results: state reads, revision conflict payloads, precondition errors, and lease and fence expiry behave identically. Fence and lease expiry is judged against the database clock on both (the board's claim expiry uses the service process clock on both). A client of the state read tool on PostgreSQL that read `task_index` or `updated_at` must read `index` or `updatedAt` instead; the state read returns `workspace`, `revision`, `state`, `index`, and `updatedAt` on both backends. The gate inbox reports `stateRevision` as a number on both.

Fleet mode is a separate compose profile. The source checkout keeps the template in `services/aidlc-coordination/`; human-run `mcp setup` copies it to `.agents/aidlc-coordination/`. Copy `.env.fleet.example` to a private `.env`, set the database and three distinct credential classes (`MCP_FLEET_LEAD_TOKEN`, `MCP_FLEET_REVIEWER_TOKEN`, and the worker-ID-to-token JSON map `MCP_FLEET_WORKER_TOKENS`), then start:

```sh
docker compose --env-file .env --profile fleet -f services/aidlc-coordination/compose.yaml up -d fleet-coordination
# installed project: -f .agents/aidlc-coordination/compose.yaml
```

- Default binding `127.0.0.1:8788`; for workers on other machines, expose `POST /mcp` through a TLS reverse proxy and set the binding deliberately.
- Requires the chosen database backend and a shared Git remote. Each worker gets an isolated worktree, a scoped branch, and its own credential.
- A process supervisor must restart the supervisor, lead, and workers; after restart they reacquire fenced leases and reconcile reported or uncertain Git results before retrying.

**Vocabulary.** Three kinds of fenced ownership, each with its own epoch counter:

- **supervisor lease** (`supervisor_*`): one `loop start` supervising a task;
- **lead lease** (`run_claim`): the lead epoch every lifecycle mutation must present;
- **job claims** (`job_*`): a worker's ownership of one item, with a job epoch.

`aidlc-kit loop leases` shows the supervisor epoch only when it differs from the lead epoch. A `FleetConflict` (for example `stale or expired lead claim`) is reported as `Fleet conflict: <explanation>. Inspect: node .agents/aidlc/scripts/loop-entry.mjs leases (<original message>)`. Local leases: [Troubleshooting](./troubleshooting.md#loop-leases-locks-and-claims).

**Roles.**

- Lead credential: advances lifecycle state only while holding the current task epoch. The small track (`task create --small`) is local-only: the CLI refuses it under fleet authority and the service rejects a lead write that creates or changes a task with a `track` other than `standard` (writing it without `track` is accepted).
- Worker credentials: claim, checkpoint, and report assigned jobs; never mutate lifecycle state or approve gates.
- Reviewer credential: reads pending gate snapshots and records a later explicit human approval against the snapshot and current revision.
- When the database, Git remote, or reviewer is unavailable, the run waits or fails closed; never a local fallback.

The remote lifecycle client needs `AIDLC_FLEET_URL` (full HTTPS `/mcp` URL), `AIDLC_FLEET_WORKSPACE`, and `AIDLC_FLEET_PROJECT_ROOT` (absolute); lead mutations also `AIDLC_FLEET_TOKEN` and the current `AIDLC_FLEET_LEAD_EPOCH` from its claim.

The client refuses to send a token over plain `http` to anything but loopback (`localhost`, `127.0.0.0/8`, `[::1]`): the error names the host and the fix. On a trusted network without TLS, set `AIDLC_FLEET_ALLOW_INSECURE_HTTP=1` in the environment of the process that runs the client. A response larger than 32 MiB is rejected, and a mutation that fails at transport level (connection error, timeout) is retried once with the same idempotency key.

### Create tasks and a feature manifest

Create task records before the manifest: claim a lead epoch, export it, create the task with the feature ID, release; repeat per task; then create and link the manifest:

```sh
node .agents/aidlc/scripts/remote-state.mjs run claim checkout-api
export AIDLC_FLEET_LEAD_EPOCH=<returned-epoch>
node .agents/aidlc/scripts/remote-state.mjs task create checkout-api --title "Checkout API" --feature checkout
node .agents/aidlc/scripts/remote-state.mjs run release checkout-api --epoch <returned-epoch>
# Repeat claim/create/release for checkout-ui and checkout-integration.
node .agents/aidlc/scripts/remote-state.mjs feature create checkout --branch feature/checkout --tasks checkout-api,checkout-ui,checkout-integration
node .agents/aidlc/scripts/remote-state.mjs feature link checkout checkout-integration --depends-on checkout-api,checkout-ui
node .agents/aidlc/scripts/remote-state.mjs feature ready checkout
```

Every manifest member must have a canonical task record with the matching feature ID; a partially created task stays fail-closed until the manifest is complete. The lead epoch is task-specific; refresh it after release or expiry.

### Approve gates as the reviewer

In a connected reviewer conversation with `AIDLC_FLEET_REVIEWER_TOKEN`, inspect the pending packet; only after the human approves it, run:

```sh
node .agents/aidlc/scripts/remote-state.mjs gate inbox
node .agents/aidlc/scripts/remote-state.mjs gate approve <task-id> --snapshot <snapshot-id> --source "<explicit user approval>"
```

- `gate approve` checks the snapshot is still current and uses the reviewer-only operation; at G2 it also verifies the snapshot's integration commit matches the live remote branch (protect that branch against writes outside the lead).
- `--source` is the review message as provenance; the token authenticates the client, and the operator is responsible for using the user's actual reply.

### Run the fleet processes

Run the packaged fleet process on the lead and each worker machine under a process supervisor, same `AIDLC_FLEET_URL` and workspace, own role token each. Environment variables: runbook [lead](./loop-runbook.md#step-2--set-lead-machine-environment) and [worker](./loop-runbook.md#step-4--run-a-worker-on-each-worker-machine) tables; `AIDLC_FLEET_AGENT` selects the lead provider for the direct runner (default `codex`; `aidlc-kit loop` sets it from `loop.lead.provider`) and is the per-worker fallback; `AIDLC_FLEET_WORKER_PROVIDERS` overrides it per worker. `job_schedule` accepts `codex`, `claude`, or `opencode`; worker containers run all three ([credentials](./configuration.md#provider-credentials-and-opencode)). The worker image (`AIDLC_WORKER_DOCKER_IMAGE`, else `loop.workerImage[provider]`, else the content-addressed default `aidlc-worker-<provider>:<12 hex>`) is resolved to its immutable `sha256:` id before any job runs.

```sh
node dist/services/aidlc-coordination/src/fleet-run.mjs feature <feature-id>
node dist/services/aidlc-coordination/src/fleet-run.mjs worker
# installed project: node .agents/aidlc-coordination/src/fleet-run.mjs …
```

- `coordinator <task-id>` runs one task; `--once` runs a bounded polling pass. Between passes the processes wait on `workspace_wait` for at most `AIDLC_FLEET_POLL_MS` and wake early on a change (see the [synchronization contract](#state-and-synchronization-contract)).
- Defaults: four worker jobs per feature, five-minute leases with one-minute heartbeat, 12 turns per phase or assignment, 10 minutes per turn, two consecutive stalls. Override: `AIDLC_FLEET_MAX_WORKERS`, `AIDLC_FLEET_LEASE_MS`, `AIDLC_FLEET_HEARTBEAT_MS`, `AIDLC_FLEET_MAX_TURNS`, `AIDLC_FLEET_TURN_TIMEOUT_MS`, `AIDLC_FLEET_MAX_STALL_TURNS`.
- Feature mode dispatches dependency-ready tasks in order from one integration checkout; independent items of the active task can run on several machines.
- The coordinator never dispatches two items whose owned paths overlap by path segment (`src` overlaps `src/a.ts`, not `srcx`); the later item waits. With `MCP_FLEET_ENABLED=1` the service also refuses to approve the Approve plan gate for such overlaps or unscoped open items (`PARTITION_OVERLAP`, `PARTITION_SCOPE`).
- After a lost worker report the lead checks remote Git state and stops for reconciliation if ambiguous. `AIDLC_FLEET_CODE_ONLY_RETRY=1` permits an automatic retry only after the prior turn's timeout window elapsed and Git confirms no branch was published.
- The coordinator and feature commands return at a human gate (feature mode dispatches no further tasks); restart after the reviewer acts.
- Command events and failure diagnostics report status and exit code, never command text or output. Worker progress observes file content changes as well as paths.

### Unattended operation with the loop daemon

`aidlc-kit loop start --mode fleet` on the lead machine replaces a hand-run supervisor: it runs each fleet loop-owned task until its next gate, releases the supervisor lease, and re-claims after reviewer approval. It takes `loop.limits` and `loop.pollMs` as defaults for the `AIDLC_FLEET_*` limits and never passes `AIDLC_FLEET_REVIEWER_TOKEN` to a lead or worker process. Steps: [loop runbook](./loop-runbook.md#fleet-multi-machine). On the lead machine the task's event history, run record, and intake files live under `.agents/data/tasks/<task-id>/runtime/` exactly as in local mode; worker machines write only `runtime/workers/` there. Claims are service-side, so no `assignments.json` exists in fleet mode.

## Shared coordination board

A small workspace-scoped Kanban board, separate from lifecycle state. Board tasks may link to an AI-DLC task ID or artifact, but board writes, comments, and claims cannot mutate lifecycle state, approve a gate, or rewrite project files.

- Bounded MCP tools: `board_get`, `board_apply`, `task_thread_get`, `task_comment_add`, `task_claim`, `coordination_events_since`.
- Status `backlog`, `ready`, `in_progress`, `blocked`, `done`, or `cancelled`, plus priority, labels, assignees, and renewable one-minute-to-one-hour claims.
- Mutations require an expected board revision (a non-negative integer; anything else is an invalid mutation precondition), idempotency key, actor ID, and role; a conflicting live claim is rejected. A stale revision returns the current snapshot (`workspace`, `revision`, `board`, `updatedAt`) in the conflict payload.
- Threads: short append-only comments with author type, optional mentions, and `question`, `status`, `handoff`, or `decision` intent; never credentials, hidden reasoning, chat, or gate approvals.
- `board_get` applies its `watch` filter and returns the cursor of the newest event, and the event feed includes `claim_expired` events, identically on SQLite and PostgreSQL. Clients poll compact cursor events, coalesce them, and read details only for assignment, mention, watched-task, explicit-user, or claim-expiry activity, always after a fresh revision check.

### `state_apply` contract

- Every write needs an `expectedRevision`, an `idempotencyKey`, and an absolute `clientProjectRoot`. The root only formats portable `nextActions` (absolute script paths, explicit `--root`); it grants no filesystem access or authority.
- `expectedRevision` must be a non-negative integer for `state_apply` (the gate tools report any other value as a revision conflict); a stale revision returns the current projection (`workspace`, `revision`, `state`, `index`, `updatedAt`) for pull/rebase; a retry with the same idempotency key returns the original committed result.
- Responses include `nextActions` for touched tasks, so remote callers follow the same item loop and stop classifications as the local CLI.
- SQLite uses an immediate transaction and busy timeout for writes; PostgreSQL locks the workspace row in a transaction. Read-only requests use a read transaction and do not take the SQLite write lock, except the first read of a workspace that does not exist yet, which creates it.

Lifecycle invariants are checked across the whole before/after snapshot, not only touched task IDs:

- Evidence is append-only: the prior evidence array must remain an exact structural prefix (field-wise; key order is free, record order is not).
- A validated `blocked_on_user` wait cannot be deleted; while a task waits, every non-evidence field (items, decisions, artifacts, …) is frozen.
- Leaving a wait requires, in the same mutation, one of: a passing approval for that exact gate; gate-bound cancellation evidence with a non-empty source; or a sourced closure/handoff record (`closed`/`superseded` with closure metadata, `paused` with handoff metadata). One compatibility recovery mirrors the local CLI: an invalid wait at the gateless wrap phase may return to `active` with no appended evidence; it is not a human approval.
- A snapshot that requests or holds `blocked_on_user` while shared predicates still require planning, items, verification, review, or an unexhausted repair bound is rejected.
- The `legacyG2Wait` repair-bound exemption marker is migration-owned: stamped only when upgrading a stored pre-v4 row; client mutations creating or changing it are rejected.

In default shared-token mode these guards keep history tamper-evident but do not authenticate approvals: `source` is client-supplied provenance. Fleet mode binds lead, worker, and reviewer credentials to server-side roles; only a reviewer credential can call the atomic gate approval tool. The service cannot inspect client artifacts: the lead runs local artifact checks before publishing a review snapshot; the service enforces structural gate readiness and snapshot revision at approval.

`work_item_request` is only a credential-free preflight for Jira, Trello, or GitHub Issues: it reports the required environment variable names and never returns a reusable token, Authorization header, or token-bearing URL. External updates are opt-in, outside the lifecycle transaction.

## Configuration and operations

In the service directory (`services/aidlc-coordination/`, or `.agents/aidlc-coordination/` in an installed project), `src/config.mjs` (`loadConfig`) is the only module that reads the service environment. It validates every setting once at start-up and reports all problems together, one per line, never printing a value; an empty variable counts as unset.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MCP_STATE_DATABASE` | `sqlite` | `sqlite` or `postgres`; any other value stops the service. |
| `MCP_STATE_SQLITE_PATH` | `./data/mcp-state.db` | SQLite database file (the image sets `/data/mcp-state.db`). |
| `MCP_STATE_POSTGRES_URL` | none | Required when `MCP_STATE_DATABASE=postgres`. |
| `MCP_POSTGRES_POOL_MAX` | `10` | PostgreSQL only: connections of the one pool the state, fleet and coordination repositories share. An integer from 1 to 1000. |
| `MCP_POSTGRES_STATEMENT_TIMEOUT_MS` | `30000` | PostgreSQL only: the server cancels any statement of the pool that runs longer, in milliseconds; `0` disables the timeout. An integer from 0 to 3600000. A statement cancelled by the timeout reaches the caller as `UNAVAILABLE` (see Errors). |
| `MCP_POSTGRES_ACQUIRE_TIMEOUT_MS` | `10000` | PostgreSQL only: how long a request waits for a free pooled connection, in milliseconds, before it is refused with `UNAVAILABLE`; `0` disables the timeout. An integer from 0 to 3600000. |
| `MCP_STATE_HOST`, `MCP_STATE_PORT` | `127.0.0.1`, `8787` | Bind address; the port is an integer from 0 to 65535 (`0` picks a free port). The image sets `0.0.0.0` and `8787`. |
| `MCP_STATE_AUTH_TOKEN` | none | Shared bearer token; required when binding beyond localhost without fleet mode. A token of any length keeps working, but one shorter than 24 characters (the fleet minimum) makes the service log one `single_token_short` warning at start-up (never the token); it is not refused. For rotation it may be a JSON array of tokens, for example `["<old>","<new>"]`; all of them authenticate as the same principal (`single`). A value that is not such an array is one token. |
| `MCP_STATE_MIGRATE_ON_START` | `1` | `1` applies pending migrations at start-up; `0` skips them and the service exits with `run npm run migrate` when the database is behind. Any other value stops the service. |
| `MCP_STATE_VERSION` | none | Version reported by the service; the Dockerfile sets it from the `APP_VERSION` build argument. |
| `MCP_FLEET_ENABLED`, `MCP_FLEET_LEAD_TOKEN`, `MCP_FLEET_REVIEWER_TOKEN`, `MCP_FLEET_WORKER_TOKENS` | disabled | Fleet mode (`MCP_FLEET_ENABLED=1`) needs distinct lead, reviewer, and worker credentials of at least 24 characters; `MCP_FLEET_WORKER_TOKENS` is a JSON object mapping worker ids to tokens. For rotation, `MCP_FLEET_LEAD_TOKEN` and `MCP_FLEET_REVIEWER_TOKEN` may each be a JSON array of tokens, and a worker (or named reviewer) value may be an array instead of a string; every token of a role maps to the same principal and must meet the same length and distinctness rules. |
| `MCP_FLEET_REVIEWER_TOKENS` | none | Optional named reviewers, additional to `MCP_FLEET_REVIEWER_TOKEN` (which keeps working and keeps the principal name `reviewer`): a JSON object mapping reviewer names to tokens, for example `{"qa":"<token>","security":"<token>"}`. Names must be valid ids and unique among all credentials; tokens follow the same length and distinctness rules. When only named reviewers are set, `MCP_FLEET_REVIEWER_TOKEN` may be omitted. Each name is that reviewer's principal for the workspace allowlist, the audit trail and approval evidence. |
| `MCP_ALLOWED_HOSTS` | none | Optional comma-separated `host` or `host:port` values the `Host` header of a request must match (IPv6 in brackets, for example `[::1]:8787`); a value without a port allows any port. Unset: the host check is exactly as before (only `localhost`, `127.0.0.1` and `[::1]` when bound to a loopback address, none otherwise). Behind a reverse proxy, set it to the public host name. A malformed list stops the service. |
| `MCP_RATE_LIMIT_PER_MINUTE` | `600` | Request budget per authenticated principal, as a token bucket (burst up to this value, refilled evenly over a minute); `0` disables it. A non-negative integer up to 1000000. |
| `MCP_METRICS_PUBLIC` | `0` | `1` lets `GET /metrics` be read without a credential (for a scraper that cannot send a bearer token on a network you trust); `0` requires the same bearer authentication as `/mcp`. Any other value stops the service. |
| `MCP_MAX_CONCURRENT_WAITS` | `16` | Concurrent `workspace_wait` calls per principal; `0` disables the cap. A non-negative integer up to 100000. |
| `MCP_IDEMPOTENCY_TTL_DAYS` | `7` | Days an idempotency row is kept before it is removed; `0` turns the cleanup off. A non-negative integer up to 3650; anything else stops the service. See [Idempotency keys and retention](#idempotency-keys-and-retention). |
| `MCP_WORKSPACE_ALLOWLIST` | none | Optional workspace allowlist per credential: a JSON object mapping a principal name to the array of workspace ids it may use, for example `{"lead":["shop","docs"],"reviewer":["shop"],"qa":["docs"],"w1":["shop"]}`. Principals are `lead`, `reviewer` (the single reviewer token), each name of `MCP_FLEET_REVIEWER_TOKENS`, and each worker id in fleet mode, or `single` (the shared token, or an unauthenticated local service) otherwise. Every principal of the mode needs an entry (use `[]` for none); an unknown name, a malformed value or an invalid workspace id stops the service with a message that never prints the value. |

**PostgreSQL connections.** The service opens one pool for the three repositories (`MCP_POSTGRES_POOL_MAX` connections in total, not per repository) and ends it once at shutdown, after the repositories are closed. A pooled connection is held only for the duration of one transaction: a pending `workspace_wait` holds none while it waits and re-reads only the revision column on each wake-up, and the change notifier is in-process, so there is no `LISTEN`/`NOTIFY` connection. `npm run migrate` and the migrations applied at start-up lift the statement timeout for the migration transaction, so a large index build is not cancelled. An error of an idle pooled connection (the database restarted, the network dropped) is logged as a `postgres_pool_error` line instead of ending the process, and `/readyz` answers `503` within 2 seconds when the repositories do not answer a ping (for example, when the pool is exhausted) instead of waiting for a connection. A repository constructed directly with a URL (as tests do) keeps its own private pool with the driver defaults. Migration 4 adds `(workspace, id)` indexes on `state_events` and `coordination_events` for the events-since-cursor reads; a plain `CREATE INDEX` blocks writes to those tables while it builds, which matters only for very large event tables.

**Errors.** A failed tool call is a tool error result with a JSON payload `{"code":...,"message":...}`. The service raises its own deliberate errors as typed errors (`ValidationError`, `ForbiddenError`, `NotFoundError`; the lifecycle core's rule violations are typed the same way where the service calls the core); they keep the exact message and the code `STATE_ERROR` that agents already see. Conflicts keep `REVISION_CONFLICT`, `COORDINATION_CONFLICT` and `FLEET_CONFLICT` with the current document. Any other failure (a database driver error, a `TypeError`, an I/O error, a bug) is unexpected: the agent gets only `{"code":"INTERNAL","message":"Internal error (request <id>)"}`, and the service logs the full error (name, message, stack) in the `tool_failed` entry with the same request id, so no SQL text, file path or stack fragment reaches a client. A PostgreSQL connection that is lost while a request uses it (for example its backend was terminated) fails that request as `INTERNAL`, with the driver error in the `tool_failed` log entry; the connection is discarded and the service keeps running. `UNAVAILABLE` (message `Service is busy; retry the request`) means the database could not take the request right now: no pooled connection within `MCP_POSTGRES_ACQUIRE_TIMEOUT_MS`, a statement cancelled by `MCP_POSTGRES_STATEMENT_TIMEOUT_MS` (SQLSTATE `57014`), a serialization failure (`40001`), a deadlock (`40P01`) or a lock that could not be had (`55P03`). The transaction was rolled back and nothing was applied, so the request may be repeated with the same idempotency key; the shipped client does so under the same bounded policy as `RATE_LIMITED` (below). `RATE_LIMITED` is described below.

**Request limits.** `POST /mcp` accepts JSON bodies up to `100kb` (the constant `JSON_BODY_LIMIT`). A request that fails before a tool runs gets a JSON-RPC error body instead of an HTML page: malformed JSON `400` (`-32700`), an oversized body `413` and an unsupported encoding `415` (`-32600`), a method other than `POST` on `/mcp` `405` with `Allow: POST`, a `Host` header outside `MCP_ALLOWED_HOSTS` `403`, any other unexpected failure `500` (`-32603`, `Internal error (request <id>)`, detail in the log).

**Rate limiting.** Every `POST /mcp` of an authenticated principal (the credential name; `single` for the shared token) spends one token per JSON-RPC message it carries (a batch of three costs three; a batch larger than the whole bucket is always refused) from an in-memory bucket of `MCP_RATE_LIMIT_PER_MINUTE` tokens that refills evenly over a minute; the bucket is per service process. A request over budget is refused: a single tool call gets the tool error `{"code":"RATE_LIMITED","message":"Rate limit exceeded; retry after <n> ms"}` (HTTP 200, so clients surface the `code`), any other body gets HTTP `429` with a JSON-RPC error of the same message; both carry a `Retry-After` header in seconds and a `rate_limited` log entry. A single `tools/call` of a lease renewal (`supervisor_heartbeat`, `run_heartbeat`, `job_heartbeat`) that is registered for the caller's mode and role is charged to a separate bucket ten times the size, so it is practically never refused (a refused renewal would end the holder's lease) while a flood of renewal-named calls is still bounded; a batch, an unknown tool name, a renewal in single-token mode and a renewal of another role are charged like any call. A `workspace_wait` beyond `MCP_MAX_CONCURRENT_WAITS` held by the same principal gets `RATE_LIMITED` (retry after 1000 ms); the slot is released when the wait completes, fails or the client disconnects. `/healthz` and `/readyz` are never limited, and unauthenticated requests are answered `401` before any limit. A refused request is never applied (the limiter answers before any tool runs). The shipped client (`mcp-client.mjs`) therefore waits and repeats a `RATE_LIMITED` or `UNAVAILABLE` tool error or an HTTP `429` transparently (a mutation always carries its idempotency key and a refused one was rolled back or never started, so repeating it applies it at most once): it waits the hint (`retry after <n> ms` in the message, else the `Retry-After` header, else 1000 ms; an `UNAVAILABLE` refusal carries no hint and waits 1000 ms) capped at 5000 ms, at most 3 retries, never beyond the call's own timeout, with identical arguments (the idempotency key is unchanged). After the last retry it reports the tool error as an error with `code` `RATE_LIMITED` and an HTTP `429` as `MCP HTTP 429: <body>`; neither is a transport failure. The loop heartbeat treats a `RATE_LIMITED` renewal as transient, like a transport failure. The defaults leave room for a lead and eight workers sharing one principal: heartbeats are about 1 request a minute each, a worker polling every 5 s about 12 a minute, and back-to-back 15 s `workspace_wait` calls about 4 a minute, in total well under 600; even polling every second (the minimum) stays near 600 only for nine processes on one shared token, so raise `MCP_RATE_LIMIT_PER_MINUTE` (or set `0`) when a deployment polls that fast.

**Tool contract.** `contract/tools.json` (in the service directory) is the machine-readable contract of the MCP tools, generated from the code: per tool its name, description, declared roles, availability (`single` for the single-token mode and `lead`, `worker`, `reviewer` for the fleet roles) and the input JSON schema exactly as `tools/list` publishes it. Regenerate it with `npm run contract` (`node scripts/generate-contract.mjs`; `--check` only compares); a test regenerates it in memory and fails with "run npm run contract" when the committed file is stale. The file carries `contractVersion`, which starts at `1` and is bumped by hand (`CONTRACT_VERSION` in `src/tools/service-info.mjs`) only when a tool is removed or when a tool's inputs or outputs change in a way that breaks an existing client; adding a tool, an optional input or an output field does not change it.

**`service_info`.** A tool every authenticated credential may call, in single-token and in fleet mode. It takes no arguments (so the workspace allowlist does not apply) and is rate limited like any call. It returns `{"contractVersion","serviceVersion","mode":"single"|"fleet","role","principal","schemaVersion","limits":{"rateLimitPerMinute","maxConcurrentWaits"}}`: `role` is `lead`, `worker` or `reviewer` in fleet mode and `null` in single-token mode, `principal` is the credential name (`single` for the shared token), and `schemaVersion` is the highest migration the database has applied. It reports no token, allowlist, host name or database setting.

**Metrics.** `GET /metrics` serves in-process counters in the Prometheus text format (`text/plain; version=0.0.4`), written by hand without a dependency: `aidlc_tool_calls_total{tool,outcome,role}`, the histogram `aidlc_tool_call_duration_seconds{tool,outcome,role}` (buckets 0.005 to 15 seconds and `+Inf`) and `aidlc_http_requests_total{class}` (`2xx`, `4xx`, ...). `outcome` is `ok`, the error `code` the caller saw (`STATE_ERROR`, `REVISION_CONFLICT`, `COORDINATION_CONFLICT`, `FLEET_CONFLICT`, `UNAVAILABLE`, `INTERNAL`) or `rate_limited`; `role` is `lead`, `worker`, `reviewer` or `single`. The labels are bounded on purpose: no workspace, task, credential name, token or request text is ever a label, and a tool name that is not a tool of the service is reported as `unknown`. A call the SDK refuses for invalid input never reaches a tool, so only the HTTP counter sees it. **Protection:** `/metrics` needs the same bearer authentication as `/mcp` (any valid credential, otherwise `401`) unless `MCP_METRICS_PUBLIC=1`, because the counts tell an observer which tools are used and how often; it is exempt from the rate limit, subject to the `Host` check, and the counters live in the process (they reset on restart and are per instance).

**Workspace access.** Without `MCP_WORKSPACE_ALLOWLIST` every valid credential may read and write every workspace, as before, and the service logs one `workspace_access_unrestricted` warning at start-up. With it, every tool that takes a `workspace` argument is checked once, in the tool registration wrapper, after the role check and before any repository access: a credential outside its list gets an error result of the same shape as a role denial, `{"code":"STATE_ERROR","message":"Workspace <id> is not allowed for this credential"}`. Tools without a `workspace` argument (`work_item_request`) are not affected.

**Audit trail.** Migration 2 (`audit-trail`) is additive: it adds nullable `principal` and `request_id` columns to `state_events` and creates the `fleet_events` table. Each committed state event records the authenticated principal (`single` for the shared token) and the request id; each committed fleet mutation (leases, jobs, features, reconciliation; not idempotent replays or failed calls) adds a `fleet_events` row with `tool`, `operation`, `principal`, `request_id`, `workspace`, `task_id` and `job_id` where present, the resulting fleet `revision` and `recorded_at`. Events written before the migration keep `NULL` in the new columns. These columns are not returned by `state_events_since`. The request id is the `x-request-id` header when it has the accepted shape (`[A-Za-z0-9._-]`, 1 to 64 characters), otherwise a generated UUID. The approver of a gate is recorded only here, in the `principal` of the `state_events` row of the approval; the approval evidence entry in the task state (`kind`, `gate`, `source`, `result`, `recordedAt`) carries no principal, so task state and gate snapshot digests are the same as before the audit trail existed.

**Migrations.** The schema is a list of versioned migrations (`src/store/migrations.mjs` in the service directory) recorded in the `schema_migrations` table. Migration 1 is the original schema, so an existing database is adopted without any data change. Run `npm run migrate` (`node src/migrate.mjs`) to apply pending migrations; it prints `{"applied":[<versions>]}`. It needs only the database settings (`MCP_STATE_DATABASE`, `MCP_STATE_SQLITE_PATH`, `MCP_STATE_POSTGRES_URL`) and neither reads nor checks host, port, auth token, or fleet settings. By default the service also applies them once at start-up.

**Idempotency keys and retention.** State, fleet and board mutations share one idempotency rule. The service looks a key up only after it holds the write lock of the store (the workspace row), so two identical requests that arrive at the same time are serialised: the first applies, the second returns its stored result. A stored key is bound to the principal that used it and to a digest of the request (the command and its payload; for `state_apply` and the gate tools also the expected revision). A replay with the same key returns the stored result only when both match. A key reused with another principal or payload is refused instead of silently returning the first result: `state_apply` and the gate tools keep `idempotency payload or principal mismatch`, fleet mutations keep `idempotency payload mismatch`, and board mutations answer `Idempotency key was already used with a different request`. Keys stored before migration 3 have no recorded principal or digest and replay exactly as before.

Migration 3 (`idempotency-binding-and-retention`) is additive: it adds the nullable `principal`, `payload_digest` and `created_at` columns (epoch milliseconds) and a `created_at` index to `state_idempotency`, `fleet_idempotency` and `coordination_idempotency`, and stamps the rows that already exist with the migration time. Only idempotency rows older than `MCP_IDEMPOTENCY_TTL_DAYS` (default 7) are removed, so rows from before the upgrade live at least that long after it. `state_events`, the fleet audit events and the gate snapshots are never removed: they are the audit trail. The cleanup has no timer: after a write has committed, at most once an hour per service process and repository, it deletes expired rows in batches of 500 (oldest `created_at` first; a row without `created_at` is never deleted), each batch in a transaction of its own, until fewer than a batch remains or 200 ms are used; while a backlog remains, the next write continues instead of waiting an hour. A state key also drops its legacy `state_request_fingerprints` row in the same statement. One purge runs at a time per process. It never runs on a read, and it can neither roll back nor fail the write: the cleanup starts after the write has been answered (and `workspace_wait` waiters woken), so a slow or blocked cleanup never delays the response of the write that started it. The request after it can wait for the pass: on SQLite, which has one connection, up to about 200 ms per pass while a backlog drains, and on PostgreSQL only when the pool has no free connection. A purge failure is logged once per failed pass (`idempotency_purge_failed`), ignored, and followed by a back-off of at least a minute (counted from the write that started the failed pass) before the next pass. Closing the service starts no new pass and waits up to 2 s for a running one; on PostgreSQL a pass that is still blocked after that holds its connection, so shutdown can end with `shutdown_timeout` and exit code 1 although every write was committed and answered. On PostgreSQL several service processes purge disjoint batches (`FOR UPDATE SKIP LOCKED`). A replay of a key that was already removed is applied as a new request; that is safe because every mutation still carries `expectedRevision`: a request that already committed has moved the revision, so the late replay gets the revision conflict instead of applying twice.

**Lease renewals and revisions.** `supervisor_heartbeat`, `run_heartbeat`, `job_heartbeat` and `job_checkpoint` are checked against the lease they renew (actor, epoch, owner token and expiry, evaluated against the record under the write lock), not against the document revision, so unrelated fleet writes cannot make them fail. A renewal with a valid lease and a stale `expectedRevision` succeeds and returns the new current revision. A renewal with a wrong or expired lease fails as it always did (with a stale revision, as `fleet revision conflict`). Every other fleet command, including `run_release`, `job_report` and `job_abandon`, still needs the current `expectedRevision`.


**Shutdown.** The first `SIGINT` or `SIGTERM` stops accepting connections, waits for in-flight requests, closes the repositories, and exits `0`. The process exits non-zero if that takes longer than 10 s, and a second signal exits immediately.

**Health and logging.**

- `GET /healthz`: unauthenticated liveness, static `200 {"ok":true}`; reads no state, version, or workspace data; registered before the auth middleware; used by the container `HEALTHCHECK` and compose healthchecks.
- `GET /readyz`: unauthenticated readiness; `200 {"ready":true}` when every configured repository answers, otherwise `503 {"ready":false}`.
- `GET /metrics`: Prometheus metrics, authenticated like `/mcp` unless `MCP_METRICS_PUBLIC=1` (see Metrics above).
- Each request logs one structured JSON line to stderr through the service logger: `{"ts":...,"level":"info","event":"http_request","method":...,"path":...,"status":...,"tool":...,"principal":...,"requestId":...,"ms":...}` (`tool` is the name of the called MCP tool, taken from the already parsed JSON-RPC body, and `principal` is omitted when the request was not authenticated; `ms` is the duration). Never headers, bodies, arguments, or tokens.
- A failed tool call logs one JSON line to stderr with `level`, `event`, `tool`, `code`, `message` (truncated), and `requestId` when the request supplied one; never arguments or state.
- Lifecycle messages (`migrations_applied`, `shutdown_started`, `shutdown_complete`, `shutdown_timeout`, `shutdown_forced`, `shutdown_failed`) are JSON lines on stderr.

**Image.**

- Two stages on the same base, `ARG NODE_IMAGE` (default `node:24-bookworm-slim` pinned by digest; override with `--build-arg NODE_IMAGE=…`), matching the `better-sqlite3` ABI. Non-root `node` user; `ARG APP_VERSION` is stamped into the image label and `MCP_STATE_VERSION`.
- Entry point `node src/main.mjs` (`node src/server.mjs` still starts the service by delegating to it). `HEALTHCHECK` against `/healthz` on `MCP_STATE_PORT`; the compose `aidlc-coordination` and `fleet-coordination` services define matching healthchecks. `.dockerignore` keeps `node_modules`, tests, `.env*`, and database files out of the build context.
- `compose.yaml` services: `aidlc-coordination` (SQLite), `postgres` (profiles `postgres` and `fleet`), and under the `fleet` profile `migrate-fleet` and `fleet-coordination`. `migrate` and `migrate-fleet` run `node src/migrate.mjs` once and the app waits for them.

## Upgrading

Read this before you start a new service version on a database that an older version has used.

- **Migrations 2 to 4 are applied automatically at start-up** (audit trail columns and tables, idempotency binding and retention, event cursor indexes), unless `MCP_STATE_MIGRATE_ON_START=0`: then the service refuses to start while the database is behind, and you run `npm run migrate` yourself first.
- **SQLite: do not run an older service version on a database after migration 3.** The older code inserts idempotency rows without naming columns, so after migration 3 every fleet and board mutation it attempts fails (`table fleet_idempotency has 6 columns but 3 values were supplied`); only its state writes still work, and those are not bound to a caller and never expire. In fleet mode even that is limited: an older version can write state only under a lease that already exists, because claiming a new lease is a fleet write and fails. A SQLite file has a single writer lock, so old and new processes cannot share it in a rolling upgrade anyway. Stop every old process (and any old `migrate` job) before you start the new one, and to roll the code back restore the database backup you took before the upgrade; rolling the code back alone leaves a database the older version must not write to.
- **PostgreSQL: old and new versions can run side by side during a rolling upgrade**, but the migration takes exclusive locks and rewrites the idempotency rows (seconds on large tables; migration 4 builds two indexes with plain `CREATE INDEX`, which blocks writes to `state_events` and `coordination_events` while it builds). Run `npm run migrate` in a quiet window, before you roll out the new version, rather than letting the first new instance migrate at start-up. The migration sets a 10 second `lock_timeout` inside its transaction: when a long-running transaction holds a conflicting lock it fails fast with `migration could not take its database locks within 10 s ...`, changes nothing, and you retry later; it never queues behind that transaction and blocks every reader behind itself.
- **Idempotency keys written by the new version cannot be replayed through an old one, and an old version never applies them as a new request.** The old code does not understand a key stored with a principal and payload digest, and it answers a replay of it as follows (measured on both backends): `state_apply` in fleet mode fails with `STATE_ERROR` `legacy idempotency key cannot be reused by authenticated fleet`; `state_apply` in single-token mode and `board_apply` return the stored result; a fleet mutation such as `run_claim` fails with `FLEET_CONFLICT` `idempotency payload mismatch`. A client that retries a request across the upgrade should expect one of these, never a second application. On PostgreSQL, rows an old version writes after migration 3 have a `NULL` `created_at` and are never removed by the retention cleanup.
- Take a backup (SQLite: copy the database file while the service is stopped; PostgreSQL: `pg_dump`) before every upgrade that applies a migration.

## Related

- [Loop setup runbook](./loop-runbook.md#fleet-multi-machine) — step-by-step fleet loop setup.
- [Configuration](./configuration.md) — the `mcp` and `loop` config blocks.
- [Command reference](./command-reference.md) — `mcp setup`, `loop`, and environment variables.
- [Troubleshooting](./troubleshooting.md#loop-leases-locks-and-claims) — leases, claims, and fleet conflicts.
