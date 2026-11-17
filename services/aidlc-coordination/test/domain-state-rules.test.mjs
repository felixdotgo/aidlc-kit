import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { emptyState } from "../src/lifecycle-core.mjs";
import {
  FINGERPRINT_STATUS,
  RevisionConflict,
  applyStateCommand,
  assertApplyPreconditions,
  assertGateDecisionPreconditions,
  assertLeadTransitions,
  assertNotLegacyKey,
  assertSnapshotPreconditions,
  assertStateIntegrity,
  classifyFingerprint,
  emptyIndex,
  rejectLeadApprovals,
  requestHash,
  stateMutationResponse,
  upgradeStoredState,
} from "../src/domain/state-rules.mjs";

const task = {
  id: "T1",
  title: "First",
  type: "infra",
  phase: "clarify",
  gate: "G0_confirm",
  status: "active",
  language: "en",
  risk: "normal",
  areas: ["root"],
  branch: "—",
  decisions: [],
  tasks: [],
  evidence: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  artifacts: { intent: ".agents/data/tasks/T1/intent.md", design: ".agents/data/tasks/T1/design.md", workplan: ".agents/data/tasks/T1/workplan.md" },
};
const withTask = (value) => ({ ...emptyState(), tasks: { T1: value } });
const current = { workspace: "w", revision: 3, state: emptyState(), index: emptyIndex(3, "2026-01-01T00:00:00.000Z") };

test("requestHash is a stable fingerprint of principal, operation and payload", () => {
  assert.equal(
    requestHash("lead", "apply", { a: 1 }),
    createHash("sha256")
      .update(JSON.stringify(["lead", "apply", { a: 1 }]))
      .digest("hex"),
  );
  assert.notEqual(requestHash("lead", "apply", { a: 1 }), requestHash("worker", "apply", { a: 1 }));
});

test("classifyFingerprint distinguishes new, matching and mismatching digests", () => {
  assert.equal(classifyFingerprint(undefined, "d"), FINGERPRINT_STATUS.NEW);
  assert.equal(classifyFingerprint("d", "d"), FINGERPRINT_STATUS.MATCH);
  assert.throws(() => classifyFingerprint("x", "d"), /idempotency payload or principal mismatch/);
  assert.doesNotThrow(() => assertNotLegacyKey(undefined));
  assert.throws(() => assertNotLegacyKey({ 1: 1 }), /legacy idempotency key cannot be reused/);
});

test("emptyIndex and upgradeStoredState are deterministic for injected input", () => {
  assert.deepEqual(emptyIndex(2, "t"), { schemaVersion: 1, sourceRevision: 2, taskIds: [], updatedAt: "t" });
  const state = emptyState();
  assert.equal(upgradeStoredState(state), state);
});

test("applyStateCommand upserts and removes tasks, keeping the sorted index, without touching the input", () => {
  const upserted = applyStateCommand(current, { type: "upsertTask", taskId: "T1", task });
  assert.deepEqual(upserted.index.taskIds, ["T1"]);
  assert.deepEqual(upserted.touchedTaskIds, ["T1"]);
  assert.deepEqual(current.state.tasks ?? {}, {});
  assert.throws(() => applyStateCommand(current, { type: "upsertTask", taskId: "", task }), /upsertTask requires taskId and task/);
  assert.throws(() => applyStateCommand(current, { type: "nope" }), /Unsupported state command: nope/);
  assert.throws(() => applyStateCommand(current, null), /state.apply requires a typed command/);
});

test("assertStateIntegrity keeps evidence append-only and blocks removal of waiting tasks", () => {
  const evidence = { kind: "test", area: "root", source: "t", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" };
  const before = withTask({ ...task, evidence: [evidence] });
  assert.doesNotThrow(() => assertStateIntegrity(before, withTask({ ...task, evidence: [evidence, { ...evidence, source: "u" }] })));
  assert.throws(() => assertStateIntegrity(before, withTask({ ...task, evidence: [] })), /evidence history is append-only/);
  const waiting = withTask({ ...task, status: "blocked_on_user" });
  assert.throws(() => assertStateIntegrity(waiting, emptyState()), /cannot be removed while waiting/);
});

test("lead policy refuses approvals and phase changes but allows a new task at G0", () => {
  const approval = { kind: "approval", gate: "G0_confirm", source: "human", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" };
  assert.throws(() => rejectLeadApprovals(withTask(task), withTask({ ...task, evidence: [approval] })), /lead credential cannot record human gate approval/);
  assert.doesNotThrow(() => assertLeadTransitions(emptyState(), withTask(task)));
  assert.throws(() => assertLeadTransitions(emptyState(), withTask({ ...task, phase: "plan" })), /new fleet task must start active at G0/);
  assert.throws(() => assertLeadTransitions(withTask(task), withTask({ ...task, phase: "plan" })), /human gate approval is required/);
  assert.throws(() => assertLeadTransitions(withTask(task), emptyState()), /active fleet task cannot be removed/);
});

test("lead policy refuses any non-standard track in fleet state", () => {
  const refused = /fleet tasks cannot use the small track/;
  assert.throws(() => assertLeadTransitions(emptyState(), withTask({ ...task, track: "small" })), refused);
  assert.throws(() => assertLeadTransitions(withTask(task), withTask({ ...task, track: "small" })), refused);
  // An unknown value is refused by this same rule (anything other than standard).
  assert.throws(() => assertLeadTransitions(emptyState(), withTask({ ...task, track: "bogus" })), refused);
  assert.doesNotThrow(() => assertLeadTransitions(emptyState(), withTask(task)));
  assert.doesNotThrow(() => assertLeadTransitions(emptyState(), withTask({ ...task, track: "standard" })));
  assert.doesNotThrow(() => assertLeadTransitions(withTask(task), withTask({ ...task, track: "standard" })));
  // A stale non-standard task does not block writes to other tasks, but changing it keeps the rule, and clearing the track is allowed.
  const old = { ...task, id: "OLD", track: "small" };
  const stored = { ...emptyState(), tasks: { OLD: old } };
  assert.doesNotThrow(() => assertLeadTransitions(stored, { ...stored, tasks: { OLD: old, T1: task } }));
  assert.throws(() => assertLeadTransitions(stored, { ...stored, tasks: { OLD: { ...old, title: "Changed" } } }), refused);
  const { track, ...cleared } = old;
  assert.doesNotThrow(() => assertLeadTransitions(stored, { ...stored, tasks: { OLD: cleared } }));
});

test("stateMutationResponse stamps the next revision with injected time and resolved action root", () => {
  const next = applyStateCommand(current, { type: "upsertTask", taskId: "T1", task });
  const { revision, updatedAt, response } = stateMutationResponse("w", current, next, "/workspace/project", "2026-04-05T06:07:08.000Z");
  assert.equal(revision, 4);
  assert.equal(updatedAt, "2026-04-05T06:07:08.000Z");
  assert.equal(response.index.sourceRevision, 4);
  assert.equal(response.index.updatedAt, updatedAt);
  assert.equal(response.nextActions.T1.classification, "run_phase");
  assert.match(response.nextActions.T1.command, /^node "\/workspace\/project\/\.agents\/aidlc\/scripts\/context\.mjs"/);
});

test("precondition validators keep their error messages", () => {
  assert.doesNotThrow(() => assertApplyPreconditions(0, "k", "/abs"));
  assert.throws(() => assertApplyPreconditions(-1, "k", "/abs"), /expectedRevision must be a non-negative integer/);
  assert.throws(() => assertApplyPreconditions(0, " ", "/abs"), /idempotencyKey is required/);
  assert.throws(() => assertApplyPreconditions(0, "k", "relative"), /clientProjectRoot must be an absolute path/);
  assert.throws(() => assertSnapshotPreconditions(""), /idempotencyKey is required/);
  assert.throws(() => assertGateDecisionPreconditions("k", "relative", "approval"), /invalid approval precondition/);
  assert.throws(() => assertGateDecisionPreconditions("", "/abs", "rejection"), /invalid rejection precondition/);
  assert.equal(new RevisionConflict({ revision: 7 }).message, "State revision conflict: expected a newer snapshot than 7");
});
