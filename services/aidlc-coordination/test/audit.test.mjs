import assert from "node:assert/strict";
import test from "node:test";
import { FLEET_TOKENS, LEASE_MS, OWNER, PROJECT_ROOT, SINGLE_TOKEN, count, pre, startApp, task, upsert } from "./app-harness.mjs";

// ---- D: audit ------------------------------------------------------------------------------------------------------------

test("state events record the principal and the request id; the event tool still returns exactly its old fields", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    const run = { ...pre("w", 0, "r1"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER };
    assert.equal((await app.call(FLEET_TOKENS.lead, "run_claim", run, { "x-request-id": "req-claim" })).isError, false);
    const fenced = { ...pre("w", 0, "s1"), clientProjectRoot: PROJECT_ROOT, leadEpoch: 1, leadOwnerToken: OWNER, command: upsert("T1") };
    assert.equal((await app.call(FLEET_TOKENS.lead, "state_apply", fenced, { "x-request-id": "req-apply" })).isError, false);
    const rows = app.db.prepare("SELECT workspace, revision, principal, request_id FROM state_events").all();
    assert.deepEqual(rows, [{ workspace: "w", revision: 1, principal: "lead", request_id: "req-apply" }]);
    const events = await app.call(FLEET_TOKENS.lead, "state_events_since", { workspace: "w", cursor: 0 });
    assert.deepEqual(Object.keys(events.value[0]), ["cursor", "revision", "command", "recordedAt"]);
  } finally {
    await app.stop();
  }
});

test("single-token mode audits under the stable principal name", async () => {
  const app = await startApp();
  try {
    await app.call(SINGLE_TOKEN, "state_apply", { ...pre("w", 0, "k1"), clientProjectRoot: PROJECT_ROOT, command: upsert("T1") }, { "x-request-id": "req-1" });
    assert.deepEqual(app.db.prepare("SELECT principal, request_id FROM state_events").all(), [{ principal: "single", request_id: "req-1" }]);
  } finally {
    await app.stop();
  }
});

test("fleet mutations are recorded in fleet_events with tool, operation, principal, request id, workspace and ids", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    const run = { ...pre("w", 0, "r1"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER };
    assert.equal((await app.call(FLEET_TOKENS.lead, "run_claim", run, { "x-request-id": "req-claim" })).isError, false);
    assert.equal((await app.call(FLEET_TOKENS.lead, "run_claim", run, { "x-request-id": "req-replay" })).isError, false, "an idempotent replay");
    assert.equal((await app.call(FLEET_TOKENS.lead, "run_claim", { ...run, expectedRevision: 9, idempotencyKey: "r2" })).isError, true);
    const rows = app.db.prepare("SELECT workspace, tool, operation, principal, request_id, task_id, job_id, revision, recorded_at FROM fleet_events").all();
    assert.equal(rows.length, 1, "only the committed mutation is recorded");
    assert.deepEqual({ ...rows[0], recorded_at: undefined }, {
      workspace: "w",
      tool: "run_claim",
      operation: "run_claim",
      principal: "lead",
      request_id: "req-claim",
      task_id: "T1",
      job_id: null,
      revision: 1,
      recorded_at: undefined,
    });
    assert.ok(!Number.isNaN(Date.parse(rows[0].recorded_at)));
  } finally {
    await app.stop();
  }
});

test("rows written before the audit columns existed are still read", async () => {
  const app = await startApp();
  try {
    app.db.prepare("INSERT INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES ('old', 1, ?, '{}', 'then')").run('{"tasks":{}}');
    app.db.prepare("INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES ('old', 1, 'k', ?, 'then')").run('{"type":"upsertTask"}');
    const events = await app.call(SINGLE_TOKEN, "state_events_since", { workspace: "old", cursor: 0 });
    assert.deepEqual(events.value, [{ cursor: 1, revision: 1, command: { type: "upsertTask" }, recordedAt: "then" }]);
  } finally {
    await app.stop();
  }
});

// ---- E: approval evidence ------------------------------------------------------------------------------------------------

test("a gate approval leaves the evidence entry as it always was and records the approver only in the audit trail", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    const [L, R] = [FLEET_TOKENS.lead, FLEET_TOKENS.qa];
    const blocked = { ...task("T1"), status: "blocked_on_user" };
    await app.repository.apply("w", 0, "seed", { type: "upsertTask", taskId: "T1", task: blocked }, PROJECT_ROOT);
    const put = await app.call(L, "run_claim", { ...pre("w", 0, "r1"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER });
    assert.equal(put.isError, false, put.text);
    const snapshot = await app.call(L, "gate_snapshot_put", { ...pre("w", 1, "g1"), taskId: "T1", leadEpoch: 1, leadOwnerToken: OWNER, gate: "G0_confirm", reviewText: "review" });
    assert.equal(snapshot.isError, false, snapshot.text);
    const approve = await app.call(R, "gate_approve", { ...pre("w", 1, "a1"), taskId: "T1", snapshotId: snapshot.value.id, source: "ok", clientProjectRoot: PROJECT_ROOT });
    assert.equal(approve.isError, false, approve.text);
    const state = await app.call(L, "state_get", { workspace: "w" });
    const approval = state.value.state.tasks.T1.evidence.find((item) => item.kind === "approval");
    assert.equal(approval.source, "ok");
    assert.deepEqual(Object.keys(approval).sort(), ["gate", "kind", "recordedAt", "result", "source"], "no approvedBy in the task state");
    assert.equal(app.db.prepare("SELECT principal FROM state_events WHERE revision = 2").get().principal, "qa");
  } finally {
    await app.stop();
  }
});
