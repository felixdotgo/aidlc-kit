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
        setFleet: (ws, value) => repos.fleet.pool.query("UPDATE fleet_workspaces SET fleet=$1 WHERE workspace=$2", [value, ws]),
        async close() {
          const tables = [
            ["state_gate_checkpoints", repos.state],
            ["state_gate_snapshots", repos.state],
            ["state_events", repos.state],
            ["state_idempotency", repos.state],
            ["state_request_fingerprints", repos.state],
            ["state_workspaces", repos.state],
            ["fleet_idempotency", repos.fleet],
            ["fleet_workspaces", repos.fleet],
            ["coordination_events", repos.board],
            ["coordination_idempotency", repos.board],
            ["coordination_workspaces", repos.board],
          ];
          for (const [table, repo] of tables) {
            // A scenario that never used a repository leaves its tables uncreated on a fresh database.
            await repo.pool.query(`DELETE FROM ${table} WHERE workspace=$1`, [workspace]).catch((error) => {
              if (error?.code !== UNDEFINED_TABLE) throw error;
            });
          }
          await Promise.all(Object.values(repos).map((repo) => repo.close()));
        },
      };
    },
  });
}

const scenario = (name, run) => {
  for (const backend of BACKENDS) {
    test(`[${backend.name}] ${name}`, async () => {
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
  const snapshot = await state.putGateSnapshot(workspace, 1, "snap", "T1", "G0_confirm", "Review this intent", undefined, undefined, undefined, true);
  assert.deepEqual(await state.putGateSnapshot(workspace, 0, "snap", "T1", "G0_confirm", "Changed retry"), snapshot);
  const inbox = await state.gateInbox(workspace);
  assert.deepEqual(
    inbox.map((item) => [item.id, item.taskId, item.currentRevision]),
    [[snapshot.id, "T1", 1]],
  );
  const pending = await state.gateCheckpoint(workspace, "T1");
  assert.equal(pending.snapshotId, snapshot.id);
  assert.equal(pending.status, "pending");
  assert.equal(pending.approvalRevision, null);
  await assert.rejects(() => state.approveGate(workspace, 0, "approve", "T1", snapshot.id, "human", ROOT), RevisionConflict);
  const approved = await state.approveGate(workspace, 1, "approve", "T1", snapshot.id, "human", ROOT);
  assert.equal(approved.revision, 2);
  assert.equal(approved.state.tasks.T1.phase, "plan");
  assert.deepEqual(await state.approveGate(workspace, 1, "approve", "T1", snapshot.id, "human", ROOT), approved);
  const checkpoint = await state.gateCheckpoint(workspace, "T1");
  assert.equal(checkpoint.status, "approved");
  assert.equal(checkpoint.approvalRevision, 2);
  assert.deepEqual(await state.gateInbox(workspace), []);
  assert.equal(await state.gateCheckpoint(workspace, "missing"), null);
});

scenario("gate snapshot, then reject with feedback", async ({ state, workspace }) => {
  await state.apply(workspace, 0, "seed", upsert("T1"), ROOT);
  const snapshot = await state.putGateSnapshot(workspace, 1, "snap", "T1", "G0_confirm", "Review this intent", undefined, undefined, undefined, true);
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

scenario("fleet Git operation intents are durable, fenced and completed by the callback", async ({ fleet, workspace, setFleet }) => {
  const supervisorToken = "s".repeat(64);
  const leadToken = "l".repeat(64);
  await fleet.get(workspace);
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
  const replay = await board.apply(workspace, 0, "b1", "human", "writer", task("ignored"));
  assert.deepEqual(JSON.parse(JSON.stringify(replay)), JSON.parse(JSON.stringify(k1)));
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
  const snapshot = await state.putGateSnapshot(workspace, 1, "snap", "T1", "G0_confirm", "Review this intent");
  for (const [label, revision] of INVALID_REVISIONS) {
    await assert.rejects(() => state.putGateSnapshot(workspace, revision, `snap-${label}`, "T1", "G0_confirm", "Review"), RevisionConflict, `snapshot: ${label}`);
    await assert.rejects(() => state.approveGate(workspace, revision, `ok-${label}`, "T1", snapshot.id, "human", ROOT), RevisionConflict, `approve: ${label}`);
    await assert.rejects(() => state.rejectGate(workspace, revision, `no-${label}`, "T1", snapshot.id, "why", ROOT), RevisionConflict, `reject: ${label}`);
  }
});

scenario("an expired lead lease is refused and a live one accepted by fence and lease checks, without faking the clock", async ({ state, fleet, workspace, setFleet }) => {
  const HOUR_MS = 3600000;
  await fleet.get(workspace);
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
