import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CoordinationConflict, PostgresCoordinationRepository, SqliteCoordinationRepository } from "../src/coordination.mjs";
import { FleetConflict, PostgresFleetRepository, SqliteFleetRepository, applyFleetCommand } from "../src/fleet.mjs";
import { PostgresStateRepository, RevisionConflict, SqliteStateRepository } from "../src/repository.mjs";
import { migrated } from "./migrated.mjs";

/** PostgreSQL SQLSTATE for a missing relation. */
const UNDEFINED_TABLE = "42P01";

const ROOT = "/workspace/project";
const SHA = "a".repeat(40);
const POSTGRES_URL = process.env.TEST_POSTGRES_URL;
const artifacts = (id) => ({
  intent: `.agents/data/tasks/${id}/intent.md`,
  design: `.agents/data/tasks/${id}/design.md`,
  workplan: `.agents/data/tasks/${id}/workplan.md`,
});
const taskFixture = (id, overrides = {}) => ({
  id,
  title: `Task ${id}`,
  type: "infra",
  phase: "clarify",
  gate: "G0_confirm",
  status: "blocked_on_user",
  language: "en",
  risk: "normal",
  areas: ["root"],
  branch: "-",
  artifacts: artifacts(id),
  decisions: [],
  tasks: [],
  evidence: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});
const upsert = (id, overrides) => ({ type: "upsertTask", taskId: id, task: taskFixture(id, overrides) });

/** One harness per backend: opens the three repositories on one database and knows how to insert a raw board event. */
const BACKENDS = [
  {
    name: "sqlite",
    async open() {
      const dir = mkdtempSync(join(tmpdir(), "aidlc-contract-"));
      const file = join(dir, "state.db");
      const repos = { state: await migrated(new SqliteStateRepository(file)), fleet: await migrated(new SqliteFleetRepository(file)), board: await migrated(new SqliteCoordinationRepository(file)) };
      return {
        ...repos,
        workspace: `test-${randomUUID()}`,
        rawBoardEvent: async (workspace, event) =>
          repos.board.db
            .prepare("INSERT INTO coordination_events (workspace, task_id, type, revision, actor, digest, recorded_at) VALUES (?,?,?,?,?,?,?)")
            .run(workspace, event.taskId, event.type, event.revision, event.actor, event.digest, "2026-01-01T00:00:00.000Z"),
        ensureFleet: (ws) => repos.fleet.withTransaction((tx) => tx.ensureFleet(ws, { fleet: noClaim, updatedAt: new Date().toISOString() })),
        rows: async (sql) => repos.state.db.prepare(sql).all(),
        setFleet: async (ws, value) => repos.fleet.db.prepare("UPDATE fleet_workspaces SET fleet=? WHERE workspace=?").run(JSON.stringify(value), ws),
        async close() {
          repos.state.close();
          repos.fleet.close();
          repos.board.close();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
];
if (POSTGRES_URL) {
  BACKENDS.push({
    name: "postgres",
    async open() {
      const repos = {
        state: await migrated(new PostgresStateRepository(POSTGRES_URL)),
        fleet: await migrated(new PostgresFleetRepository(POSTGRES_URL)),
        board: await migrated(new PostgresCoordinationRepository(POSTGRES_URL)),
      };
      const workspace = `test-${randomUUID()}`;
      return {
        ...repos,
        workspace,
        rawBoardEvent: (ws, event) =>
          repos.board.pool.query("INSERT INTO coordination_events (workspace,task_id,type,revision,actor,digest,recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
            ws,
            event.taskId,
            event.type,
            event.revision,
            event.actor,
            event.digest,
            "2026-01-01T00:00:00.000Z",
          ]),
        ensureFleet: (ws) => repos.fleet.withTransaction((tx) => tx.ensureFleet(ws, { fleet: noClaim, updatedAt: new Date().toISOString() })),
        rows: async (sql) => (await repos.state.pool.query(sql)).rows,
        setFleet: (ws, value) => repos.fleet.pool.query("UPDATE fleet_workspaces SET fleet=$1 WHERE workspace=$2", [value, ws]),
        async close() {
          const tables = [
            ["state_gate_checkpoints", repos.state],
            ["state_gate_snapshots", repos.state],
            ["state_events", repos.state],
            ["state_idempotency", repos.state],
            ["state_request_fingerprints", repos.state],
            ["state_workspaces", repos.state],
            ["fleet_events", repos.fleet],
            ["fleet_git_operations", repos.fleet],
            ["fleet_idempotency", repos.fleet],
            ["fleet_workspaces", repos.fleet],
            ["coordination_events", repos.board],
            ["coordination_idempotency", repos.board],
            ["coordination_workspaces", repos.board],
          ];
          for (const [table, repo] of tables) {
            // A scenario that never used a repository leaves its tables uncreated on a fresh database.
            await repo.pool.query(`DELETE FROM ${table} WHERE workspace LIKE $1`, [`${workspace}%`]).catch((error) => {
              if (error?.code !== UNDEFINED_TABLE) throw error;
            });
          }
          await Promise.all(Object.values(repos).map((repo) => repo.close()));
        },
      };
    },
  });
}

const scenario = (name, optionsOrRun, maybeRun) => {
  const [options, run] = maybeRun ? [optionsOrRun, maybeRun] : [{}, optionsOrRun];
  for (const backend of BACKENDS) {
    test(`[${backend.name}] ${name}`, options, async () => {
      const harness = await backend.open();
      try {
        await run(harness);
      } finally {
        await harness.close();
      }
    });
  }
};

scenario("state apply: compare-and-swap conflict, idempotent replay and event feed", async ({ state, workspace }) => {
  const initial = await state.get(workspace);
  assert.equal(initial.revision, 0);
  const first = await state.apply(workspace, 0, "k1", upsert("T1", { status: "active" }), ROOT);
  assert.equal(first.revision, 1);
  assert.deepEqual(first.index.taskIds, ["T1"]);
  assert.equal(first.nextActions.T1.classification, "run_phase");
  const replay = await state.apply(workspace, 0, "k1", upsert("T1", { status: "active", title: "ignored" }), ROOT);
  assert.deepEqual(replay, first);
  await assert.rejects(() => state.apply(workspace, 0, "k2", upsert("T2", { status: "active" }), ROOT), RevisionConflict);
  const second = await state.apply(workspace, 1, "k3", upsert("T2", { status: "active" }), ROOT);
  assert.equal(second.revision, 2);
  const events = await state.eventsSince(workspace, 0);
  assert.deepEqual(
    events.map((event) => [event.revision, event.command.taskId]),
    [
      [1, "T1"],
      [2, "T2"],
    ],
  );
  assert.ok(events.every((event) => typeof event.cursor === "number"));
  assert.deepEqual(await state.eventsSince(workspace, events[0].cursor), [events[1]]);
  const view = await state.get(workspace);
  assert.equal(view.revision, 2);
  assert.deepEqual(view.state.tasks.T1.id, "T1");
});

scenario("gate snapshot, then approve with a checkpoint", async ({ state, workspace }) => {
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  const snapshot = await state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent", checkpoint: true });
  assert.deepEqual(await state.putGateSnapshot({ workspace, expectedRevision: 0, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Changed retry" }), snapshot);
  const inbox = await state.gateInbox(workspace);
  assert.deepEqual(
    inbox.map((item) => [item.id, item.taskId, item.currentRevision]),
    [[snapshot.id, "T1", 1]],
  );
  const pending = await state.gateCheckpoint(workspace, "T1");
  assert.equal(pending.snapshotId, snapshot.id);
  assert.equal(pending.status, "pending");
  assert.equal(pending.approvalRevision, null);
  await assert.rejects(() => state.approveGate({ workspace, expectedRevision: 0, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: ROOT }), RevisionConflict);
  const approved = await state.approveGate({ workspace, expectedRevision: 1, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: ROOT });
  assert.equal(approved.revision, 2);
  assert.equal(approved.state.tasks.T1.phase, "plan");
  assert.deepEqual(await state.approveGate({ workspace, expectedRevision: 1, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: ROOT }), approved);
  const checkpoint = await state.gateCheckpoint(workspace, "T1");
  assert.equal(checkpoint.status, "approved");
  assert.equal(checkpoint.approvalRevision, 2);
  assert.deepEqual(await state.gateInbox(workspace), []);
  assert.equal(await state.gateCheckpoint(workspace, "missing"), null);
});

scenario("gate snapshot, then reject with feedback", async ({ state, workspace }) => {
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  const snapshot = await state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent", checkpoint: true });
  const rejected = await state.rejectGate(workspace, 1, "reject", "T1", snapshot.id, "needs changes", ROOT);
  assert.equal(rejected.revision, 2);
  assert.notEqual(rejected.state.tasks.T1.status, "blocked_on_user");
  assert.deepEqual(await state.rejectGate(workspace, 1, "reject", "T1", snapshot.id, "needs changes", ROOT), rejected);
  assert.equal((await state.gateCheckpoint(workspace, "T1")).status, "rejected");
  const events = await state.eventsSince(workspace, 0);
  assert.equal(events.at(-1).command.type, "gate_reject");
});

scenario("fleet claim, heartbeat, job report, lease expiry and takeover", async ({ fleet, workspace }) => {
  const claim = await fleet.apply(workspace, 0, "claim", "lead", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 });
  assert.equal(claim.fleet.leads.T1.epoch, 1);
  assert.deepEqual(await fleet.apply(workspace, 0, "claim", "lead", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 }), claim);
  await assert.rejects(() => fleet.apply(workspace, 1, "rival", "other", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 }), FleetConflict);
  const beat = await fleet.apply(workspace, 1, "beat", "lead", "lead", { type: "run_heartbeat", taskId: "T1", epoch: 1, leaseMs: 120000 });
  assert.ok(Date.parse(beat.fleet.leads.T1.expiresAt) > Date.parse(claim.fleet.leads.T1.expiresAt));
  const schedule = { type: "job_schedule", jobId: "J1", taskId: "T1", itemId: "I1", workerId: "w1", agent: "codex", attempt: 1, leadEpoch: 1 };
  await fleet.apply(workspace, 2, "schedule", "lead", "lead", { ...schedule, ownedPaths: ["src/a.ts"], baseCommit: SHA, branch: "worker/J1" });
  await fleet.apply(workspace, 3, "job-claim", "w1", "worker", { type: "job_claim", jobId: "J1", leaseMs: 60000 });
  const report = { type: "job_report", jobId: "J1", epoch: 1, commitSha: SHA, changedPaths: ["src/a.ts"] };
  const reported = await fleet.apply(workspace, 4, "job-report", "w1", "worker", report);
  assert.equal(reported.fleet.jobs.J1.state, "reported");
  await fleet.apply(workspace, 5, "release", "lead", "lead", { type: "run_release", taskId: "T1", epoch: 1 });
  const takeover = await fleet.apply(workspace, 6, "takeover", "lead", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 });
  assert.equal(takeover.fleet.leads.T1.epoch, 2);
  assert.equal(takeover.fleet.jobs.J1.state, "uncertain");
  await assert.rejects(() => fleet.apply(workspace, 7, "late", "w1", "worker", report), /stale or expired job claim/);
  const view = await fleet.get(workspace);
  assert.equal(view.revision, 7);
  assert.equal(view.workspace, workspace);
});

scenario("audit: state events and fleet events record the principal and the request id on every backend", async ({ state, fleet, workspace, rows }) => {
  await state.apply(workspace, 0, "a1", upsert("T1", { status: "active" }), ROOT, undefined, undefined, "lead", { principal: "lead", requestId: "req-state" });
  await state.apply(workspace, 1, "a2", upsert("T2", { status: "active" }), ROOT);
  const claim = { type: "supervisor_claim", taskId: "T1", leaseMs: 60000, ownerToken: "s".repeat(64) };
  const audit = { tool: "supervisor_claim", principal: "lead", requestId: "req-fleet" };
  await fleet.apply(workspace, 0, "f1", "lead", "lead", claim, audit);
  await fleet.apply(workspace, 0, "f1", "lead", "lead", claim, { ...audit, requestId: "req-replay" });
  assert.deepEqual(await rows(`SELECT principal, request_id FROM state_events WHERE workspace = '${workspace}' ORDER BY id`), [
    { principal: "lead", request_id: "req-state" },
    { principal: null, request_id: null },
  ]);
  assert.deepEqual(await rows(`SELECT tool, operation, principal, request_id, task_id, job_id FROM fleet_events WHERE workspace = '${workspace}'`), [
    { tool: "supervisor_claim", operation: "supervisor_claim", principal: "lead", request_id: "req-fleet", task_id: "T1", job_id: null },
  ]);
  assert.deepEqual((await state.eventsSince(workspace, 0)).map((event) => Object.keys(event)), [
    ["cursor", "revision", "command", "recordedAt"],
    ["cursor", "revision", "command", "recordedAt"],
  ]);
});

scenario("fleet Git operation intents are durable, fenced and completed by the callback", async ({ fleet, workspace, setFleet, ensureFleet }) => {
  const supervisorToken = "s".repeat(64);
  const leadToken = "l".repeat(64);
  await ensureFleet(workspace);
  let record = { schemaVersion: 1, features: {}, leads: {}, supervisors: {}, jobs: {} };
  record = applyFleetCommand(record, { type: "supervisor_claim", taskId: "T1", leaseMs: 60000, ownerToken: supervisorToken }, "lead", "lead");
  const run = { type: "run_claim", taskId: "T1", leaseMs: 60000, ownerToken: leadToken, supervisorEpoch: 1, supervisorOwnerToken: supervisorToken };
  record = applyFleetCommand(record, run, "lead", "lead");
  await setFleet(workspace, record);
  const fence = { workspace, taskId: "T1", epoch: 1, ownerToken: leadToken };
  const intent = { ...fence, operationId: "op-1", ref: "refs/heads/x", oldOid: SHA, newOid: "b".repeat(40) };
  assert.equal(await fleet.getGitOperation({ workspace, operationId: "op-1" }), null);
  assert.deepEqual(await fleet.prepareGitOperation(intent), { status: "pending" });
  assert.deepEqual(await fleet.prepareGitOperation(intent), { status: "pending" });
  await assert.rejects(() => fleet.prepareGitOperation({ ...intent, newOid: "c".repeat(40) }), /intent/);
  await assert.rejects(() => fleet.prepareGitOperation({ ...intent, ownerToken: "x".repeat(64) }), /stale or expired lead/);
  await assert.rejects(() => fleet.withGitFence({ ...fence, operationId: "op-1" }, async () => "never completed"), /did not complete operation/);
  assert.equal((await fleet.getGitOperation({ workspace, operationId: "op-1" })).status, "pending");
  const result = await fleet.withGitFence({ ...fence, operationId: "op-1" }, async ({ record, assertValid, complete }) => {
    assert.equal(record.ref, "refs/heads/x");
    await assertValid();
    await complete();
    return "done";
  });
  assert.equal(result, "done");
  assert.equal((await fleet.getGitOperation({ workspace, operationId: "op-1" })).status, "complete");
});

scenario("board apply and get with the watch filter and cursor", async ({ board, workspace }) => {
  const empty = await board.get(workspace);
  assert.equal(empty.revision, 0);
  assert.equal(empty.cursor, 0);
  const task = (id) => ({ type: "upsert_task", task: { id, title: id, status: "ready", assignees: ["agent-a"] } });
  const k1 = await board.apply(workspace, 0, "b1", "human", "writer", task("K1"));
  const replay = await board.apply(workspace, 0, "b1", "human", "writer", task("K1"));
  assert.deepEqual(JSON.parse(JSON.stringify(replay)), JSON.parse(JSON.stringify(k1)));
  await assert.rejects(() => board.apply(workspace, 0, "b1", "human", "writer", task("ignored")), /^ValidationError: Idempotency key was already used with a different request$/);
  await assert.rejects(() => board.apply(workspace, 0, "b1", "someone-else", "writer", task("K1")), /Idempotency key was already used with a different request/);
  await assert.rejects(() => board.apply(workspace, 0, "stale", "human", "writer", task("K2")), CoordinationConflict);
  await board.apply(workspace, 1, "b2", "human", "writer", task("K2"));
  const comment = { type: "add_comment", taskId: "K1", authorType: "agent", intent: "status", mentions: ["human"], body: "Hi." };
  await board.apply(workspace, 2, "b3", "agent-a", "commenter", comment);
  const all = await board.get(workspace);
  assert.deepEqual(all.board.tasks.map((item) => item.id).sort(), ["K1", "K2"]);
  const feed = await board.eventsSince(workspace, 0);
  assert.equal(feed.length, 3);
  assert.equal(all.cursor, feed.at(-1).cursor);
  assert.equal(all.revision, 3);
  const watched = await board.get(workspace, { watch: ["K2"] });
  assert.deepEqual(watched.board.tasks.map((item) => item.id), ["K2"]);
  assert.equal(watched.cursor, feed.at(-1).cursor);
  assert.deepEqual((await board.get(workspace, { assignee: "nobody" })).board.tasks, []);
  assert.equal((await board.get(workspace, { limit: 1 })).board.tasks.length, 1);
  const thread = await board.thread(workspace, "K1");
  assert.deepEqual(thread.comments.map((item) => item.body), ["Hi."]);
  assert.equal(thread.revision, 3);
  await assert.rejects(() => board.thread(workspace, "nope"), /task not found/);
});

scenario("board events filtered by actor keep mentions and claim expiries", async ({ board, workspace, rawBoardEvent }) => {
  await board.apply(workspace, 0, "b1", "human", "writer", { type: "upsert_task", task: { id: "K1", title: "K1", status: "ready" } });
  const comment = { type: "add_comment", taskId: "K1", authorType: "agent", intent: "status", mentions: ["human"], body: "Hi." };
  await board.apply(workspace, 1, "b2", "agent-a", "commenter", comment);
  await rawBoardEvent(workspace, { taskId: "K1", type: "claim_expired", revision: 2, actor: "system", digest: "claim_expired:K1:2" });
  await rawBoardEvent(workspace, { taskId: "K1", type: "comment", revision: 3, actor: "someone-else", digest: "comment:K1:3" });
  const mine = await board.eventsSince(workspace, 0, { actor: "agent-a" });
  assert.deepEqual(mine.map((event) => event.type), ["mention", "claim_expired"]);
  const everything = await board.eventsSince(workspace, 0);
  assert.equal(everything.length, 4);
  assert.ok(everything.every((event) => typeof event.cursor === "number" && typeof event.revision === "number"));
  assert.deepEqual(await board.eventsSince(workspace, everything[2].cursor), [everything[3]]);
});

scenario("state get returns the snapshot shape: workspace, revision, state, index and updatedAt only", async ({ state, workspace }) => {
  const SNAPSHOT_KEYS = ["index", "revision", "state", "updatedAt", "workspace"];
  const fresh = await state.get(workspace);
  assert.deepEqual(Object.keys(fresh).sort(), SNAPSHOT_KEYS);
  assert.equal(typeof fresh.updatedAt, "string");
  await state.apply(workspace, 0, "shape", upsert("T1", { status: "active" }), ROOT);
  const view = await state.get(workspace);
  assert.deepEqual(Object.keys(view).sort(), SNAPSHOT_KEYS);
  assert.equal(view.workspace, workspace);
  assert.equal(view.revision, 1);
  assert.deepEqual(view.index.taskIds, ["T1"]);
  assert.ok(Number.isFinite(Date.parse(view.updatedAt)));
});

scenario("board revision conflict carries the full current snapshot including updatedAt", async ({ board, workspace }) => {
  const CONFLICT_KEYS = ["board", "revision", "updatedAt", "workspace"];
  const task = (id) => ({ type: "upsert_task", task: { id, title: id, status: "ready", assignees: ["agent-a"] } });
  await board.apply(workspace, 0, "c1", "human", "writer", task("K1"));
  const stored = await board.get(workspace);
  const error = await board.apply(workspace, 0, "c2", "human", "writer", task("K2")).then(
    () => assert.fail("expected a revision conflict"),
    (caught) => caught,
  );
  assert.ok(error instanceof CoordinationConflict);
  assert.deepEqual(Object.keys(error.current).sort(), CONFLICT_KEYS);
  assert.equal(error.current.workspace, workspace);
  assert.equal(error.current.revision, 1);
  assert.equal(error.current.updatedAt, stored.updatedAt);
  assert.ok(Object.hasOwn(error.current.board.tasks, "K1"));
});

const INVALID_REVISIONS = [
  ["a negative number", -1],
  ["a non-integer", 1.5],
  ["a string", "1"],
];
const STATE_REVISION_ERROR = /expectedRevision must be a non-negative integer/;
const FLEET_PRECONDITION_ERROR = /invalid fleet mutation precondition/;
const BOARD_PRECONDITION_ERROR_TEXT = /invalid coordination mutation precondition/;

scenario("an invalid expectedRevision is one precondition error on state apply, fleet apply and board apply", async ({ state, fleet, board, workspace }) => {
  for (const [label, revision] of INVALID_REVISIONS) {
    await assert.rejects(() => state.apply(workspace, revision, `s-${label}`, upsert("T1"), ROOT), STATE_REVISION_ERROR, `state apply: ${label}`);
    await assert.rejects(
      () => fleet.apply(workspace, revision, `f-${label}`, "lead", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 }),
      FLEET_PRECONDITION_ERROR,
      `fleet apply: ${label}`,
    );
    await assert.rejects(
      () => board.apply(workspace, revision, `b-${label}`, "human", "writer", { type: "upsert_task", task: { id: "K1", title: "K1", status: "ready" } }),
      BOARD_PRECONDITION_ERROR_TEXT,
      `board apply: ${label}`,
    );
  }
});

scenario("gate snapshot, approve and reject treat an invalid expectedRevision as a revision conflict", async ({ state, workspace }) => {
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  const snapshot = await state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent" });
  for (const [label, revision] of INVALID_REVISIONS) {
    await assert.rejects(() => state.putGateSnapshot({ workspace, expectedRevision: revision, idempotencyKey: `snap-${label}`, taskId: "T1", gate: "G0_confirm", reviewText: "Review" }), RevisionConflict, `snapshot: ${label}`);
    await assert.rejects(() => state.approveGate({ workspace, expectedRevision: revision, idempotencyKey: `ok-${label}`, taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: ROOT }), RevisionConflict, `approve: ${label}`);
    await assert.rejects(() => state.rejectGate(workspace, revision, `no-${label}`, "T1", snapshot.id, "why", ROOT), RevisionConflict, `reject: ${label}`);
  }
});

scenario("an expired lead lease is refused and a live one accepted by fence and lease checks, without faking the clock", async ({ state, fleet, workspace, setFleet, ensureFleet }) => {
  const HOUR_MS = 3600000;
  await ensureFleet(workspace);
  const claimed = applyFleetCommand({ schemaVersion: 1, features: {}, leads: {}, supervisors: {}, jobs: {} }, { type: "run_claim", taskId: "T1", leaseMs: 60000 }, "lead", "lead");
  const withExpiry = (offsetMs) => ({ ...claimed, leads: { T1: { ...claimed.leads.T1, expiresAt: new Date(Date.now() + offsetMs).toISOString() } } });
  await setFleet(workspace, withExpiry(HOUR_MS));
  const live = await state.apply(workspace, 0, "fenced-live", upsert("T1", { status: "active" }), ROOT, 1);
  assert.equal(live.revision, 1);
  const beat = { type: "run_heartbeat", taskId: "T1", epoch: 1, leaseMs: 60000 };
  assert.equal((await fleet.apply(workspace, 0, "beat-live", "lead", "lead", beat)).revision, 1);
  await setFleet(workspace, { ...withExpiry(-HOUR_MS) });
  await assert.rejects(() => state.apply(workspace, 1, "fenced-expired", upsert("T2", { status: "active" }), ROOT, 1), /stale or expired lead epoch/);
  await assert.rejects(() => fleet.apply(workspace, 1, "beat-expired", "lead", "lead", beat), /stale or expired lead claim/);
});

/* ---------------------------------------------------------------------------------------------------------------------
 * Parity sweep: every public method of the three repositories runs one scripted scenario on every backend; the outcomes
 * (results and errors, with timestamps, uuids, sha-256 digests and ids derived from them, cursors and the workspace name replaced by placeholders) must be equal.
 * ------------------------------------------------------------------------------------------------------------------- */
const TIMESTAMP_PATTERN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const DIGEST_PATTERN = /\b[0-9a-f]{64}\b/g;
const CURSOR_KEYS = new Set(["cursor"]);
const CURSOR_PLACEHOLDER = "<cursor>";
const SKIP_REASON_NO_SECOND_BACKEND = "cross-backend comparison needs TEST_POSTGRES_URL (only SQLite is available: the scenario still ran above)";
const SCENARIO_FAILED = "scenario step threw outside its recorded outcome";

const normalise = (value, workspace) => {
  if (typeof value === "string") {
    return value.replaceAll(workspace, "<workspace>").replace(TIMESTAMP_PATTERN, "<timestamp>").replace(UUID_PATTERN, "<uuid>").replace(DIGEST_PATTERN, "<digest>");
  }
  if (Array.isArray(value)) return value.map((item) => normalise(item, workspace));
  if (value && typeof value === "object") {
    const copy = {};
    for (const [key, item] of Object.entries(value)) {
      copy[key] = CURSOR_KEYS.has(key) && typeof item === "number" ? CURSOR_PLACEHOLDER : normalise(item, workspace);
    }
    return copy;
  }
  return value;
};

/** Run one step and record its result, or the class, message and conflict payload of the error it threw. */
const outcome = async (step) => {
  try {
    return { ok: await step() };
  } catch (error) {
    return { error: { name: error.constructor.name, message: error.message, current: error.current } };
  }
};

const sweepResults = new Map();

/** Outcomes of one scenario on one backend, run once and shared by the scenario test and the comparison test. */
const sweepOutcomes = (method, backend, scenarioFn) => {
  const key = `${method}@${backend.name}`;
  if (!sweepResults.has(key)) {
    sweepResults.set(
      key,
      (async () => {
        const harness = await backend.open();
        try {
          return normalise(await scenarioFn(harness), harness.workspace);
        } finally {
          await harness.close();
        }
      })(),
    );
  }
  return sweepResults.get(key);
};

const sweep = (method, scenarioFn) => {
  for (const backend of BACKENDS) {
    test(`[${backend.name}] parity sweep ${method}: scenario runs and records an outcome per step`, async () => {
      const steps = await sweepOutcomes(method, backend, scenarioFn);
      assert.ok(Object.keys(steps).length > 0, SCENARIO_FAILED);
      for (const [name, step] of Object.entries(steps)) assert.ok("ok" in step || "error" in step, `${name}: ${SCENARIO_FAILED}`);
    });
  }
  const others = BACKENDS.filter((backend) => backend !== BACKENDS[0]);
  test(`parity sweep ${method}: every backend gives the same normalised outcomes`, { skip: others.length === 0 && SKIP_REASON_NO_SECOND_BACKEND }, async () => {
    const reference = await sweepOutcomes(method, BACKENDS[0], scenarioFn);
    for (const backend of others) assert.deepEqual(await sweepOutcomes(method, backend, scenarioFn), reference, `${backend.name} differs from ${BACKENDS[0].name}`);
  });
};

/** A workspace name outside the id grammar, derived from the harness workspace so that its rows are cleaned up with it. */
const badWorkspace = (workspace) => `${workspace} bad!`;
const noClaim = { schemaVersion: 1, features: {}, leads: {}, supervisors: {}, jobs: {} };

sweep("state.get", async ({ state, workspace }) => {
  const steps = {};
  steps.fresh = await outcome(() => state.get(workspace));
  await state.apply(workspace, 0, "g1", upsert("T1", { status: "active" }), ROOT);
  steps.afterApply = await outcome(() => state.get(workspace));
  steps.invalidWorkspace = await outcome(() => state.get(badWorkspace(workspace)));
  return steps;
});

sweep("state.revision", async ({ state, workspace }) => {
  const steps = {};
  steps.fresh = await outcome(() => state.revision(workspace));
  await state.apply(workspace, 0, "r1", upsert("T1", { status: "active" }), ROOT);
  steps.afterApply = await outcome(() => state.revision(workspace));
  steps.matchesGet = await outcome(async () => (await state.get(workspace)).revision === (await state.revision(workspace)));
  return steps;
});

sweep("state.eventsSince", async ({ state, workspace }) => {
  const steps = {};
  steps.empty = await outcome(() => state.eventsSince(workspace, 0));
  await state.apply(workspace, 0, "e1", upsert("T1", { status: "active" }), ROOT);
  await state.apply(workspace, 1, "e2", upsert("T2", { status: "active" }), ROOT);
  const events = await state.eventsSince(workspace, 0);
  steps.all = await outcome(() => state.eventsSince(workspace, 0));
  steps.afterFirst = await outcome(() => state.eventsSince(workspace, events[0].cursor));
  steps.afterLast = await outcome(() => state.eventsSince(workspace, events[1].cursor));
  steps.defaultCursor = await outcome(() => state.eventsSince(workspace));
  return steps;
});

sweep("state.apply", async ({ state, workspace }) => {
  const steps = {};
  steps.first = await outcome(() => state.apply(workspace, 0, "a1", upsert("T1", { status: "active" }), ROOT));
  steps.replay = await outcome(() => state.apply(workspace, 0, "a1", upsert("T1", { status: "active", title: "ignored" }), ROOT));
  steps.conflict = await outcome(() => state.apply(workspace, 0, "a2", upsert("T2", { status: "active" }), ROOT));
  steps.negativeRevision = await outcome(() => state.apply(workspace, -1, "a3", upsert("T2"), ROOT));
  steps.missingKey = await outcome(() => state.apply(workspace, 1, "", upsert("T2"), ROOT));
  steps.relativeRoot = await outcome(() => state.apply(workspace, 1, "a4", upsert("T2"), "relative/root"));
  steps.unknownCommand = await outcome(() => state.apply(workspace, 1, "a5", { type: "noSuchCommand", taskId: "T1" }, ROOT));
  steps.unknownTask = await outcome(() => state.apply(workspace, 1, "a6", { type: "transition", taskId: "missing", target: "plan" }, ROOT));
  steps.fencedWithoutLead = await outcome(() => state.apply(workspace, 1, "a7", upsert("T2", { status: "active" }), ROOT, 1, "token"));
  steps.principalFirst = await outcome(() => state.apply(workspace, 1, "a8", upsert("T3", { status: "active" }), ROOT, undefined, undefined, "alice"));
  steps.principalReplay = await outcome(() => state.apply(workspace, 1, "a8", upsert("T3", { status: "active" }), ROOT, undefined, undefined, "alice"));
  steps.principalMismatch = await outcome(() => state.apply(workspace, 1, "a8", upsert("T3", { status: "active" }), ROOT, undefined, undefined, "bob"));
  steps.invalidWorkspace = await outcome(() => state.apply(badWorkspace(workspace), 0, "a9", upsert("T1"), ROOT));
  return steps;
});

sweep("state.gateInbox", async ({ state, workspace }) => {
  const steps = {};
  const inbox = () => state.gateInbox(workspace);
  steps.empty = await outcome(inbox);
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  const snapshot = await state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent" });
  steps.withSnapshot = await outcome(inbox);
  await state.approveGate({ workspace, expectedRevision: 1, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: ROOT });
  steps.afterApproval = await outcome(inbox);
  return steps;
});

scenario("state.gateInbox returns stateRevision as a number", async ({ state, workspace }) => {
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  await state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent" });
  const [item] = await state.gateInbox(workspace);
  assert.equal(typeof item.stateRevision, "number");
});

sweep("state.putGateSnapshot", async ({ state, workspace }) => {
  const steps = {};
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  steps.first = await outcome(() => state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent" }));
  steps.replay = await outcome(() => state.putGateSnapshot({ workspace, expectedRevision: 0, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Changed retry" }));
  steps.conflict = await outcome(() => state.putGateSnapshot({ workspace, expectedRevision: 0, idempotencyKey: "snap2", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent" }));
  steps.missingKey = await outcome(() => state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent" }));
  steps.unknownTask = await outcome(() => state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap3", taskId: "missing", gate: "G0_confirm", reviewText: "Review this intent" }));
  steps.wrongGate = await outcome(() => state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap4", taskId: "T1", gate: "G9_nothing", reviewText: "Review this intent" }));
  steps.checkpoint = await outcome(() => state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap5", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent", checkpoint: true }));
  steps.fencedWithoutLead = await outcome(() => state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap6", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent", leadEpoch: 1, leadOwnerToken: "token" }));
  return steps;
});

sweep("state.gateCheckpoint", async ({ state, workspace }) => {
  const steps = {};
  steps.beforeAnything = await outcome(() => state.gateCheckpoint(workspace, "T1"));
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  const snapshot = await state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent", checkpoint: true });
  steps.pending = await outcome(() => state.gateCheckpoint(workspace, "T1"));
  await state.approveGate({ workspace, expectedRevision: 1, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: ROOT });
  steps.approved = await outcome(() => state.gateCheckpoint(workspace, "T1"));
  steps.unknownTask = await outcome(() => state.gateCheckpoint(workspace, "missing"));
  return steps;
});

const gateDecisionSweep = (decide, label) => async ({ state, workspace }) => {
  const steps = {};
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  const snapshot = await state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snap", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent", checkpoint: true });
  steps.conflict = await outcome(() => decide(state, workspace, 0, `${label}-c`, "T1", snapshot.id));
  steps.unknownSnapshot = await outcome(() => decide(state, workspace, 1, `${label}-u`, "T1", "no-such-snapshot"));
  steps.unknownTask = await outcome(() => decide(state, workspace, 1, `${label}-t`, "missing", snapshot.id));
  steps.missingKey = await outcome(() => decide(state, workspace, 1, "", "T1", snapshot.id));
  steps.decided = await outcome(() => decide(state, workspace, 1, `${label}-1`, "T1", snapshot.id));
  steps.replay = await outcome(() => decide(state, workspace, 1, `${label}-1`, "T1", snapshot.id));
  steps.decidedAgain = await outcome(() => decide(state, workspace, 2, `${label}-2`, "T1", snapshot.id));
  return steps;
};

sweep(
  "state.approveGate",
  gateDecisionSweep((state, workspace, revision, key, taskId, snapshotId) => state.approveGate({ workspace, expectedRevision: revision, idempotencyKey: key, taskId, gateSnapshotId: snapshotId, source: "human", clientProjectRoot: ROOT }), "approve"),
);
sweep(
  "state.rejectGate",
  gateDecisionSweep((state, workspace, revision, key, taskId, snapshotId) => state.rejectGate(workspace, revision, key, taskId, snapshotId, "needs changes", ROOT), "reject"),
);

const leadClaim = { type: "run_claim", taskId: "T1", leaseMs: 60000 };

sweep("fleet.get", async ({ fleet, workspace }) => {
  const steps = {};
  steps.fresh = await outcome(() => fleet.get(workspace));
  await fleet.apply(workspace, 0, "claim", "lead", "lead", leadClaim);
  steps.afterClaim = await outcome(() => fleet.get(workspace));
  steps.invalidWorkspace = await outcome(() => fleet.get(badWorkspace(workspace)));
  return steps;
});

sweep("fleet.revision", async ({ fleet, workspace }) => {
  const steps = {};
  steps.fresh = await outcome(() => fleet.revision(workspace));
  await fleet.apply(workspace, 0, "claim", "lead", "lead", leadClaim);
  steps.afterClaim = await outcome(() => fleet.revision(workspace));
  steps.matchesGet = await outcome(async () => (await fleet.get(workspace)).revision === (await fleet.revision(workspace)));
  steps.invalidWorkspace = await outcome(() => fleet.revision(badWorkspace(workspace)));
  return steps;
});

sweep("fleet.apply", async ({ fleet, workspace }) => {
  const steps = {};
  steps.claim = await outcome(() => fleet.apply(workspace, 0, "claim", "lead", "lead", leadClaim));
  steps.replay = await outcome(() => fleet.apply(workspace, 0, "claim", "lead", "lead", leadClaim));
  steps.replayOtherCommand = await outcome(() => fleet.apply(workspace, 0, "claim", "lead", "lead", { ...leadClaim, taskId: "T2" }));
  steps.conflict = await outcome(() => fleet.apply(workspace, 0, "rival", "other", "lead", leadClaim));
  steps.rivalClaim = await outcome(() => fleet.apply(workspace, 1, "rival", "other", "lead", leadClaim));
  steps.negativeRevision = await outcome(() => fleet.apply(workspace, -1, "neg", "lead", "lead", leadClaim));
  steps.badRole = await outcome(() => fleet.apply(workspace, 1, "role", "lead", "root", leadClaim));
  steps.staleEpoch = await outcome(() => fleet.apply(workspace, 1, "stale", "lead", "lead", { type: "run_heartbeat", taskId: "T1", epoch: 9, leaseMs: 1000 }));
  steps.heartbeat = await outcome(() => fleet.apply(workspace, 1, "beat", "lead", "lead", { type: "run_heartbeat", taskId: "T1", epoch: 1, leaseMs: 120000 }));
  steps.unknownJob = await outcome(() => fleet.apply(workspace, 2, "job", "w1", "worker", { type: "job_claim", jobId: "nope", leaseMs: 1000 }));
  steps.unknownCommand = await outcome(() => fleet.apply(workspace, 2, "cmd", "lead", "lead", { type: "no_such_command" }));
  steps.invalidWorkspace = await outcome(() => fleet.apply(badWorkspace(workspace), 0, "ws", "lead", "lead", leadClaim));
  steps.release = await outcome(() => fleet.apply(workspace, 2, "release", "lead", "lead", { type: "run_release", taskId: "T1", epoch: 1 }));
  return steps;
});

const featureOf = (...taskIds) => ({ id: "F1", integrationBranch: "feature/one", tasks: taskIds.map((id) => ({ id, dependsOn: [] })) });
const itemOf = (status) => [{ id: "I1", label: "Item one", area: "root", status }];
const scheduleJob = {
  type: "job_schedule",
  jobId: "J1",
  taskId: "T1",
  itemId: "I1",
  workerId: "w1",
  agent: "claude",
  attempt: 1,
  leadEpoch: 1,
  ownedPaths: ["src/a.mjs"],
  baseCommit: SHA,
  branch: "job/one",
};

sweep("fleet.applyFeature", async ({ state, fleet, workspace }) => {
  const steps = {};
  steps.unknownTask = await outcome(() => fleet.applyFeature(workspace, 0, "f1", "lead", featureOf("T1")));
  await state.apply(workspace, 0, "s1", upsert("T1", { status: "active" }), ROOT);
  steps.malformed = await outcome(() => fleet.applyFeature(workspace, 0, "f2", "lead", { id: "F1" }));
  steps.applied = await outcome(() => fleet.applyFeature(workspace, 0, "f3", "lead", featureOf("T1")));
  steps.replay = await outcome(() => fleet.applyFeature(workspace, 0, "f3", "lead", featureOf("T1")));
  steps.stale = await outcome(() => fleet.applyFeature(workspace, 0, "f4", "lead", featureOf("T1")));
  steps.invalidWorkspace = await outcome(() => fleet.applyFeature(badWorkspace(workspace), 0, "f5", "lead", featureOf("T1")));
  steps.fleetAfter = await outcome(() => fleet.get(workspace));
  return steps;
});

sweep("fleet.featureReady", async ({ state, fleet, workspace }) => {
  const steps = {};
  steps.missingFeature = await outcome(() => fleet.featureReady(workspace, "F1"));
  await state.apply(workspace, 0, "s1", upsert("T1", { status: "done", phase: "done", gate: "none" }), ROOT);
  await state.apply(workspace, 1, "s2", upsert("T2", { status: "active" }), ROOT);
  await fleet.applyFeature(workspace, 0, "f1", "lead", { ...featureOf("T1", "T2"), tasks: [{ id: "T1", dependsOn: [] }, { id: "T2", dependsOn: ["T1"] }] });
  steps.ready = await outcome(() => fleet.featureReady(workspace, "F1"));
  steps.otherFeature = await outcome(() => fleet.featureReady(workspace, "F9"));
  steps.invalidWorkspace = await outcome(() => fleet.featureReady(badWorkspace(workspace), "F1"));
  return steps;
});

sweep("fleet.reconcileJob", async ({ state, fleet, workspace }) => {
  const reconcile = (revision, key, jobId, jobState) => fleet.reconcileJob(workspace, revision, key, "lead", jobId, 1, undefined, jobState);
  const steps = {};
  steps.noJob = await outcome(() => reconcile(0, "r0", "J1", "integrated"));
  await state.apply(workspace, 0, "s1", upsert("T1", { status: "active", tasks: itemOf("todo") }), ROOT);
  await fleet.apply(workspace, 0, "claim", "lead", "lead", leadClaim);
  await fleet.apply(workspace, 1, "schedule", "lead", "lead", scheduleJob);
  steps.missingJob = await outcome(() => reconcile(2, "r1", "J9", "integrated"));
  steps.stale = await outcome(() => reconcile(1, "r2", "J1", "uncertain"));
  await fleet.apply(workspace, 2, "job-claim", "w1", "worker", { type: "job_claim", jobId: "J1", leaseMs: 60000 });
  await fleet.apply(workspace, 3, "job-report", "w1", "worker", { type: "job_report", jobId: "J1", epoch: 1, commitSha: SHA, changedPaths: ["src/a.mjs"] });
  steps.itemNotDone = await outcome(() => reconcile(4, "r3", "J1", "integrated"));
  await state.apply(workspace, 1, "s2", upsert("T1", { status: "active", tasks: itemOf("done") }), ROOT);
  steps.integrated = await outcome(() => reconcile(4, "r4", "J1", "integrated"));
  steps.replay = await outcome(() => reconcile(4, "r4", "J1", "integrated"));
  steps.invalidWorkspace = await outcome(() => fleet.reconcileJob(badWorkspace(workspace), 0, "r5", "lead", "J1", 1, undefined, "integrated"));
  steps.fleetAfter = await outcome(() => fleet.get(workspace));
  return steps;
});

/** Fleet record with a supervisor-bound lead on T1, written through the harness; returns the lead fence. */
const seedSupervisedLead = async ({ workspace, setFleet, ensureFleet }) => {
  const supervisorToken = "s".repeat(64);
  const leadToken = "l".repeat(64);
  await ensureFleet(workspace);
  let record = applyFleetCommand(noClaim, { type: "supervisor_claim", taskId: "T1", leaseMs: 60000, ownerToken: supervisorToken }, "lead", "lead");
  record = applyFleetCommand(
    record,
    { type: "run_claim", taskId: "T1", leaseMs: 60000, ownerToken: leadToken, supervisorEpoch: 1, supervisorOwnerToken: supervisorToken },
    "lead",
    "lead",
  );
  await setFleet(workspace, record);
  return { workspace, taskId: "T1", epoch: 1, ownerToken: leadToken };
};
const gitIntentFor = (fence, overrides = {}) => ({ ...fence, operationId: "op-1", ref: "refs/heads/x", oldOid: SHA, newOid: "b".repeat(40), ...overrides });

sweep("fleet.prepareGitOperation", async (harness) => {
  const steps = {};
  const fence = await seedSupervisedLead(harness);
  const { fleet } = harness;
  steps.first = await outcome(() => fleet.prepareGitOperation(gitIntentFor(fence)));
  steps.repeat = await outcome(() => fleet.prepareGitOperation(gitIntentFor(fence)));
  steps.changedIntent = await outcome(() => fleet.prepareGitOperation(gitIntentFor(fence, { newOid: "c".repeat(40) })));
  steps.wrongToken = await outcome(() => fleet.prepareGitOperation(gitIntentFor(fence, { ownerToken: "x".repeat(64), operationId: "op-2" })));
  steps.wrongEpoch = await outcome(() => fleet.prepareGitOperation(gitIntentFor(fence, { epoch: 9, operationId: "op-3" })));
  steps.unknownWorkspace = await outcome(() => fleet.prepareGitOperation(gitIntentFor(fence, { workspace: `${harness.workspace}-none`, operationId: "op-4" })));
  steps.badOid = await outcome(() => fleet.prepareGitOperation(gitIntentFor(fence, { oldOid: "short", operationId: "op-5" })));
  return steps;
});

sweep("fleet.getGitOperation", async (harness) => {
  const steps = {};
  const fence = await seedSupervisedLead(harness);
  const { fleet, workspace } = harness;
  steps.unknown = await outcome(() => fleet.getGitOperation({ workspace, operationId: "op-1" }));
  await fleet.prepareGitOperation(gitIntentFor(fence));
  steps.pending = await outcome(() => fleet.getGitOperation({ workspace, operationId: "op-1" }));
  steps.invalidLookup = await outcome(() => fleet.getGitOperation({ workspace: badWorkspace(workspace), operationId: "op-1" }));
  steps.missingOperationId = await outcome(() => fleet.getGitOperation({ workspace }));
  return steps;
});

sweep("fleet.withGitFence", async (harness) => {
  const steps = {};
  const fence = await seedSupervisedLead(harness);
  const { fleet, workspace, setFleet } = harness;
  await fleet.prepareGitOperation(gitIntentFor(fence));
  const target = { ...fence, operationId: "op-1" };
  steps.unknownOperation = await outcome(() => fleet.withGitFence({ ...target, operationId: "op-none" }, async () => "never"));
  steps.neverCompleted = await outcome(() => fleet.withGitFence(target, async () => "never completed"));
  steps.staleToken = await outcome(() => fleet.withGitFence({ ...target, ownerToken: "x".repeat(64) }, async () => "never"));
  steps.missingCallback = await outcome(() => fleet.withGitFence(target));
  steps.completed = await outcome(() =>
    fleet.withGitFence(target, async ({ record, assertValid, complete }) => {
      await assertValid();
      await complete();
      return record.ref;
    }),
  );
  steps.alreadyComplete = await outcome(() => fleet.withGitFence(target, async () => "never"));
  steps.operationAfter = await outcome(() => fleet.getGitOperation({ workspace, operationId: "op-1" }));
  await fleet.get(workspace);
  await setFleet(workspace, noClaim);
  steps.noLead = await outcome(() => fleet.withGitFence(target, async () => "never"));
  return steps;
});

const boardTask = (id, overrides = {}) => ({ type: "upsert_task", task: { id, title: id, status: "ready", assignees: ["agent-a"], ...overrides } });
const boardComment = (taskId, body) => ({ type: "add_comment", taskId, authorType: "agent", intent: "status", mentions: ["human"], body });

sweep("board.get", async ({ board, workspace }) => {
  const steps = {};
  steps.fresh = await outcome(() => board.get(workspace));
  await board.apply(workspace, 0, "b1", "human", "writer", boardTask("K1"));
  await board.apply(workspace, 1, "b2", "human", "writer", boardTask("K2", { assignees: ["agent-b"] }));
  steps.all = await outcome(() => board.get(workspace));
  steps.watch = await outcome(() => board.get(workspace, { watch: ["K2"] }));
  steps.assignee = await outcome(() => board.get(workspace, { assignee: "agent-a" }));
  steps.limit = await outcome(() => board.get(workspace, { limit: 1 }));
  steps.invalidWorkspace = await outcome(() => board.get(badWorkspace(workspace)));
  return steps;
});

sweep("board.thread", async ({ board, workspace }) => {
  const steps = {};
  steps.unknownTask = await outcome(() => board.thread(workspace, "nope"));
  await board.apply(workspace, 0, "b1", "human", "writer", boardTask("K1"));
  await board.apply(workspace, 1, "b2", "agent-a", "commenter", boardComment("K1", "First."));
  await board.apply(workspace, 2, "b3", "agent-a", "commenter", boardComment("K1", "Second."));
  steps.all = await outcome(() => board.thread(workspace, "K1"));
  steps.afterCursor = await outcome(() => board.thread(workspace, "K1", 1));
  steps.limited = await outcome(() => board.thread(workspace, "K1", 0, 1));
  return steps;
});

sweep("board.eventsSince", async ({ board, workspace, rawBoardEvent }) => {
  const steps = {};
  steps.empty = await outcome(() => board.eventsSince(workspace, 0));
  await board.apply(workspace, 0, "b1", "human", "writer", boardTask("K1"));
  await board.apply(workspace, 1, "b2", "agent-a", "commenter", boardComment("K1", "Hi."));
  await rawBoardEvent(workspace, { taskId: "K1", type: "claim_expired", revision: 2, actor: "system", digest: "claim_expired:K1:2" });
  const events = await board.eventsSince(workspace, 0);
  steps.all = await outcome(() => board.eventsSince(workspace, 0));
  steps.actorFilter = await outcome(() => board.eventsSince(workspace, 0, { actor: "agent-a" }));
  steps.afterFirst = await outcome(() => board.eventsSince(workspace, events[0].cursor));
  steps.defaultCursor = await outcome(() => board.eventsSince(workspace));
  return steps;
});

sweep("board.apply", async ({ board, workspace }) => {
  const steps = {};
  steps.first = await outcome(() => board.apply(workspace, 0, "b1", "human", "writer", boardTask("K1")));
  steps.replay = await outcome(() => board.apply(workspace, 0, "b1", "human", "writer", boardTask("K1")));
  steps.replayOtherPayload = await outcome(() => board.apply(workspace, 0, "b1", "human", "writer", boardTask("ignored")));
  steps.replayOtherActor = await outcome(() => board.apply(workspace, 0, "b1", "other", "writer", boardTask("K1")));
  steps.conflict = await outcome(() => board.apply(workspace, 0, "b2", "human", "writer", boardTask("K2")));
  steps.negativeRevision = await outcome(() => board.apply(workspace, -1, "b3", "human", "writer", boardTask("K2")));
  steps.badRole = await outcome(() => board.apply(workspace, 1, "b4", "human", "root", boardTask("K2")));
  steps.missingActor = await outcome(() => board.apply(workspace, 1, "b5", "", "writer", boardTask("K2")));
  steps.commenterCannotUpsert = await outcome(() => board.apply(workspace, 1, "b6", "agent-a", "commenter", boardTask("K2")));
  steps.commentUnknownTask = await outcome(() => board.apply(workspace, 1, "b7", "agent-a", "commenter", boardComment("nope", "Hi.")));
  steps.unknownCommand = await outcome(() => board.apply(workspace, 1, "b8", "human", "writer", { type: "no_such_command" }));
  steps.comment = await outcome(() => board.apply(workspace, 1, "b9", "agent-a", "commenter", boardComment("K1", "Hi.")));
  steps.invalidWorkspace = await outcome(() => board.apply(badWorkspace(workspace), 0, "b10", "human", "writer", boardTask("K1")));
  return steps;
});

const LEASE_MS = 60000;
const claimRun = { type: "run_claim", taskId: "T1", leaseMs: LEASE_MS, ownerToken: "o".repeat(32) };
const heartbeatRun = (epoch, ownerToken = claimRun.ownerToken) => ({ type: "run_heartbeat", taskId: "T1", epoch, leaseMs: 90000, ownerToken });
const unrelatedFeature = (id) => ({ type: "feature_apply", feature: { id, integrationBranch: `feature/${id}`, tasks: [{ id: `X-${id}`, dependsOn: [] }] } });

scenario("board: two concurrent identical requests apply once and both return the stored result", async ({ board, workspace }) => {
  const command = boardTask("K1");
  const settled = await Promise.allSettled(Array.from({ length: 4 }, () => board.apply(workspace, 0, "same-key", "human", "writer", command)));
  assert.deepEqual(settled.map((entry) => entry.status), Array(4).fill("fulfilled"));
  const [first, ...replays] = settled.map((entry) => JSON.parse(JSON.stringify(entry.value)));
  for (const replay of replays) assert.deepEqual(replay, first);
  assert.equal((await board.get(workspace)).revision, 1);
});

scenario("fleet: a heartbeat with a valid fence succeeds after an unrelated revision bump", async ({ fleet, workspace }) => {
  await fleet.apply(workspace, 0, "claim", "lead", "lead", claimRun);
  const stale = 1;
  const bumped = await fleet.apply(workspace, stale, "unrelated", "lead", "lead", unrelatedFeature("F1"));
  assert.equal(bumped.revision, 2);
  const beat = await fleet.apply(workspace, stale, "beat", "lead", "lead", heartbeatRun(1));
  assert.equal(beat.revision, 3);
  assert.equal((await fleet.get(workspace)).revision, 3);
  assert.deepEqual(await fleet.apply(workspace, stale, "beat", "lead", "lead", heartbeatRun(1)), beat);
});

scenario("fleet: a heartbeat with a stale epoch or a wrong owner token fails as before, whatever the revision", async ({ fleet, workspace }) => {
  await fleet.apply(workspace, 0, "claim", "lead", "lead", claimRun);
  await fleet.apply(workspace, 1, "unrelated", "lead", "lead", unrelatedFeature("F1"));
  const wrongToken = "x".repeat(32);
  await assert.rejects(() => fleet.apply(workspace, 2, "bad-epoch", "lead", "lead", heartbeatRun(9)), /^FleetConflict: stale or expired lead claim$/);
  await assert.rejects(() => fleet.apply(workspace, 2, "bad-token", "lead", "lead", heartbeatRun(1, wrongToken)), /^FleetConflict: stale or expired lead claim$/);
  await assert.rejects(() => fleet.apply(workspace, 1, "bad-epoch-stale", "lead", "lead", heartbeatRun(9)), /^FleetConflict: fleet revision conflict$/);
  await assert.rejects(() => fleet.apply(workspace, 1, "bad-token-stale", "lead", "lead", heartbeatRun(1, wrongToken)), /^FleetConflict: fleet revision conflict$/);
  assert.equal((await fleet.get(workspace)).revision, 2);
});

scenario("fleet: a mutation without a lease fence still conflicts on a stale revision", async ({ fleet, workspace }) => {
  await fleet.apply(workspace, 0, "claim", "lead", "lead", claimRun);
  await fleet.apply(workspace, 1, "unrelated", "lead", "lead", unrelatedFeature("F1"));
  await assert.rejects(() => fleet.apply(workspace, 1, "late", "lead", "lead", unrelatedFeature("F2")), /^FleetConflict: fleet revision conflict$/);
  const release = { type: "run_release", taskId: "T1", epoch: 1, ownerToken: claimRun.ownerToken };
  await assert.rejects(() => fleet.apply(workspace, 1, "late-release", "lead", "lead", release), /fleet revision conflict/);
});

scenario("fleet: a job heartbeat and a job checkpoint are fenced without the revision, a wrong epoch is not", async ({ fleet, workspace }) => {
  await fleet.apply(workspace, 0, "claim", "lead", "lead", claimRun);
  await fleet.apply(workspace, 1, "schedule", "lead", "lead", { ...scheduleJob, ownerToken: claimRun.ownerToken });
  await fleet.apply(workspace, 2, "job-claim", "w1", "worker", { type: "job_claim", jobId: "J1", leaseMs: LEASE_MS });
  await fleet.apply(workspace, 3, "unrelated", "lead", "lead", unrelatedFeature("F1"));
  const beat = { type: "job_heartbeat", jobId: "J1", epoch: 1, leaseMs: 90000 };
  assert.equal((await fleet.apply(workspace, 3, "job-beat", "w1", "worker", beat)).revision, 5);
  const checkpoint = { type: "job_checkpoint", jobId: "J1", epoch: 1, sessionId: "s1", checkpoint: "half" };
  const saved = await fleet.apply(workspace, 3, "job-checkpoint", "w1", "worker", checkpoint);
  assert.equal(saved.revision, 6);
  assert.equal(saved.fleet.jobs.J1.checkpoint, "half");
  await assert.rejects(() => fleet.apply(workspace, 3, "job-bad", "w1", "worker", { ...beat, epoch: 7 }), /^FleetConflict: fleet revision conflict$/);
  await assert.rejects(() => fleet.apply(workspace, 6, "job-bad2", "w1", "worker", { ...beat, epoch: 7 }), /^FleetConflict: stale or expired job claim$/);
  await assert.rejects(() => fleet.apply(workspace, 3, "job-other", "w2", "worker", beat), /^FleetConflict: fleet revision conflict$/);
  const report = { type: "job_report", jobId: "J1", epoch: 1, commitSha: SHA, changedPaths: [] };
  await assert.rejects(() => fleet.apply(workspace, 3, "job-report", "w1", "worker", report), /^FleetConflict: fleet revision conflict$/);
});

scenario("fleet: a supervisor heartbeat is fenced without the revision", async ({ fleet, workspace }) => {
  const ownerToken = "s".repeat(32);
  await fleet.apply(workspace, 0, "sup", "lead", "lead", { type: "supervisor_claim", taskId: "T1", leaseMs: LEASE_MS, ownerToken });
  await fleet.apply(workspace, 1, "unrelated", "lead", "lead", unrelatedFeature("F1"));
  const beat = { type: "supervisor_heartbeat", taskId: "T1", epoch: 1, leaseMs: 90000, ownerToken };
  assert.equal((await fleet.apply(workspace, 1, "sup-beat", "lead", "lead", beat)).revision, 3);
});

scenario("state: a key replayed by another principal or with another payload is refused, the same request replays", async ({ state, workspace }) => {
  const first = await state.apply(workspace, 0, "k", upsert("T1"), ROOT, undefined, undefined, "lead");
  assert.deepEqual(await state.apply(workspace, 0, "k", upsert("T1"), ROOT, undefined, undefined, "lead"), first);
  await assert.rejects(() => state.apply(workspace, 0, "k", upsert("T1"), ROOT, undefined, undefined, "other"), /^ValidationError: idempotency payload or principal mismatch$/);
  await assert.rejects(() => state.apply(workspace, 0, "k", upsert("T2"), ROOT, undefined, undefined, "lead"), /idempotency payload or principal mismatch/);
  assert.equal((await state.get(workspace)).revision, 1);
});

scenario("fleet: a key replayed with another command is refused with the payload mismatch conflict", async ({ fleet, workspace }) => {
  const first = await fleet.apply(workspace, 0, "k", "lead", "lead", unrelatedFeature("F1"));
  assert.deepEqual(await fleet.apply(workspace, 0, "k", "lead", "lead", unrelatedFeature("F1")), first);
  await assert.rejects(() => fleet.apply(workspace, 0, "k", "lead", "lead", unrelatedFeature("F2")), /^FleetConflict: idempotency payload mismatch$/);
});

scenario("stored idempotency rows record the principal, the payload digest and the storage time on every backend", async ({ state, fleet, board, workspace, rows }) => {
  await state.apply(workspace, 0, "sk", upsert("T1"), ROOT, undefined, undefined, "lead");
  await fleet.apply(workspace, 0, "fk", "lead", "lead", unrelatedFeature("F1"));
  await board.apply(workspace, 0, "bk", "human", "writer", boardTask("K1"));
  const bound = async (table) => (await rows(`SELECT principal, payload_digest, created_at FROM ${table} WHERE workspace LIKE '${workspace}%'`))[0];
  assert.equal((await bound("state_idempotency")).principal, "lead");
  assert.equal((await bound("fleet_idempotency")).principal, "lead:lead");
  assert.equal((await bound("coordination_idempotency")).principal, "writer:human");
  for (const table of ["state_idempotency", "fleet_idempotency", "coordination_idempotency"]) {
    const row = await bound(table);
    assert.match(row.payload_digest, /^[0-9a-f]{64}$/, table);
    assert.ok(Math.abs(Number(row.created_at) - Date.now()) < 60000, table);
  }
});
