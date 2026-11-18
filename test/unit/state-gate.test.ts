import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { approveAndAdvance, checkGate, gateView } from "../../src/state.js";
import { WORKER_TAGS_MAX } from "../../src/model.js";
import type { TaskState, WorkflowState } from "../../src/model.js";
import { acquireStateLock, closeTask, handoffTask, legacyG2WaitSource, nextAction, recordNoLessons, reopenTask, renderWorkplan, stampLegacyG2Waits, stateLockPath, supersedeTask, transitionTask, validateState } from "../../src/state.js";
// @ts-ignore -- dependency-free canonical implementation, typed here as untyped.
import * as smallCore from "../../assets/aidlc/scripts/lib/store.mjs";

const task = (): TaskState => ({
  id: "2026-0001-test", title: "Test task", type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal",
  areas: ["root"], branch: "—", artifacts: { intent: ".agents/data/tasks/2026-0001-test/intent.md", design: ".agents/data/tasks/2026-0001-test/design.md", workplan: ".agents/data/tasks/2026-0001-test/workplan.md" },
  decisions: [{ id: "D1", label: "Shape", status: "unresolved" }], tasks: [{ id: "T1", label: "Implement", status: "todo" }], evidence: [],
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
});

test("state machine enforces approvals, decisions, verification, and review", () => {
  const current = task(); const state: WorkflowState = { schemaVersion: 1, tasks: { [current.id]: current } };
  assert.throws(() => recordNoLessons(current, "too early", "unit test"), /active wrap/);
  assert.throws(() => transitionTask(state, current.id, "plan"), /G0 approval/);
  current.evidence.push({ kind: "approval", gate: "G0_confirm", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" });
  transitionTask(state, current.id, "plan");
  current.evidence.push({ kind: "approval", gate: "G1_review", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:02.000Z" });
  assert.throws(() => transitionTask(state, current.id, "build"), /unresolved/);
  current.decisions[0]!.status = "approved";
  transitionTask(state, current.id, "build");
  current.tasks[0]!.status = "done";
  assert.throws(() => transitionTask(state, current.id, "wrap"), /current-build verification/);
  current.evidence.push({ kind: "test", source: "npm test", result: "pass", recordedAt: "2026-01-01T00:00:03.000Z" });
  current.evidence.push({ kind: "review", source: "diff review", result: "pass", recordedAt: "2026-01-01T00:00:04.000Z" });
  current.evidence.push({ kind: "approval", gate: "G2_codereview", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:05.000Z" });
  transitionTask(state, current.id, "wrap");
  recordNoLessons(current, "No durable lesson", "unit test", "2026-01-01T00:00:06.000Z");
  transitionTask(state, current.id, "done");
  assert.equal(current.status, "done");
});

test("a gateless wrap wait routes back to run_phase instead of an unapprovable gate", () => {
  const current = task(); current.phase = "wrap"; current.gate = "none"; current.status = "blocked_on_user"; current.decisions[0]!.status = "approved"; current.tasks[0]!.status = "done";
  const action = nextAction(current);
  assert.equal(action.classification, "run_phase");
  assert.match(action.reason, /gateless/);
});

test("rendered workplans are deterministic and gate checks require artifacts/evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-state-"));
  try {
    const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.decisions[0]!.status = "approved"; current.tasks[0]!.status = "done";
    current.evidence.push({ kind: "approval", gate: "G1_review", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" });
    for (const path of Object.values(current.artifacts)) {
      mkdirSync(join(root, path!, ".."), { recursive: true });
      writeFileSync(join(root, path!), "artifact\n");
    }
    const state: WorkflowState = { schemaVersion: 1, tasks: { [current.id]: current } };
    assert.throws(() => gateView(current, checkGate(root, state, current.id, "G2_codereview")), /Latest post-G1 verification evidence must pass/);
    assert.match(renderWorkplan(current), /D1 — Shape/);
    assert.ok(checkGate(root, state, current.id, "G2_codereview").some((item) => item.code === "VERIFY_EVIDENCE"));
    current.evidence.push({ kind: "test", source: "test", result: "pass", recordedAt: new Date().toISOString() });
    current.evidence.push({ kind: "review", source: "review", result: "pass", recordedAt: new Date().toISOString() });
    assert.equal(checkGate(root, state, current.id, "G2_codereview").some((item) => item.level === "ERROR"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("G2 requires verification evidence for every affected area", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-areas-"));
  try {
    const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.areas = ["api", "web"]; current.decisions[0]!.status = "approved"; current.tasks[0]!.status = "done";
    current.evidence.push({ kind: "approval", gate: "G1_review", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" });
    for (const path of Object.values(current.artifacts)) { mkdirSync(join(root, path!, ".."), { recursive: true }); writeFileSync(join(root, path!), "artifact\n"); }
    current.evidence.push({ kind: "test", area: "api", source: "api test", result: "pass", recordedAt: new Date().toISOString() });
    current.evidence.push({ kind: "review", source: "review", result: "pass", recordedAt: new Date().toISOString() });
    const state: WorkflowState = { schemaVersion: 1, tasks: { [current.id]: current } };
    assert.match(checkGate(root, state, current.id, "G2_codereview").find((item) => item.code === "VERIFY_EVIDENCE")?.message ?? "", /web/);
    current.evidence.push({ kind: "lint", area: "web", source: "web lint", result: "pass", recordedAt: new Date().toISOString() });
    assert.equal(checkGate(root, state, current.id, "G2_codereview").some((item) => item.level === "ERROR"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("current-build verification uses append order and evaluates test and lint independently", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-latest-"));
  try {
    const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.decisions[0]!.status = "approved"; current.tasks[0]!.status = "done";
    for (const path of Object.values(current.artifacts)) { mkdirSync(join(root, path!, ".."), { recursive: true }); writeFileSync(join(root, path!), "artifact\n"); }
    current.evidence.push(
      { kind: "test", area: "root", source: "old pass", result: "pass", recordedAt: "2026-01-01T00:00:00.000Z" },
      { kind: "approval", gate: "G1_review", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" },
      { kind: "test", area: "root", source: "new pass", result: "pass", recordedAt: "2026-01-01T00:00:02.000Z" },
      { kind: "test", area: "root", source: "newer fail", result: "fail", recordedAt: "2026-01-01T00:00:03.000Z" },
      { kind: "review", source: "review", result: "pass", recordedAt: "2026-01-01T00:00:04.000Z" }
    );
    const state: WorkflowState = { schemaVersion: 1, tasks: { [current.id]: current } };
    assert.match(checkGate(root, state, current.id, "G2_codereview").find((item) => item.code === "VERIFY_EVIDENCE")?.message ?? "", /root/);
    current.evidence.push({ kind: "lint", area: "root", source: "latest lint pass", result: "pass", recordedAt: "2026-01-01T00:00:05.000Z" });
    current.evidence.push({ kind: "test", area: "root", source: "late append with old timestamp", result: "fail", recordedAt: "2026-01-01T00:00:04.500Z" });
    assert.equal(checkGate(root, state, current.id, "G2_codereview").some((item) => item.code === "VERIFY_EVIDENCE"), true);
    current.evidence.push({ kind: "test", area: "root", source: "latest appended test pass", result: "pass", recordedAt: "2026-01-01T00:00:04.250Z" });
    assert.equal(checkGate(root, state, current.id, "G2_codereview").some((item) => item.level === "ERROR"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("atomic gate approval is idempotent and exposes the next action", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-atomic-"));
  try {
    const current = task(); current.status = "blocked_on_user";
    mkdirSync(join(root, ".agents/data/tasks", current.id), { recursive: true });
    writeFileSync(join(root, current.artifacts.intent!), "## 📋 Problem\nx\n## 🗺️ Affected areas\nx\n## 💭 Assumptions\nx\n## ❓ Open questions\nnone\n## 🎯 Scope\nx\n");
    const state: WorkflowState = { schemaVersion: 1, tasks: { [current.id]: current } };
    assert.equal(nextAction(current).classification, "await_user");
    const first = approveAndAdvance(root, state, current.id, "G0_confirm", "explicit user approval", "2026-01-01T00:00:01.000Z");
    assert.equal(first.idempotent, false);
    assert.equal(first.task.phase, "plan");
    assert.equal(first.nextAction.classification, "run_phase");
    const second = approveAndAdvance(root, state, current.id, "G0_confirm", "retry", "2026-01-01T00:00:02.000Z");
    assert.equal(second.idempotent, true);
    assert.equal(current.evidence.filter((item) => item.gate === "G0_confirm").length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("build nextAction routes deterministically through every actionable item", () => {
  const current = task();
  current.phase = "build"; current.gate = "G2_codereview"; current.decisions[0]!.status = "approved";
  current.tasks = [
    { id: "T1", label: "First", status: "done" },
    { id: "T2", label: "Second", status: "todo" },
    { id: "T3", label: "Third", status: "in_progress" }
  ];
  const inProgress = nextAction(current);
  assert.equal(inProgress.classification, "run_phase");
  assert.equal(inProgress.itemId, "T3"); assert.equal(inProgress.remainingItems, 2);
  assert.match(inProgress.command ?? "", /--item T3$/);

  current.tasks[2]!.status = "done";
  const todo = nextAction(current);
  assert.equal(todo.itemId, "T2"); assert.equal(todo.remainingItems, 1);
  assert.match(todo.reason, /1 actionable item/);

  current.tasks[1]!.status = "deferred";
  const verify = nextAction(current);
  assert.equal(verify.classification, "run_phase"); assert.equal(verify.itemId, undefined); assert.equal(verify.remainingItems, 0);
  assert.match(verify.reason, /verification, adversarial review, and G2/);
});

test("state lock serializes local writers and only reclaims a stale dead owner", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-state-lock-"));
  try {
    const release = acquireStateLock(root);
    assert.throws(() => acquireStateLock(root, { timeoutMs: 5, retryMs: 1 }), /Timed out waiting for AI-DLC state lock/);
    const guardPath = join(root, ".agents/data/state/.aidlc-state.lock.guard");
    writeFileSync(guardPath, JSON.stringify({ token: "live-guard", pid: process.pid, createdAt: Date.now() }));
    release();
    assert.equal(existsSync(stateLockPath(root)), false);
    assert.equal(JSON.parse(readFileSync(guardPath, "utf8")).token, "live-guard");
    rmSync(guardPath);

    const path = stateLockPath(root);
    mkdirSync(join(root, ".agents/data/state"), { recursive: true });
    writeFileSync(path, JSON.stringify({ token: "dead-owner", pid: 999_999, createdAt: 0 }));
    const releaseStale = acquireStateLock(root, { timeoutMs: 20, retryMs: 1, staleMs: 0 });
    releaseStale();
    assert.equal(existsSync(path), false);

    writeFileSync(path, JSON.stringify({ token: "live-owner", pid: process.pid, createdAt: 0 }));
    assert.throws(() => acquireStateLock(root, { timeoutMs: 5, retryMs: 1, staleMs: 0 }), /Timed out waiting for AI-DLC state lock/);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).token, "live-owner");
    rmSync(path);

    const releaseReplaced = acquireStateLock(root);
    writeFileSync(path, JSON.stringify({ token: "replacement-owner", pid: process.pid, createdAt: Date.now() }));
    releaseReplaced();
    assert.equal(JSON.parse(readFileSync(path, "utf8")).token, "replacement-owner");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("state validation rejects phase-gate and done-status drift", () => {
  const current = task(); const state: WorkflowState = { schemaVersion: 1, tasks: { [current.id]: current } };
  assert.doesNotThrow(() => validateState(state));
  current.gate = "G1_review";
  assert.throws(() => validateState(state), /Invalid task state/);
  current.gate = "G0_confirm"; current.status = "done";
  assert.throws(() => validateState(state), /Invalid task fields/);
  current.status = "active"; current.evidence.push({ kind: "test", source: "bad time", result: "pass", recordedAt: "2026-01-01" });
  assert.throws(() => validateState(state), /Invalid evidence/);
});

test("durable handoff blocks invalid G2 approval guidance and close is terminal without claiming completion", () => {
  const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.decisions[0]!.status = "approved";
  const state: WorkflowState = { schemaVersion: 2, tasks: { [current.id]: current } };
  current.status = "blocked_on_user";
  assert.equal(nextAction(current).classification, "run_phase");
  assert.equal(nextAction(current).itemId, "T1");
  current.status = "active";
  handoffTask(state, current.id, "release_failed", "Claude release evidence failed", "user", "2026-01-01T00:00:01.000Z");
  const blocked = nextAction(current);
  assert.equal(blocked.classification, "blocked"); assert.equal(blocked.actions?.some((item) => item.id === "reopen_g1"), true); assert.equal(blocked.command, undefined);
  closeTask(state, current.id, "Stop bounded remediation", "user", "2026-01-01T00:00:02.000Z");
  const closed = nextAction(current);
  assert.equal(closed.classification, "terminal"); assert.equal(closed.outcome, "closed"); assert.equal(current.phase, "build");
  assert.equal(checkGate(".", state, current.id, "G2_codereview").some((item) => item.code === "TASK_TERMINAL"), true);
  assert.throws(() => approveAndAdvance(".", state, current.id, "G1_review", "retry"), /Terminal or handed-off/);
  assert.throws(() => transitionTask(state, current.id, "wrap"), /Terminal task/);
  assert.match(renderWorkplan(current), /Closure: Stop bounded remediation/);
});

test("supersede links a fresh successor atomically and rejects invalid or conflicting links", () => {
  const predecessor = task(); predecessor.phase = "build"; predecessor.gate = "G2_codereview"; predecessor.decisions[0]!.status = "approved";
  const successor = task(); successor.id = "2026-0002-successor"; successor.title = "Successor"; successor.artifacts = { intent: `.agents/data/tasks/${successor.id}/intent.md`, design: `.agents/data/tasks/${successor.id}/design.md`, workplan: `.agents/data/tasks/${successor.id}/workplan.md` };
  const state: WorkflowState = { schemaVersion: 2, tasks: { [predecessor.id]: predecessor, [successor.id]: successor } };
  supersedeTask(state, predecessor.id, successor.id, "Move release blocker", "user", "2026-01-01T00:00:01.000Z");
  assert.equal(predecessor.status, "superseded"); assert.equal(predecessor.successorTaskId, successor.id); assert.equal(successor.predecessorTaskId, predecessor.id);
  assert.equal(nextAction(predecessor).classification, "terminal"); assert.doesNotThrow(() => validateState(state));
  assert.equal(supersedeTask(state, predecessor.id, successor.id, "Move release blocker", "user"), predecessor);
  assert.throws(() => supersedeTask(state, predecessor.id, successor.id, "different", "user"), /different metadata/);
  successor.evidence.push({ kind: "approval", gate: "G0_confirm", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:02.000Z" }); successor.phase = "plan"; successor.gate = "G1_review";
  assert.doesNotThrow(() => validateState(state));
  const self = task(); const selfState: WorkflowState = { schemaVersion: 2, tasks: { [self.id]: self } };
  assert.throws(() => supersedeTask(selfState, self.id, self.id, "bad", "user"), /cannot be superseded/);
});

test("reopen G1 invalidates the prior approval before returning to plan", () => {
  const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.decisions[0]!.status = "approved";
  current.tasks = [{ id: "T1", label: "Rebuild", status: "done" }, { id: "T2", label: "Deferred", status: "deferred" }];
  current.evidence.push(
    { kind: "approval", gate: "G1_review", source: "old approval", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" },
    { kind: "approval", gate: "G2_codereview", source: "old approval", result: "pass", recordedAt: "2026-01-01T00:00:02.000Z" }
  );
  const state: WorkflowState = { schemaVersion: 2, tasks: { [current.id]: current } };
  handoffTask(state, current.id, "structural_change", "Lifecycle contract changed", "review", "2026-01-01T00:00:03.000Z");
  reopenTask(state, current.id, "plan", "Review new lifecycle", "user", "2026-01-01T00:00:04.000Z");
  assert.equal(current.phase, "plan"); assert.equal(current.gate, "G1_review"); assert.equal(current.status, "active"); assert.equal(current.handoff, undefined);
  assert.equal(current.evidence.at(-1)?.result, "fail");
  assert.deepEqual(current.tasks.map((item) => item.status), ["todo", "deferred"]);
  assert.throws(() => transitionTask(state, current.id, "build"), /G1 approval/);
  current.evidence.push({ kind: "approval", gate: "G1_review", source: "new approval after clock rollback", result: "pass", recordedAt: "2026-01-01T00:00:00.500Z" });
  transitionTask(state, current.id, "build"); current.tasks[0]!.status = "done";
  current.evidence.push(
    { kind: "test", area: "root", source: "new test", result: "pass", recordedAt: "2026-01-01T00:00:06.000Z" },
    { kind: "review", source: "new review", result: "pass", recordedAt: "2026-01-01T00:00:07.000Z" }
  );
  assert.throws(() => transitionTask(state, current.id, "wrap"), /Current-build G2 approval/);
  current.evidence.push({ kind: "approval", gate: "G2_codereview", source: "new approval", result: "pass", recordedAt: "2026-01-01T00:00:08.000Z" });
  assert.doesNotThrow(() => transitionTask(state, current.id, "wrap"));
});

test("self-transition is rejected without clearing a validated gate wait", () => {
  const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.status = "blocked_on_user";
  const state: WorkflowState = { schemaVersion: 3, tasks: { [current.id]: current }, archive: {} };
  assert.throws(() => transitionTask(state, current.id, "build"), /Cannot transition build → build/);
  assert.equal(current.status, "blocked_on_user"); assert.equal(current.phase, "build");
});

test("repair bounds force a durable handoff instead of endless repair loops", () => {
  const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.decisions[0]!.status = "approved"; current.tasks[0]!.status = "done";
  current.evidence.push({ kind: "approval", gate: "G1_review", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" });
  current.evidence.push({ kind: "test", area: "root", source: "npm test", result: "fail", recordedAt: "2026-01-01T00:00:02.000Z" });
  current.evidence.push({ kind: "test", area: "root", source: "npm test", result: "fail", recordedAt: "2026-01-01T00:00:03.000Z" });
  assert.equal(nextAction(current).classification, "run_phase");
  current.evidence.push({ kind: "lint", area: "root", source: "npm run lint", result: "fail", recordedAt: "2026-01-01T00:00:04.000Z" });
  const blocked = nextAction(current);
  assert.equal(blocked.classification, "blocked");
  assert.match(blocked.actions?.[0]!.command ?? "", /--kind repair_exhausted/);
  const diagnostics = checkGate("/nonexistent-root", { schemaVersion: 1, tasks: { [current.id]: current } }, current.id, "G2_codereview");
  assert.ok(diagnostics.some((item) => item.code === "REPAIR_BOUND"));
  current.evidence.push({ kind: "approval", gate: "G1_review", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:05.000Z" });
  assert.equal(nextAction(current).classification, "run_phase");
});

test("only a migration-stamped legacy G2 wait bypasses the repair bound, and the stamp is consumed on exit", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-legacy-g2-"));
  try {
    const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.status = "blocked_on_user"; current.decisions[0]!.status = "approved"; current.tasks[0]!.status = "done";
    current.evidence.push(
      { kind: "approval", gate: "G1_review", source: "human", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" },
      { kind: "test", area: "root", source: "test", result: "fail", recordedAt: "2026-01-01T00:00:02.000Z" },
      { kind: "test", area: "root", source: "test", result: "fail", recordedAt: "2026-01-01T00:00:03.000Z" },
      { kind: "lint", area: "root", source: "lint", result: "fail", recordedAt: "2026-01-01T00:00:04.000Z" },
      { kind: "test", area: "root", source: "test", result: "pass", recordedAt: "2026-01-01T00:00:05.000Z" },
      { kind: "lint", area: "root", source: "lint", result: "pass", recordedAt: "2026-01-01T00:00:06.000Z" },
      { kind: "review", source: "review", result: "pass", recordedAt: "2026-01-01T00:00:07.000Z" }
    );
    for (const path of Object.values(current.artifacts)) { const target = join(root, path!); mkdirSync(join(target, ".."), { recursive: true }); writeFileSync(target, "review artifact"); }
    const active = structuredClone(current); active.status = "active";
    assert.equal(nextAction(active).classification, "blocked");
    assert.ok(checkGate(root, { schemaVersion: 3, tasks: { [active.id]: active }, archive: {} }, active.id, "G2_codereview").some((item) => item.code === "REPAIR_BOUND"));

    // An exhausted wait without a migration stamp is no longer exempt: the bound blocks it.
    const state: WorkflowState = { schemaVersion: 4, tasks: { [current.id]: current }, archive: {} };
    assert.equal(nextAction(current).classification, "blocked");
    assert.ok(checkGate(root, state, current.id, "G2_codereview").some((item) => item.code === "REPAIR_BOUND"));

    // The migration stamps only qualifying pre-existing ready waits, deterministically from updatedAt.
    assert.deepEqual(stampLegacyG2Waits(state), [current.id]);
    assert.deepEqual(current.legacyG2Wait, { migratedAt: current.updatedAt, source: legacyG2WaitSource });
    assert.deepEqual(stampLegacyG2Waits(state), []);
    assert.doesNotThrow(() => validateState(state));
    assert.equal(nextAction(current).classification, "await_user");
    assert.doesNotMatch(checkGate(root, state, current.id, "G2_codereview").map((item) => item.code).join(","), /REPAIR_BOUND/);
    assert.equal(approveAndAdvance(root, state, current.id, "G2_codereview", "legacy human approval").task.phase, "wrap");
    assert.equal(current.legacyG2Wait, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("legacy G2 wait markers are schema-v4-only and valid only on a ready G2 wait", () => {
  const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.status = "blocked_on_user"; current.decisions[0]!.status = "approved"; current.tasks[0]!.status = "done";
  current.evidence.push(
    { kind: "approval", gate: "G1_review", source: "human", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" },
    { kind: "test", area: "root", source: "test", result: "pass", recordedAt: "2026-01-01T00:00:02.000Z" },
    { kind: "review", source: "review", result: "pass", recordedAt: "2026-01-01T00:00:03.000Z" }
  );
  current.legacyG2Wait = { migratedAt: current.updatedAt, source: legacyG2WaitSource };
  assert.doesNotThrow(() => validateState({ schemaVersion: 4, tasks: { [current.id]: current }, archive: {} }));
  assert.throws(() => validateState({ schemaVersion: 3, tasks: { [current.id]: current }, archive: {} }), /require schema v4/);
  const drifted = structuredClone(current); drifted.status = "active";
  assert.throws(() => validateState({ schemaVersion: 4, tasks: { [drifted.id]: drifted }, archive: {} }), /Invalid legacy G2 wait marker/);
  const malformed = structuredClone(current); malformed.legacyG2Wait = { migratedAt: "not-a-date", source: legacyG2WaitSource };
  assert.throws(() => validateState({ schemaVersion: 4, tasks: { [malformed.id]: malformed }, archive: {} }), /Invalid legacy G2 wait marker/);
  const state: WorkflowState = { schemaVersion: 4, tasks: { [current.id]: current }, archive: {} };
  handoffTask(state, current.id, "other", "operator pulled the wait", "user", "2026-01-01T00:00:04.000Z");
  assert.equal(current.legacyG2Wait, undefined);
});

test("two failed review passes exhaust the review bound", () => {
  const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.decisions[0]!.status = "approved"; current.tasks[0]!.status = "done";
  current.evidence.push({ kind: "approval", gate: "G1_review", source: "user", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" });
  current.evidence.push({ kind: "review", source: "diff review", result: "fail", recordedAt: "2026-01-01T00:00:02.000Z" });
  assert.equal(nextAction(current).classification, "run_phase");
  current.evidence.push({ kind: "review", source: "diff review", result: "fail", recordedAt: "2026-01-01T00:00:03.000Z" });
  const blocked = nextAction(current);
  assert.equal(blocked.classification, "blocked");
  assert.match(blocked.actions?.[0]!.command ?? "", /--kind review_exhausted/);
});

test("paused and handed-off tasks expose structured recovery actions", () => {
  const current = task(); current.phase = "build"; current.gate = "G2_codereview"; current.status = "paused";
  const paused = nextAction(current);
  assert.equal(paused.classification, "blocked");
  assert.deepEqual(paused.actions?.map((item) => item.id), ["resume", "record_handoff"]);
  current.handoff = { kind: "structural_change", reason: "replan", source: "human", recordedAt: "2026-01-01T00:00:01.000Z" };
  const handedOff = nextAction(current);
  assert.deepEqual(handedOff.actions?.map((item) => item.id), ["reopen_g1", "create_successor", "supersede", "close"]);
});

/* Parallel work partition (shared JS lifecycle core: store.mjs → lifecycle-core.mjs). */
const loadCore = async (): Promise<any> => import(join(process.cwd(), "dist/assets/.agents/aidlc/scripts/lib/store.mjs"));
const partitionTask = (items: TaskState["tasks"]): TaskState => ({ ...task(), phase: "plan", gate: "G1_review", status: "blocked_on_user", decisions: [], tasks: items });

test("owned paths overlap by path segment, not by string prefix", async () => {
  const core = await loadCore();
  assert.equal(core.pathOverlaps("src", "src/a.ts"), true);
  assert.equal(core.pathOverlaps("src/", "src/a.ts"), true);
  assert.equal(core.pathOverlaps("src/a.ts", "src/a.ts"), true);
  assert.equal(core.pathOverlaps("src", "srcx/a.ts"), false);
  assert.equal(core.pathOverlaps("docs/a.md", "docs/b.md"), false);
  assert.equal(core.pathsOverlap(["a", "b/c"], ["b"]), true);
  assert.equal(core.pathsOverlap([], ["b"]), false);
});

test("partition diagnostics flag concurrent overlap and missing scopes, but not dependency-ordered overlap", async () => {
  const core = await loadCore();
  const current = partitionTask([
    { id: "core", label: "core", status: "todo", ownedPaths: ["src/state"] },
    { id: "ui", label: "ui", status: "todo", ownedPaths: ["src/ui.ts"] },
    { id: "state-test", label: "after core", status: "todo", ownedPaths: ["src/state/items.ts"], dependsOn: ["mid"] },
    { id: "mid", label: "mid", status: "todo", ownedPaths: ["docs"], dependsOn: ["core"] },
    { id: "clash", label: "clash", status: "todo", ownedPaths: ["src/ui.ts/"] },
    { id: "loose", label: "no scope", status: "todo" },
    { id: "old", label: "done", status: "done", ownedPaths: ["src/ui.ts"] }
  ]);
  assert.deepEqual(core.concurrentItemPairs(current).some(([a, b]: any[]) => [a.id, b.id].sort().join() === "core,state-test"), false, "transitive dependency orders core before state-test");
  const strict = core.partitionDiagnostics(current, { strict: true });
  assert.deepEqual(strict.map((item: any) => `${item.level}:${item.code}`).sort(), ["ERROR:PARTITION_OVERLAP", "ERROR:PARTITION_SCOPE"]);
  assert.match(strict.find((item: any) => item.code === "PARTITION_OVERLAP").message, /ui and clash .*src\/ui\.ts/);
  assert.match(strict.find((item: any) => item.code === "PARTITION_SCOPE").message, /loose/);
  assert.ok(core.partitionDiagnostics(current, { strict: false }).every((item: any) => item.level === "WARN"));
});

test("selectBuildBatch picks a non-overlapping batch within capacity and defers the rest", async () => {
  const core = await loadCore();
  const current = { ...partitionTask([
    { id: "a", label: "a", status: "todo", ownedPaths: ["src/a.ts"] },
    { id: "b", label: "b", status: "todo", ownedPaths: ["src"] },
    { id: "c", label: "c", status: "todo", ownedPaths: ["docs"] },
    { id: "d", label: "d", status: "todo", ownedPaths: ["test"] },
    { id: "e", label: "e", status: "todo", ownedPaths: ["lib"] },
    { id: "f", label: "f", status: "todo" },
    { id: "g", label: "g", status: "todo", ownedPaths: ["assets"] }
  ]), phase: "build" as const, gate: "G2_codereview" as const, status: "active" as const };
  const batch = core.selectBuildBatch(current, { capacity: 3, busyPaths: ["lib/x.mjs"], exclude: ["g"] });
  assert.deepEqual(batch.selected, ["a", "c", "d"]);
  assert.deepEqual(batch.deferred, [
    { id: "b", reason: "overlaps a" },
    { id: "e", reason: "busy path held by an active assignment" },
    { id: "f", reason: "no owned paths" },
    { id: "g", reason: "unresolved assignment" }
  ]);
  assert.deepEqual(core.selectBuildBatch(current, { capacity: 1 }).deferred.find((item: any) => item.id === "c"), { id: "c", reason: "capacity" });
});

test("Approve plan gate enforces the partition only when the loop is enabled and still reports GATE_OK for warnings", async () => {
  const core = await loadCore();
  const root = mkdtempSync(join(tmpdir(), "aidlc-partition-"));
  const previous = process.env.MCP_FLEET_ENABLED;
  delete process.env.MCP_FLEET_ENABLED;
  try {
    const current = partitionTask([{ id: "a", label: "a", status: "todo", ownedPaths: ["src"] }, { id: "b", label: "b", status: "todo", ownedPaths: ["src/x.ts"] }]);
    const dir = join(root, ".agents/data/tasks", current.id); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "intent.md"), "# intent\n");
    writeFileSync(join(dir, "design.md"), "## 🧩 Solution per affected area\n## 📌 Spec traceability\n## 🔗 Cross-service contracts\n## ⚠️ Risks / edge cases\n");
    writeFileSync(join(dir, "workplan.md"), core.renderWorkplan(current));
    const state = { schemaVersion: 1, tasks: { [current.id]: current } };
    const codes = () => core.checkGate(root, state, current.id, "G1_review").map((item: any) => `${item.level}:${item.code}`);
    assert.deepEqual(codes(), ["WARN:PARTITION_OVERLAP", "INFO:GATE_OK"], "no config means loop off");
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ loop: { mode: "local" } }));
    assert.deepEqual(codes(), ["ERROR:PARTITION_OVERLAP"]);
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ loop: { mode: "off" } }));
    process.env.MCP_FLEET_ENABLED = "1";
    assert.deepEqual(codes(), ["ERROR:PARTITION_OVERLAP"], "a fleet-enabled coordination service is always strict");
    delete process.env.MCP_FLEET_ENABLED;
    writeFileSync(join(root, ".agents/config.json"), "{not json");
    assert.deepEqual(codes(), ["ERROR:PARTITION_OVERLAP"], "an unreadable config fails closed");
    current.tasks[1]!.dependsOn = ["a"];
    assert.deepEqual(codes(), ["INFO:GATE_OK"], "dependency-ordered overlap is allowed");
  } finally {
    if (previous === undefined) delete process.env.MCP_FLEET_ENABLED; else process.env.MCP_FLEET_ENABLED = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Approve plan warns when another unfinished task has open items owning overlapping paths", async () => {
  const core = await loadCore();
  const root = mkdtempSync(join(tmpdir(), "aidlc-cross-task-"));
  const previous = process.env.MCP_FLEET_ENABLED;
  delete process.env.MCP_FLEET_ENABLED;
  try {
    const current = partitionTask([{ id: "a", label: "a", status: "todo", ownedPaths: ["src/state"] }, { id: "b", label: "b", status: "todo", ownedPaths: ["docs"] }]);
    const dir = join(root, ".agents/data/tasks", current.id); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "intent.md"), "# intent\n");
    writeFileSync(join(dir, "design.md"), "## 🧩 Solution per affected area\n## 📌 Spec traceability\n## 🔗 Cross-service contracts\n## ⚠️ Risks / edge cases\n");
    writeFileSync(join(dir, "workplan.md"), core.renderWorkplan(current));
    const other = (status: string, itemStatus = "todo", paths = ["src/state/items.ts"]) => ({
      ...task(), id: "other", phase: "build", status, decisions: [], tasks: [{ id: "x", label: "x", status: itemStatus, ownedPaths: paths }]
    });
    const state: any = { schemaVersion: 1, tasks: { [current.id]: current } };
    const codes = () => core.checkGate(root, state, current.id, "G1_review").map((item: any) => `${item.level}:${item.code}`);
    assert.deepEqual(codes(), ["INFO:GATE_OK"], "single-task state is unchanged");
    state.tasks.other = other("active");
    assert.deepEqual(codes(), ["WARN:PARTITION_CROSS_TASK", "INFO:GATE_OK"]);
    const message = core.checkGate(root, state, current.id, "G1_review").find((item: any) => item.code === "PARTITION_CROSS_TASK").message;
    assert.match(message, /other .*\(x\).*\(a\).*src\/state; coordinate/);
    state.tasks.other = other("blocked_on_user");
    assert.deepEqual(codes(), ["WARN:PARTITION_CROSS_TASK", "INFO:GATE_OK"], "a task waiting at a gate still counts");
    state.tasks.other = other("paused");
    assert.deepEqual(codes(), ["WARN:PARTITION_CROSS_TASK", "INFO:GATE_OK"], "a paused task still counts");
    for (const status of ["done", "closed", "superseded"]) {
      state.tasks.other = other(status);
      assert.deepEqual(codes(), ["INFO:GATE_OK"], `${status} task is ignored`);
    }
    state.tasks.other = other("active", "done");
    assert.deepEqual(codes(), ["INFO:GATE_OK"], "settled items are ignored");
    state.tasks.other = other("active", "todo", ["test"]);
    assert.deepEqual(codes(), ["INFO:GATE_OK"], "disjoint paths are ignored");
    state.tasks.other = other("active");
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ loop: { mode: "local" } }));
    assert.deepEqual(codes(), ["WARN:PARTITION_CROSS_TASK", "INFO:GATE_OK"], "WARN even when the loop is strict");
    assert.deepEqual(core.checkGate(root, { schemaVersion: 1, tasks: { [current.id]: current } }, current.id, "G1_review").map((item: any) => item.code), ["GATE_OK"]);
  } finally {
    if (previous === undefined) delete process.env.MCP_FLEET_ENABLED; else process.env.MCP_FLEET_ENABLED = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("rendered workplan lines show owned paths and dependencies", async () => {
  const core = await loadCore();
  const markdown = core.renderWorkplan(partitionTask([{ id: "a", label: "Core", status: "todo", ownedPaths: ["src/a.ts", "test/a.test.ts"] }, { id: "b", label: "Docs", status: "done", ownedPaths: ["docs"], dependsOn: ["a"] }, { id: "c", label: "Plain", status: "todo" }]));
  assert.match(markdown, /- \[ \] a — Core — owns: src\/a\.ts, test\/a\.test\.ts\n/);
  assert.match(markdown, /- \[x\] b — Docs — owns: docs · after: a\n/);
  assert.match(markdown, /- \[ \] c — Plain\n/);
});

test("rendered workplan lines show required worker tags after paths and dependencies", async () => {
  const core = await loadCore();
  const markdown = core.renderWorkplan(partitionTask([{ id: "a", label: "Core", status: "todo", ownedPaths: ["src"], requires: ["gpu", "claude"] }, { id: "b", label: "Docs", status: "todo", ownedPaths: ["docs"], dependsOn: ["a"], requires: [] }]));
  assert.match(markdown, /- \[ \] a — Core — owns: src · requires: gpu, claude\n/);
  assert.match(markdown, /- \[ \] b — Docs — owns: docs · after: a\n/);
});

test("item requires is validated and stored like dependsOn and ownedPaths", async () => {
  const core = await loadCore();
  const current = partitionTask([]);
  core.setItem(current, "a", { status: "todo", ownedPaths: ["src"], requires: ["gpu", "db.v2"] }, "2026-01-02T00:00:00.000Z");
  assert.deepEqual(current.tasks[0]!.requires, ["gpu", "db.v2"]);
  core.setItem(current, "a", { status: "in_progress" });
  assert.deepEqual(current.tasks[0]!.requires, ["gpu", "db.v2"], "omitted requires leaves the tags unchanged");
  core.setItem(current, "a", { status: "todo", requires: [] });
  assert.deepEqual(current.tasks[0]!.requires, [], "an empty list clears the tags");
  core.setItem(current, "b", { status: "todo" });
  assert.equal("requires" in current.tasks[1]!, false, "a new item without requires has no field");
  const tooMany = Array.from({ length: WORKER_TAGS_MAX + 1 }, (_, index) => `t${index}`);
  for (const requires of [["gpu", "gpu"], ["-bad"], [""], [1], tooMany]) {
    assert.throws(() => core.readyTaskItems({ ...partitionTask([{ id: "x", label: "x", status: "todo", requires } as any]) }), /Invalid required worker tags/);
  }
  assert.throws(() => core.setItem(partitionTask([]), "x", { status: "todo", requires: ["bad tag"] }), /Invalid required worker tags/);
});

test("assignWorkers pairs items with the least-loaded unused worker carrying every required tag", async () => {
  const core = await loadCore();
  const workers = core.effectiveWorkers({ w1: "codex", w2: "claude", w3: "claude" }, { w2: ["gpu"], w3: ["gpu", "db"] });
  assert.deepEqual(workers, [{ id: "w1", tags: ["w1", "codex"] }, { id: "w2", tags: ["gpu", "w2", "claude"] }, { id: "w3", tags: ["gpu", "db", "w3", "claude"] }]);
  assert.deepEqual(core.effectiveWorkers({ w1: undefined }), [{ id: "w1", tags: ["w1"] }], "an unknown provider adds no provider tag");
  assert.deepEqual(core.assignWorkers([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], workers), {
    assigned: [{ itemId: "a", workerId: "w1" }, { itemId: "b", workerId: "w2" }, { itemId: "c", workerId: "w3" }],
    deferred: [{ id: "d", reason: "capacity" }]
  }, "no requirements keeps roster order");
  assert.deepEqual(core.assignWorkers([{ id: "a", requires: ["gpu"] }, { id: "b", requires: ["db"] }, { id: "c", requires: ["claude"] }, { id: "d", requires: ["tpu"] }, { id: "e", requires: ["w1"] }], workers), {
    assigned: [{ itemId: "a", workerId: "w2" }, { itemId: "b", workerId: "w3" }, { itemId: "e", workerId: "w1" }],
    deferred: [{ id: "c", reason: "capacity" }, { id: "d", reason: "no eligible worker" }]
  }, "implicit provider and ID tags count; an unknown tag has no eligible worker");
  assert.deepEqual(core.assignWorkers([{ id: "a", requires: ["gpu"] }], workers, { w2: 2, w3: 1 }).assigned, [{ itemId: "a", workerId: "w3" }], "the least-loaded eligible worker wins");
  assert.deepEqual(core.assignWorkers([{ id: "a", requires: ["gpu"] }], workers, { w2: 1, w3: 1 }).assigned, [{ itemId: "a", workerId: "w2" }], "ties keep roster order");
  assert.deepEqual(core.assignWorkers([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], workers, { w1: 1, w2: 0, w3: 0 }), {
    assigned: [{ itemId: "a", workerId: "w2" }, { itemId: "b", workerId: "w3" }, { itemId: "c", workerId: "w1" }],
    deferred: [{ id: "d", reason: "capacity" }]
  }, "no requirements: exactly the load then roster order result");
  assert.match(core.noEligibleWorkerError("t", [{ id: "d", requires: ["tpu", "gpu"] }]).message, /build item d \(requires tpu, gpu\)/);
});

test("assignWorkers keeps workers that later tagged items need free for them", async () => {
  const core = await loadCore();
  const gpuBox = { id: "a", tags: ["a", "gpu"] };
  const plain = { id: "b", tags: ["b"] };
  const other = { id: "c", tags: ["c", "gpu"] };
  assert.deepEqual(core.assignWorkers([{ id: "x" }, { id: "y", requires: ["gpu"] }], [gpuBox, plain]), {
    assigned: [{ itemId: "x", workerId: "b" }, { itemId: "y", workerId: "a" }],
    deferred: []
  }, "an item without requires leaves the only gpu worker to the later gpu item");
  assert.deepEqual(core.assignWorkers([{ id: "x" }, { id: "y", requires: ["gpu"] }, { id: "z", requires: ["gpu"] }], [gpuBox, plain, other]), {
    assigned: [{ itemId: "x", workerId: "b" }, { itemId: "y", workerId: "a" }, { itemId: "z", workerId: "c" }],
    deferred: []
  }, "two later items needing the same tag keep both tagged workers free");
  assert.deepEqual(core.assignWorkers([{ id: "x" }, { id: "y", requires: ["gpu"] }], [gpuBox, plain], { b: 5 }).assigned, [{ itemId: "x", workerId: "b" }, { itemId: "y", workerId: "a" }], "later demand outranks load");
  const d = { id: "d", tags: ["d"] };
  assert.deepEqual(core.assignWorkers([{ id: "x" }, { id: "y", requires: ["gpu"] }], [gpuBox, plain, d], { b: 2, d: 1 }).assigned, [{ itemId: "x", workerId: "d" }, { itemId: "y", workerId: "a" }], "load decides among equal later demand");
  assert.deepEqual(core.assignWorkers([{ id: "x" }, { id: "y", requires: ["gpu"] }], [gpuBox, plain, d], { b: 1, d: 1 }).assigned, [{ itemId: "x", workerId: "b" }, { itemId: "y", workerId: "a" }], "roster order breaks remaining ties");
  assert.deepEqual(core.assignWorkers([{ id: "x" }, { id: "y", requires: ["gpu"] }], [gpuBox]), {
    assigned: [{ itemId: "x", workerId: "a" }],
    deferred: [{ id: "y", reason: "capacity" }]
  }, "capacity defer unchanged when no other worker exists");
  assert.deepEqual(core.assignWorkers([{ id: "x", requires: ["tpu"] }], [gpuBox]).deferred, [{ id: "x", reason: "no eligible worker" }]);
});

test("assignWorkers weights later demand by scarcity and never assigns fewer items than least-loaded-first", async () => {
  const core = await loadCore();
  const roster = [{ id: "Q", tags: ["Q", "q"] }, { id: "P", tags: ["P", "p"] }, { id: "R", tags: ["R", "q"] }, { id: "S", tags: ["S", "q"] }];
  assert.deepEqual(core.assignWorkers([{ id: "X" }, { id: "Y", requires: ["p"] }, { id: "W1", requires: ["q"] }, { id: "W2", requires: ["q"] }], roster), {
    assigned: [{ itemId: "X", workerId: "Q" }, { itemId: "Y", workerId: "P" }, { itemId: "W1", workerId: "R" }, { itemId: "W2", workerId: "S" }],
    deferred: []
  }, "the q items have three candidates, the p item only one");
  assert.deepEqual(core.assignWorkers([{ id: "X" }, { id: "Y", requires: ["gpu"] }], [{ id: "A", tags: ["A", "gpu"] }, { id: "B", tags: ["B"] }]).assigned, [{ itemId: "X", workerId: "B" }, { itemId: "Y", workerId: "A" }]);
  const previousRule = (items: any[], workers: any[], load: Record<string, number>) => {
    const used = new Set<string>();
    const assigned: any[] = [];
    for (const item of items) {
      const eligible = workers.filter((w) => (item.requires ?? []).every((t: string) => w.tags.includes(t)));
      let best: any;
      for (const w of eligible.filter((e) => !used.has(e.id))) if (!best || (load[w.id] ?? 0) < (load[best.id] ?? 0)) best = w;
      if (best) { used.add(best.id); assigned.push({ itemId: item.id, workerId: best.id }); }
    }
    return assigned;
  };
  let seed = 12345;
  const rand = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % n; };
  const tags = ["t0", "t1", "t2"];
  for (let round = 0; round < 3000; round += 1) {
    const workers = Array.from({ length: 1 + rand(5) }, (_, index) => ({ id: `w${index}`, tags: [`w${index}`, ...tags.filter(() => rand(2) === 1)] }));
    const load: Record<string, number> = {};
    for (const w of workers) load[w.id] = rand(3);
    const tagged = round % 2 === 0;
    const items = Array.from({ length: 1 + rand(6) }, (_, index) => ({ id: `i${index}`, ...(tagged && rand(2) ? { requires: tags.filter(() => rand(3) === 0).slice(0, 2) } : {}) }));
    const result = core.assignWorkers(items, workers, load);
    const previous = previousRule(items, workers, load);
    assert.ok(result.assigned.length >= previous.length, `never fewer assignments (round ${round})`);
    assert.equal(result.assigned.length + result.deferred.length, items.length);
    assert.equal(new Set(result.assigned.map((a: any) => a.workerId)).size, result.assigned.length, "one item per worker");
    if (!items.some((item: any) => item.requires?.length)) assert.deepEqual(result.assigned, previous, `no requires: identical (round ${round})`);
  }
});

/** Reference oracle: the `assignWorkers` implementation before the precomputation (recomputes eligibility and demand per call). */
const oracleSatisfies = (worker: any, requires: string[] = []) => requires.every((tag) => worker.tags.includes(tag));
const oracleGcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : oracleGcd(b, a % b));
const oracleScale = (count: number) => {
  let scale = 1n;
  for (let k = 2n; k <= BigInt(count); k += 1n) scale = (scale / oracleGcd(scale, k)) * k;
  return scale;
};
const oracleLaterDemand = (worker: any, laterItems: any[], workers: any[], scale: bigint) => {
  let demand = 0n;
  for (const item of laterItems) {
    if (!item.requires?.length || !oracleSatisfies(worker, item.requires)) continue;
    demand += scale / BigInt(workers.filter((entry) => oracleSatisfies(entry, item.requires)).length);
  }
  return demand;
};
const oracleLeastLoaded = (candidates: any[], load: Record<string, number>) => {
  let best: any;
  for (const worker of candidates) if (!best || (load[worker.id] ?? 0) < (load[best.id] ?? 0)) best = worker;
  return best;
};
const oraclePickConstrainedLast = (candidates: any[], laterItems: any[], load: Record<string, number>, workers: any[]) => {
  const scale = oracleScale(workers.length);
  let best: any;
  let bestDemand = 0n;
  for (const worker of candidates) {
    const demand = oracleLaterDemand(worker, laterItems, workers, scale);
    if (!best || demand < bestDemand || (demand === bestDemand && (load[worker.id] ?? 0) < (load[best.id] ?? 0))) { best = worker; bestDemand = demand; }
  }
  return best;
};
const oracleGreedy = (items: any[], workers: any[], choose: (candidates: any[], later: any[]) => any) => {
  const used = new Set<string>();
  const assigned: any[] = [];
  const deferred: any[] = [];
  items.forEach((item, index) => {
    const eligible = workers.filter((worker) => oracleSatisfies(worker, item.requires));
    if (!eligible.length) { deferred.push({ id: item.id, reason: "no eligible worker" }); return; }
    const worker = choose(eligible.filter((entry) => !used.has(entry.id)), items.slice(index + 1));
    if (!worker) { deferred.push({ id: item.id, reason: "capacity" }); return; }
    used.add(worker.id);
    assigned.push({ itemId: item.id, workerId: worker.id });
  });
  return { assigned, deferred };
};
const oracleAssignWorkers = (items: any[], workers: any[], load: Record<string, number> = {}) => {
  const constrained = oracleGreedy(items, workers, (candidates, later) => oraclePickConstrainedLast(candidates, later, load, workers));
  const previous = oracleGreedy(items, workers, (candidates) => oracleLeastLoaded(candidates, load));
  return previous.assigned.length > constrained.assigned.length ? previous : constrained;
};

const DIFFERENTIAL_ROUNDS = 4000;
const DIFFERENTIAL_SEED = 20260718;
const DIFFERENTIAL_TAGS = ["t0", "t1", "t2", "t3"];

test("assignWorkers gives exactly the result of the reference implementation on seeded random inputs", async () => {
  const core = await loadCore();
  let seed = DIFFERENTIAL_SEED;
  const rand = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
  for (let round = 0; round < DIFFERENTIAL_ROUNDS; round += 1) {
    const workers = Array.from({ length: 1 + rand(8) }, (_, index) => ({ id: `w${index}`, tags: [`w${index}`, ...DIFFERENTIAL_TAGS.filter(() => rand(2) === 1)] }));
    const load: Record<string, number> = {};
    for (const w of workers) if (rand(4) !== 0) load[w.id] = rand(4);
    const items = Array.from({ length: rand(13) }, (_, index) => {
      const kind = rand(6);
      if (kind === 0) return { id: `i${index}` };
      if (kind === 1) return { id: `i${index}`, requires: [] as string[] };
      if (kind === 2) return { id: `i${index}`, requires: ["nobody-has-this"] };
      if (kind === 3) return { id: `i${index}`, requires: [`w${rand(9)}`] };
      return { id: `i${index}`, requires: DIFFERENTIAL_TAGS.filter(() => rand(3) === 0).slice(0, 1 + rand(3)) };
    });
    assert.deepEqual(core.assignWorkers(items, workers, load), oracleAssignWorkers(items, workers, load), `round ${round}`);
  }
});

test("assignWorkers checks tags a number of times that grows linearly with the item count", async () => {
  const core = await loadCore();
  const ROSTER_SIZE = 12;
  const SLACK = 64;
  const ITEM_COUNT = 40;
  const REQUIRED = "shared";
  let calls = 0;
  class CountingTags extends Array<string> {
    override includes(value: string, from?: number) { calls += 1; return super.includes(value, from); }
  }
  const roster = () => Array.from({ length: ROSTER_SIZE }, (_, index) => {
    const tags = new CountingTags();
    tags.push(`w${index}`, REQUIRED);
    return { id: `w${index}`, tags };
  });
  const items = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `i${index}`, requires: [REQUIRED] }));
  const count = (run: (workers: any[], list: any[]) => unknown, n: number) => { calls = 0; run(roster(), items(n)); return calls; };
  const actual = (workers: any[], list: any[]) => core.assignWorkers(list, workers);
  const oracle = (workers: any[], list: any[]) => oracleAssignWorkers(list, workers);
  const single = count(actual, ITEM_COUNT);
  const double = count(actual, 2 * ITEM_COUNT);
  assert.ok(single > 0, "the counter observes tag checks");
  assert.ok(double <= 2 * single + SLACK, `2N items cost ${double} checks, N items ${single}`);
  assert.ok(double * ITEM_COUNT < count(oracle, 2 * ITEM_COUNT), "far fewer checks than the reference implementation");
});

/* Small-change track: one human confirmation at Confirm requirements also records Approve plan. */
const { buildBoundary, formatGateView, setTaskTrackStandard }: any = smallCore;
const INTENT_TEXT = "## 📋 Problem\nx\n## 🗺️ Affected areas\nx\n## 💭 Assumptions\nx\n## ❓ Open questions\nnone\n## 🎯 Scope\nx\n";
const DESIGN_TEXT = "## 🧩 Solution per affected area\nx\n## 📌 Spec traceability\nx\n## 🔗 Cross-service contracts\nnone\n## ⚠️ Risks / edge cases\nx\n";
const COMBINED_AT = "2026-01-01T00:00:01.000Z";

/** A small-track task waiting at Confirm requirements with intent, design, workplan and a resolved decision. */
const smallFixture = (smallChange: unknown = { enabled: true }) => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-small-"));
  const current = task();
  current.track = "small"; current.status = "blocked_on_user"; current.decisions[0]!.status = "approved"; current.tasks[0]!.ownedPaths = ["src"];
  mkdirSync(join(root, ".agents/data/tasks", current.id), { recursive: true });
  writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ schemaVersion: 2, smallChange }));
  writeFileSync(join(root, current.artifacts.intent!), INTENT_TEXT);
  writeFileSync(join(root, current.artifacts.design!), DESIGN_TEXT);
  writeFileSync(join(root, current.artifacts.workplan!), "# Workplan\n");
  const state: WorkflowState = { schemaVersion: 4, tasks: { [current.id]: current }, archive: {} };
  return { root, current, state };
};
const codes = (diagnostics: Array<{ code: string; level: string }>, level?: string): string[] =>
  diagnostics.filter((item) => level === undefined || item.level === level).map((item) => item.code);
const approvals = (current: TaskState) => current.evidence.filter((item) => item.kind === "approval");
const withEnv = <T>(name: string, value: string, run: () => T): T => {
  const previous = process.env[name];
  process.env[name] = value;
  try { return run(); } finally { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; }
};

test("state validation accepts a task with or without track and rejects an unknown track", () => {
  const current = task();
  assert.doesNotThrow(() => validateState({ schemaVersion: 4, tasks: { [current.id]: current }, archive: {} }));
  current.track = "small";
  assert.doesNotThrow(() => validateState({ schemaVersion: 4, tasks: { [current.id]: current }, archive: {} }));
  (current as unknown as { track: string }).track = "tiny";
  assert.throws(() => validateState({ schemaVersion: 4, tasks: { [current.id]: current }, archive: {} }), /Invalid task track/);
});

test("small track: the Confirm requirements check also runs every Approve plan check", () => {
  const { root, current, state } = smallFixture();
  try {
    const passing = checkGate(root, state, current.id, "G0_confirm");
    assert.deepEqual(codes(passing, "ERROR"), []);
    assert.ok(codes(passing).includes("SMALL_CHANGE_COMBINED"));
    assert.equal(passing.at(-1)?.code, "GATE_OK");
    current.decisions[0]!.status = "unresolved";
    assert.ok(codes(checkGate(root, state, current.id, "G0_confirm"), "ERROR").includes("UNRESOLVED_DECISION"));
    current.decisions[0]!.status = "approved";
    writeFileSync(join(root, current.artifacts.design!), "## 🧩 Solution per affected area\nx\n");
    assert.ok(codes(checkGate(root, state, current.id, "G0_confirm"), "ERROR").includes("DESIGN_HEADING"));
    rmSync(join(root, current.artifacts.design!));
    const missing = checkGate(root, state, current.id, "G0_confirm");
    assert.deepEqual(codes(missing, "ERROR"), ["ARTIFACT_MISSING"]);
    assert.match(missing.find((item) => item.code === "ARTIFACT_MISSING")!.message, /design\.md/);
    delete current.tasks[0]!.ownedPaths;
    assert.ok(codes(checkGate(root, state, current.id, "G0_confirm"), "WARN").includes("PARTITION_SCOPE"));
    delete current.track;
    assert.deepEqual(codes(checkGate(root, state, current.id, "G0_confirm"), "ERROR"), [], "a standard Confirm requirements check is unchanged");
    assert.equal(codes(checkGate(root, state, current.id, "G0_confirm")).includes("SMALL_CHANGE_COMBINED"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: Confirm requirements fails with a conversion hint once the small-track conditions no longer hold", () => {
  const cases = [
    { label: "config disabled", smallChange: { enabled: false }, risk: "normal", fleet: false },
    { label: "enabled omitted", smallChange: {}, risk: "low", fleet: false },
    { label: "risk raised", smallChange: { enabled: true }, risk: "high", fleet: false },
    { label: "fleet authority", smallChange: { enabled: true }, risk: "normal", fleet: true }
  ] as const;
  for (const { label, smallChange, risk, fleet } of cases) {
    const { root, current, state } = smallFixture(smallChange);
    try {
      current.risk = risk;
      const check = () => checkGate(root, state, current.id, "G0_confirm");
      const diagnostics = fleet ? withEnv("AIDLC_FLEET_URL", "https://fleet.example/mcp", check) : check();
      const error = diagnostics.find((item) => item.code === "SMALL_CHANGE_INELIGIBLE");
      assert.equal(error?.level, "ERROR", label);
      assert.match(error!.message, new RegExp(`task track ${current.id} --standard`), label);
      const approve = () => approveAndAdvance(root, state, current.id, "G0_confirm", "ok", COMBINED_AT);
      assert.throws(() => (fleet ? withEnv("AIDLC_FLEET_URL", "https://fleet.example/mcp", approve) : approve()), /small track no longer applies/, label);
      assert.equal(current.evidence.length, 0, label);
      assert.equal(current.phase, "clarify", label);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  const { root, current, state } = smallFixture();
  try {
    writeFileSync(join(root, ".agents/config.json"), "{ corrupt");
    assert.ok(codes(checkGate(root, state, current.id, "G0_confirm"), "ERROR").includes("SMALL_CHANGE_INELIGIBLE"), "a corrupt config reads as disabled");
    rmSync(join(root, ".agents/config.json"));
    assert.ok(codes(checkGate(root, state, current.id, "G0_confirm"), "ERROR").includes("SMALL_CHANGE_INELIGIBLE"), "a missing config reads as disabled");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: one approval records G0 and G1, lands in build and stays idempotent", () => {
  const { root, current, state } = smallFixture();
  try {
    const view = gateView(current, checkGate(root, state, current.id, "G0_confirm"));
    assert.match(view.title, /Confirm requirements \+ Approve plan \(small change\)/);
    assert.match(view.action, /approve the plan/);
    assert.match(view.action, /Review implementation still needs its own approval/);
    assert.equal(view.track, "small");
    assert.deepEqual(view.approves, ["G0_confirm", "G1_review"]);
    assert.match(formatGateView(current, checkGate(root, state, current.id, "G0_confirm")), /Approve plan \(small change\)/);
    const first = approveAndAdvance(root, state, current.id, "G0_confirm", "ok", COMBINED_AT);
    assert.equal(first.idempotent, false);
    assert.equal(current.phase, "build"); assert.equal(current.gate, "G2_codereview"); assert.equal(current.status, "active");
    assert.deepEqual(approvals(current), [
      { kind: "approval", gate: "G0_confirm", result: "pass", source: "ok", recordedAt: COMBINED_AT },
      { kind: "approval", gate: "G1_review", result: "pass", source: "ok (small change: combined confirmation)", recordedAt: COMBINED_AT }
    ]);
    assert.equal(buildBoundary(current), 1);
    assert.equal(first.nextAction.classification, "run_phase");
    assert.equal(first.nextAction.phase, "build");
    assert.doesNotThrow(() => validateState(state));
    const again = approveAndAdvance(root, state, current.id, "G0_confirm", "ok again", "2026-01-01T00:00:02.000Z");
    assert.equal(again.idempotent, true);
    const plan = approveAndAdvance(root, state, current.id, "G1_review", "approve", "2026-01-01T00:00:03.000Z");
    assert.equal(plan.idempotent, true);
    assert.equal(approvals(current).length, 2, "repeats record nothing");
    assert.equal(current.track, "small", "the task keeps its track for the Review implementation guard");
    assert.throws(() => approveAndAdvance(root, state, current.id, "G2_codereview", "ok", "2026-01-01T00:00:04.000Z"), /blocked_on_user at G2_codereview/, "Review implementation is never combined");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: a standard task at Confirm requirements still advances only to plan", () => {
  const { root, current, state } = smallFixture();
  try {
    delete current.track;
    const view = gateView(current, checkGate(root, state, current.id, "G0_confirm"));
    assert.equal(view.title, "Review step · Confirm requirements");
    assert.equal("track" in view, false);
    approveAndAdvance(root, state, current.id, "G0_confirm", "ok", COMBINED_AT);
    assert.equal(current.phase, "plan");
    assert.deepEqual(approvals(current).map((item) => item.gate), ["G0_confirm"]);
    assert.equal("track" in current, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: task track --standard converts only while in clarify", () => {
  const { root, current, state } = smallFixture();
  try {
    setTaskTrackStandard(state, current.id, "user asked for a full plan", COMBINED_AT);
    assert.equal("track" in current, false);
    assert.match(current.evidence.at(-1)!.detail!, /Converted to the standard track/);
    const evidenceCount = current.evidence.length;
    setTaskTrackStandard(state, current.id, "repeat", COMBINED_AT);
    assert.equal(current.evidence.length, evidenceCount, "an already-standard task is unchanged");
    approveAndAdvance(root, state, current.id, "G0_confirm", "ok", COMBINED_AT);
    assert.equal(current.phase, "plan", "the converted task needs a separate Approve plan");
    current.track = "small";
    assert.throws(() => setTaskTrackStandard(state, current.id, "late", COMBINED_AT), /only in clarify/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: a loop-owned task falls back to separate approvals with a warning", () => {
  const { root, current, state } = smallFixture();
  try {
    mkdirSync(join(root, ".agents/data/tasks", current.id, "runtime"), { recursive: true });
    writeFileSync(join(root, ".agents/data/tasks", current.id, "runtime/intake.json"), "{}");
    rmSync(join(root, current.artifacts.design!));
    const diagnostics = checkGate(root, state, current.id, "G0_confirm");
    assert.deepEqual(codes(diagnostics, "ERROR"), [], "plan checks are not part of the fallback");
    assert.ok(codes(diagnostics, "WARN").includes("SMALL_CHANGE_FALLBACK"));
    assert.equal(codes(diagnostics).includes("SMALL_CHANGE_COMBINED"), false);
    assert.equal(gateView(current, diagnostics).title, "Review step · Confirm requirements");
    approveAndAdvance(root, state, current.id, "G0_confirm", "ok", COMBINED_AT);
    assert.equal(current.phase, "plan");
    assert.deepEqual(approvals(current).map((item) => item.gate), ["G0_confirm"]);
    assert.equal("track" in current, false, "from here the task is standard");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: reopening the plan returns the task to the standard track", () => {
  const current = task(); current.track = "small"; current.phase = "build"; current.gate = "G2_codereview"; current.decisions[0]!.status = "approved";
  current.evidence.push({ kind: "approval", gate: "G1_review", source: "ok (small change: combined confirmation)", result: "pass", recordedAt: COMBINED_AT });
  const state: WorkflowState = { schemaVersion: 4, tasks: { [current.id]: current }, archive: {} };
  handoffTask(state, current.id, "structural_change", "Outgrew the small track", "review", "2026-01-01T00:00:02.000Z");
  reopenTask(state, current.id, "plan", "Needs a full plan", "user", "2026-01-01T00:00:03.000Z");
  assert.equal(current.gate, "G1_review");
  assert.equal("track" in current, false);
});

const GIT_IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false"];
const git = (root: string, ...args: string[]): string =>
  execFileSync("git", [...GIT_IDENTITY, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A small-track task ready for Review implementation in a fresh git repository whose base commit holds the config and artifacts. */
const smallBuildFixture = (maxFiles: number) => {
  const fixture = smallFixture({ enabled: true, maxFiles });
  const { root, current } = fixture;
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.txt"), "a\n");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  current.baseCommit = git(root, "rev-parse", "HEAD");
  current.phase = "build"; current.gate = "G2_codereview"; current.tasks[0]!.status = "done";
  current.evidence.push(
    { kind: "approval", gate: "G0_confirm", source: "ok", result: "pass", recordedAt: COMBINED_AT },
    { kind: "approval", gate: "G1_review", source: "ok (small change: combined confirmation)", result: "pass", recordedAt: COMBINED_AT },
    { kind: "test", source: "npm test", result: "pass", recordedAt: "2026-01-01T00:00:02.000Z" },
    { kind: "review", source: "diff review", result: "pass", recordedAt: "2026-01-01T00:00:03.000Z" }
  );
  return fixture;
};
const g2Exceeded = (root: string, state: WorkflowState, id: string) =>
  checkGate(root, state, id, "G2_codereview").filter((item) => item.code === "SMALL_CHANGE_EXCEEDED");

test("small track: Review implementation passes while the change stays within the configured file limit", () => {
  const { root, current, state } = smallBuildFixture(2);
  try {
    writeFileSync(join(root, "src/a.txt"), "changed\n");
    writeFileSync(join(root, "src/b.txt"), "new\n");
    writeFileSync(join(root, current.artifacts.workplan!), "# Workplan (rewritten)\n");
    const diagnostics = checkGate(root, state, current.id, "G2_codereview");
    assert.deepEqual(codes(diagnostics, "ERROR"), [], "two files, and lifecycle data under .agents/data is not counted");
    assert.equal(diagnostics.at(-1)?.code, "GATE_OK");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: Review implementation fails when the change outgrows the track", () => {
  const { root, current, state } = smallBuildFixture(2);
  try {
    for (const name of ["a", "b", "c"]) writeFileSync(join(root, `src/${name}.txt`), `${name} changed\n`);
    const [overLimit] = g2Exceeded(root, state, current.id);
    assert.equal(overLimit?.level, "ERROR");
    assert.match(overLimit!.message, /3 files changed, more than smallChange\.maxFiles 2/);
    assert.match(overLimit!.message, new RegExp(`task reopen ${current.id} --to plan`));
    delete current.track;
    assert.deepEqual(g2Exceeded(root, state, current.id), [], "a standard task has no file limit");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: Review implementation fails on protected and migration paths", () => {
  const paths = [".agents/config.json", "assets/aidlc/schemas/state.schema.json", "db/migrations/001.sql", "Migrations/001.cs", "db/Migrations/1.sql"];
  for (const path of paths) {
    const { root, current, state } = smallBuildFixture(3);
    try {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), "{}\n");
      const [forbidden] = g2Exceeded(root, state, current.id);
      assert.ok(forbidden?.message.includes(`protected paths changed: ${path}`), `${path}: ${forbidden?.message}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("small track: migration directories match in any letter case; the other protected prefixes stay exact", () => {
  const { isSmallChangeForbiddenPath }: any = smallCore;
  for (const path of ["db/MIGRATIONS/1.sql", "Migrate/x.ts", "a/Migration/b/c.sql", ".agents/aidlc/x.md", "assets/aidlc/schemas/a.json"]) {
    assert.equal(isSmallChangeForbiddenPath(path), true, path);
  }
  for (const path of [".Agents/aidlc/x.md", "Assets/aidlc/schemas/a.json", "src/migrations.ts", "docs/migration-guide.md"]) {
    assert.equal(isSmallChangeForbiddenPath(path), false, path);
  }
});

/** A small-track fixture whose `.agents/` is gitignored: config and workflow files are invisible to `git diff`. */
const ignoredAgentsFixture = () => {
  const fixture = smallFixture({ enabled: true, maxFiles: 3 });
  const { root, current } = fixture;
  writeFileSync(join(root, ".gitignore"), ".agents/\n");
  mkdirSync(join(root, ".agents/aidlc/scripts"), { recursive: true });
  writeFileSync(join(root, ".agents/aidlc/scripts/state.mjs"), "// installed\n");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/a.txt"), "a\n");
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  current.baseCommit = git(root, "rev-parse", "HEAD");
  const now = Date.now();
  current.createdAt = new Date(now - 60_000).toISOString();
  const before = new Date(now - 120_000);
  for (const path of [".agents/config.json", ".agents/aidlc/scripts/state.mjs"]) utimesSync(join(root, path), before, before);
  current.phase = "build"; current.gate = "G2_codereview"; current.tasks[0]!.status = "done";
  current.evidence.push(
    { kind: "approval", gate: "G0_confirm", source: "ok", result: "pass", recordedAt: COMBINED_AT },
    { kind: "approval", gate: "G1_review", source: "ok (small change: combined confirmation)", result: "pass", recordedAt: COMBINED_AT },
    { kind: "test", source: "npm test", result: "pass", recordedAt: "2026-01-01T00:00:02.000Z" },
    { kind: "review", source: "diff review", result: "pass", recordedAt: "2026-01-01T00:00:03.000Z" }
  );
  return fixture;
};

test("small track: Review implementation sees gitignored protected files modified after the task was created", () => {
  for (const path of [".agents/config.json", ".agents/aidlc/scripts/state.mjs"]) {
    const { root, current, state } = ignoredAgentsFixture();
    try {
      writeFileSync(join(root, current.artifacts.workplan!), "# Workplan (rewritten)\n");
      assert.deepEqual(g2Exceeded(root, state, current.id), [], "untouched ignored files and lifecycle data pass");
      writeFileSync(join(root, path), path.endsWith(".json") ? JSON.stringify({ schemaVersion: 2, smallChange: { enabled: true, maxFiles: 20 } }) : "// edited\n");
      const [forbidden] = g2Exceeded(root, state, current.id);
      assert.ok(forbidden?.message.includes(`protected paths changed: ${path}`), `${path}: ${forbidden?.message}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  const { root, current, state } = ignoredAgentsFixture();
  try {
    current.createdAt = "not a timestamp";
    assert.match(g2Exceeded(root, state, current.id)[0]?.message ?? "", /cannot be computed \(the task has no valid createdAt\)/, "fails closed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: the ignored-file check covers every ignored workflow file except local data", async () => {
  const { IGNORED_LISTING_PATHSPEC }: any = await import("../../assets/aidlc/scripts/lib/core/small-change.mjs");
  assert.deepEqual(IGNORED_LISTING_PATHSPEC, [".agents/", "assets/aidlc/schemas/", ":(exclude).agents/data/", ":(exclude).agents/loop.env"]);
  const managed = [".agents/skills/x/SKILL.md", ".agents/rules/aidlc.md", ".agents/.gitignore", ".agents/aidlc/scripts/state.mjs", ".agents/config.json"];
  for (const path of managed) {
    const { root, current, state } = ignoredAgentsFixture();
    try {
      mkdirSync(join(root, ".agents/skills/x"), { recursive: true });
      mkdirSync(join(root, ".agents/rules"), { recursive: true });
      for (const file of managed) if (!existsSync(join(root, file))) writeFileSync(join(root, file), "old\n");
      const before = new Date(Date.now() - 120_000);
      for (const file of managed) utimesSync(join(root, file), before, before);
      writeFileSync(join(root, ".agents/loop.env"), "KEY=1\n");
      mkdirSync(join(root, ".agents/data/runtime"), { recursive: true });
      for (let index = 0; index < 300; index += 1) writeFileSync(join(root, `.agents/data/runtime/f${index}.json`), "{}\n");
      assert.deepEqual(g2Exceeded(root, state, current.id), [], "loop.env and lifecycle data are not reported");
      writeFileSync(join(root, path), "edited\n");
      const [forbidden] = g2Exceeded(root, state, current.id);
      assert.ok(forbidden?.message.includes(`protected paths changed: ${path}`), `${path}: ${forbidden?.message}`);
      assert.ok(!forbidden?.message.includes("loop.env") && !forbidden?.message.includes(".agents/data/"), forbidden?.message);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("small track: a re-pointed symlinked .agents/aidlc is reported", () => {
  const { root, current, state } = ignoredAgentsFixture();
  try {
    rmSync(join(root, ".agents/aidlc"), { recursive: true, force: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(root, ".agents/aidlc"));
    // re-point the link after creation
    rmSync(join(root, ".agents/aidlc"));
    mkdirSync(join(root, "other"));
    symlinkSync(join(root, "other"), join(root, ".agents/aidlc"));
    const [forbidden] = g2Exceeded(root, state, current.id);
    assert.ok(forbidden?.message.includes("protected paths changed: .agents/aidlc"), forbidden?.message);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: absent local and workflow paths do not make the ignored-file check throw", () => {
  const { root, current, state } = ignoredAgentsFixture();
  try {
    rmSync(join(root, ".agents/aidlc"), { recursive: true, force: true });
    rmSync(join(root, ".agents/config.json"), { force: true });
    assert.deepEqual(g2Exceeded(root, state, current.id), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: a failure inside the combined confirmation leaves the task byte-identical", () => {
  const { root, current, state } = smallFixture();
  try {
    let phase = current.phase;
    Object.defineProperty(current, "phase", {
      configurable: true, enumerable: true,
      get: () => phase,
      set: (value) => { if (value === "build") throw new Error("injected transition failure"); phase = value; }
    });
    const before = JSON.stringify(current);
    assert.throws(() => approveAndAdvance(root, state, current.id, "G0_confirm", "ok", COMBINED_AT), /injected transition failure/);
    assert.equal(JSON.stringify(current), before);
    assert.equal(current.phase, "clarify");
    assert.equal(current.track, "small");
    assert.deepEqual(approvals(current), []);
    assert.equal(state.tasks[current.id], current);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("small track: Review implementation fails closed when the diff cannot be computed", () => {
  const { root, current, state } = smallBuildFixture(3);
  try {
    delete current.baseCommit;
    assert.match(g2Exceeded(root, state, current.id)[0]?.message ?? "", /cannot be computed \(the task has no baseCommit\)/);
    current.baseCommit = "0".repeat(40);
    assert.match(g2Exceeded(root, state, current.id)[0]?.message ?? "", /cannot be computed/, "unknown base commit");
    rmSync(join(root, ".git"), { recursive: true, force: true });
    current.baseCommit = "a".repeat(40);
    assert.match(g2Exceeded(root, state, current.id)[0]?.message ?? "", /cannot be computed/, "not a git repository");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
