import assert from "node:assert/strict";
import test from "node:test";
import { FLEET_TOKENS, PROJECT_ROOT, ROW_TABLES, SINGLE_TOKEN, count, pre, startApp, upsert } from "./app-harness.mjs";


// ---- C: reads never create rows ------------------------------------------------------------------------------------------

test("every read tool leaves a missing workspace missing, with the results of an empty workspace", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    const L = FLEET_TOKENS.lead;
    const reads = [
      ["state_get", { workspace: "fresh" }],
      ["state_events_since", { workspace: "fresh", cursor: 0 }],
      ["task_get", { workspace: "fresh", taskId: "T1", clientProjectRoot: PROJECT_ROOT }],
      ["gate_inbox_get", { workspace: "fresh" }],
      ["gate_checkpoint_get", { workspace: "fresh", taskId: "T1" }],
      ["board_get", { workspace: "fresh" }],
      ["coordination_events_since", { workspace: "fresh", cursor: 0 }],
      ["task_thread_get", { workspace: "fresh", taskId: "B1" }],
      ["fleet_get", { workspace: "fresh" }],
      ["feature_get", { workspace: "fresh", featureId: "F1" }],
      ["feature_ready", { workspace: "fresh", featureId: "F1" }],
      ["workspace_wait", { workspace: "fresh", scope: "state", sinceRevision: 5, waitMs: 100 }],
      ["workspace_wait", { workspace: "fresh", scope: "fleet", sinceRevision: 5, waitMs: 100 }],
    ];
    for (const [name, args] of reads) await app.call(L, name, args);
    for (const table of ROW_TABLES) assert.equal(count(app.db, table, "fresh"), 0, table);
    const state = await app.call(L, "state_get", { workspace: "fresh" });
    assert.deepEqual([state.value.revision, state.value.state.tasks], [0, {}]);
    const board = await app.call(L, "board_get", { workspace: "fresh" });
    assert.deepEqual([board.value.revision, board.value.board.tasks, board.value.cursor], [0, [], 0]);
    const fleet = await app.call(L, "fleet_get", { workspace: "fresh" });
    assert.equal(fleet.value.revision, 0);
  } finally {
    await app.stop();
  }
});

test("the first write to a workspace still creates its rows, and later reads see them", async () => {
  const app = await startApp();
  try {
    const applied = await app.call(SINGLE_TOKEN, "state_apply", { ...pre("w", 0, "k1"), clientProjectRoot: PROJECT_ROOT, command: upsert("T1") });
    assert.equal(applied.isError, false);
    assert.equal(count(app.db, "state_workspaces", "w"), 1);
    assert.equal((await app.call(SINGLE_TOKEN, "state_get", { workspace: "w" })).value.revision, 1);
  } finally {
    await app.stop();
  }
});
