import assert from "node:assert/strict";
import test from "node:test";
import { FLEET_TOKENS, LEASE_MS, OWNER, PROJECT_ROOT, SINGLE_TOKEN, count, pre, startApp, upsert } from "./app-harness.mjs";

const NOT_AUTHORIZED = { code: "STATE_ERROR", message: "credential role is not authorized for this operation" };
const WORKSPACE = "w";
const BOARD_TASK = { id: "B1", title: "Board one", status: "ready" };
const ALICE = { id: "alice", role: "writer" };

test("fleet mode answers 401 to a missing, a malformed and a wrong token and never reaches a tool", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    for (const authorization of [undefined, "", "Bearer", "Bearer ", "Bearer wrong-token", `Basic ${FLEET_TOKENS.lead}`, FLEET_TOKENS.lead]) {
      const response = await fetch(app.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization === undefined ? {} : { authorization }) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      assert.equal(response.status, 401, String(authorization));
      assert.deepEqual(await response.json(), { error: "unauthorized" });
    }
    assert.equal((await app.rpc(FLEET_TOKENS.lead, "tools/list", {})).httpStatus, 200);
  } finally {
    await app.stop();
  }
});

test("a role that may not use a tool gets the role-denial error over HTTP and changes nothing", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    const lease = { ...pre(WORKSPACE, 0, "k-lease"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER };
    for (const [token, tool, args] of [
      [FLEET_TOKENS.w1, "run_claim", lease],
      [FLEET_TOKENS.reviewer, "run_claim", lease],
      [FLEET_TOKENS.w1, "state_apply", { ...pre(WORKSPACE, 0, "k-state"), clientProjectRoot: PROJECT_ROOT, command: upsert("T1") }],
      [FLEET_TOKENS.lead, "job_claim", { ...pre(WORKSPACE, 0, "k-job"), jobId: "J1", leaseMs: LEASE_MS }],
      [FLEET_TOKENS.w1, "gate_inbox_get", { workspace: WORKSPACE }],
      [FLEET_TOKENS.lead, "gate_approve", { ...pre(WORKSPACE, 0, "k-gate"), taskId: "T1", snapshotId: "s", source: "ok", clientProjectRoot: PROJECT_ROOT }],
    ]) {
      const denied = await app.call(token, tool, args);
      assert.equal(denied.isError, true, tool);
      assert.deepEqual(denied.value, NOT_AUTHORIZED, tool);
    }
    for (const table of ["state_workspaces", "fleet_workspaces"]) assert.equal(count(app.db, table, WORKSPACE), 0, `${table}: a denied call never reaches the repository`);
  } finally {
    await app.stop();
  }
});

test("single-token mode serves no fleet tool and answers an unknown tool with a tool error", async () => {
  const app = await startApp();
  try {
    const listed = (await app.rpc(SINGLE_TOKEN, "tools/list", {})).message.result.tools.map((tool) => tool.name);
    assert.ok(!listed.includes("fleet_get") && !listed.includes("gate_approve"));
    const unknown = (await app.rpc(SINGLE_TOKEN, "tools/call", { name: "fleet_get", arguments: { workspace: WORKSPACE } })).message;
    assert.match(JSON.stringify(unknown), /fleet_get/);
  } finally {
    await app.stop();
  }
});

test("replaying an idempotency key with another payload is refused over HTTP for the state, the fleet and the board", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    const state = (command) => ({ ...pre(WORKSPACE, 0, "same-key"), clientProjectRoot: PROJECT_ROOT, leadEpoch: 1, leadOwnerToken: OWNER, command });
    const claim = { ...pre(WORKSPACE, 0, "claim"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER };
    assert.equal((await app.call(FLEET_TOKENS.lead, "run_claim", claim)).isError, false);
    assert.equal((await app.call(FLEET_TOKENS.lead, "state_apply", { ...state(upsert("T1")), expectedRevision: 0 })).isError, false);
    const sameStateKey = await app.call(FLEET_TOKENS.lead, "state_apply", { ...state({ ...upsert("T1"), task: { ...upsert("T1").task, title: "Changed" } }), expectedRevision: 0 });
    assert.equal(sameStateKey.isError, true);
    assert.deepEqual(sameStateKey.value, { code: "STATE_ERROR", message: "idempotency payload or principal mismatch" });
    const identical = await app.call(FLEET_TOKENS.lead, "state_apply", { ...state(upsert("T1")), expectedRevision: 0 });
    assert.equal(identical.isError, false, "the identical request is still replayed");

    const heartbeat = (leaseMs) => ({ ...pre(WORKSPACE, 1, "hb"), taskId: "T1", epoch: 1, leaseMs, ownerToken: OWNER });
    assert.equal((await app.call(FLEET_TOKENS.lead, "run_heartbeat", heartbeat(LEASE_MS))).isError, false);
    const fleetMismatch = await app.call(FLEET_TOKENS.lead, "run_heartbeat", heartbeat(LEASE_MS + 1000));
    assert.equal(fleetMismatch.isError, true);
    assert.equal(fleetMismatch.value.code, "FLEET_CONFLICT");
    assert.equal(fleetMismatch.value.message, "idempotency payload mismatch");
    assert.equal((await app.call(FLEET_TOKENS.lead, "run_heartbeat", heartbeat(LEASE_MS))).isError, false, "the identical request is still replayed");

    const board = (task) => ({ ...pre(WORKSPACE, 0, "b-key"), actor: ALICE, command: { type: "upsert_task", task } });
    assert.equal((await app.call(FLEET_TOKENS.lead, "board_apply", board(BOARD_TASK))).isError, false);
    const boardMismatch = await app.call(FLEET_TOKENS.lead, "board_apply", board({ ...BOARD_TASK, title: "Changed" }));
    assert.equal(boardMismatch.isError, true);
    assert.equal(boardMismatch.value.code, "STATE_ERROR");
    assert.match(boardMismatch.value.message, /Idempotency key was already used with a different request/);
    assert.equal((await app.call(FLEET_TOKENS.lead, "board_apply", board(BOARD_TASK))).isError, false, "the identical request is still replayed");
  } finally {
    await app.stop();
  }
});
