import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const runtime = await import(pathToFileURL(join(scripts, "lib/loop-runtime.mjs")).href);

const STATE_FILE = ".agents/data/state/aidlc-state.json";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "aidlc-loop-checkpoint-"));
  cpSync(resolve("dist/assets/.agents/aidlc"), join(root, ".agents/aidlc"), { recursive: true });
  mkdirSync(join(root, ".agents/data/state"), { recursive: true });
  const taskId = "loop-test";
  const task = { id: taskId, title: "title-0", type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—", artifacts: { intent: `.agents/data/tasks/${taskId}/intent.md`, design: `.agents/data/tasks/${taskId}/design.md`, workplan: `.agents/data/tasks/${taskId}/workplan.md` }, decisions: [], tasks: [], evidence: [], createdAt: "2026-10-22T00:00:00.000Z", updatedAt: "2026-10-22T00:00:00.000Z" };
  writeFileSync(join(root, STATE_FILE), JSON.stringify({ schemaVersion: 4, tasks: { [taskId]: task }, archive: {} }));
  mkdirSync(join(root, ".agents/data/tasks", taskId), { recursive: true });
  writeFileSync(join(root, task.artifacts.intent), "## 📋 Problem\nA\n## 🗺️ Affected areas\nroot\n## 💭 Assumptions\nA\n## ❓ Open questions\nNone\n## 🎯 Scope\nA\n");
  return { root, taskId };
}

const setStatus = (root: string, taskId: string, status: string) => {
  const audit = status === "paused" ? ["--mode", "audited", "--reason", "checkpoint test", "--source", "test"] : [];
  execFileSync(process.execPath, [join(root, ".agents/aidlc/scripts/state.mjs"), "task", "status", taskId, "--status", status, ...audit, "--root", root]);
};

const BLOCKED = "clarify/blocked_on_user/G0_confirm";
const PAUSED = "clarify/paused/G0_confirm";
const ACTIVE = "clarify/active/G0_confirm";

/** Run one lead turn that toggles the task status and emits a lifecycle event at each given clock time; returns the in-turn checkpoint states and the final checkpoint. */
async function runTurn(times: number[]) {
  const { root, taskId } = fixture();
  try {
    let clock = 0;
    const states: string[] = [];
    const driver = async ({ onSessionId, onEvent }: any) => {
      onSessionId("session-1");
      for (const [index, at] of times.entries()) {
        clock = at;
        setStatus(root, taskId, index % 2 === 0 ? "paused" : "active");
        onEvent({ type: "lifecycle_command" });
        states.push(runtime.readLoopRecord(root, taskId).checkpoint?.state ?? "none");
      }
      setStatus(root, taskId, "blocked_on_user");
      return { sessionId: "session-1", resultText: "", diagnostics: [] };
    };
    const result = await runtime.runLoop({ root, taskId, agent: "codex", driver, now: () => clock });
    return { states, final: runtime.readLoopRecord(root, taskId).checkpoint, result };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("the in-turn checkpoint is written at most once per debounce window and the end of the turn always writes", async () => {
  const debounce = runtime.LEAD_CHECKPOINT_DEBOUNCE_MS;
  assert.equal(debounce, 10000);
  // Events at 1s, 2s and 10s fall in the first window (only the first writes); the event at 11s is a full window after 1s and writes.
  const { states, final, result } = await runTurn([1000, 2000, debounce, 1000 + debounce]);
  assert.equal(result.status, "gate");
  assert.deepEqual(states, [PAUSED, PAUSED, PAUSED, ACTIVE]);
  assert.equal(final.observations[0], "iteration 1", "the end-of-turn checkpoint replaced the in-turn one");
  assert.equal(final.state, BLOCKED);
});

test("events inside one window leave only the first in-turn checkpoint, and the end of the turn still records the latest", async () => {
  const { states, final } = await runTurn([0, 1]);
  assert.deepEqual(states, [PAUSED, PAUSED]);
  assert.equal(final.observations[0], "iteration 1");
  assert.equal(final.state, BLOCKED);
});
