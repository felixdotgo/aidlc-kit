import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { emptyState } from "../src/lifecycle-core.mjs";
import {
  GATE_DECISION,
  approveSnapshot,
  assertCheckpointAllowsDecision,
  rejectSnapshot,
  reviewWithCommit,
  snapshotId,
  taskDigest,
  validateGateSnapshot,
  verifyFence,
} from "../src/domain/gates.mjs";

const COMMIT = "a".repeat(40);
const RECORDED_AT = "2026-03-04T05:06:07.000Z";
const baseTask = {
  id: "T1",
  title: "First",
  type: "infra",
  phase: "build",
  gate: "G2_codereview",
  status: "blocked_on_user",
  language: "en",
  risk: "normal",
  areas: ["root"],
  branch: "—",
  decisions: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  artifacts: { intent: ".agents/data/tasks/T1/intent.md", design: ".agents/data/tasks/T1/design.md", workplan: ".agents/data/tasks/T1/workplan.md" },
  tasks: [{ id: "I1", label: "x", status: "done" }],
  evidence: [
    { kind: "approval", gate: "G1_review", source: "human", result: "pass", recordedAt: "2026-01-01T00:00:01.000Z" },
    { kind: "test", area: "root", source: "t", result: "pass", recordedAt: "2026-01-01T00:00:02.000Z" },
    { kind: "review", source: "r", result: "pass", recordedAt: "2026-01-01T00:00:03.000Z" },
  ],
};
const currentWith = (task) => ({
  workspace: "w",
  revision: 4,
  state: { ...emptyState(), tasks: { T1: task } },
  index: { schemaVersion: 1, sourceRevision: 4, taskIds: ["T1"] },
});
const snapshotRow = (task, extra = {}) => ({ task_id: "T1", gate: "G2_codereview", task_digest: taskDigest(task), integration_commit: COMMIT, ...extra });

test("taskDigest and snapshotId are stable SHA-256 digests", () => {
  assert.equal(taskDigest({ a: 1 }), createHash("sha256").update('{"a":1}').digest("hex"));
  const first = snapshotId("w", "T1", 4, "G2_codereview", "text", COMMIT);
  assert.equal(first, snapshotId("w", "T1", 4, "G2_codereview", "text", COMMIT));
  assert.notEqual(first, snapshotId("w", "T1", 5, "G2_codereview", "text", COMMIT));
  assert.equal(snapshotId("w", "T1", 4, "G0_confirm", "text", undefined), snapshotId("w", "T1", 4, "G0_confirm", "text", null));
});

test("reviewWithCommit binds only G2 review text to the integration commit", () => {
  assert.equal(reviewWithCommit("G2_codereview", "review \n", COMMIT), `review\n\nIntegration commit: ${COMMIT}`);
  assert.equal(reviewWithCommit("G1_review", "review", COMMIT), "review");
});

test("validateGateSnapshot requires a ready gate, bounded text and a G2 commit", () => {
  const current = currentWith(baseTask);
  assert.doesNotThrow(() => validateGateSnapshot(current, "T1", "G2_codereview", "text", COMMIT));
  assert.throws(() => validateGateSnapshot(current, "T1", "G1_review", "text", undefined), /not ready at requested gate/);
  assert.throws(() => validateGateSnapshot(current, "T1", "G2_codereview", "  ", COMMIT), /bounded gate review text/);
  assert.throws(() => validateGateSnapshot(current, "T1", "G2_codereview", "text", undefined), /40-character integration commit/);
  assert.throws(() => validateGateSnapshot(current, "MISSING", "G2_codereview", "text", COMMIT), /not ready at requested gate/);
});

test("approveSnapshot appends approval evidence with the injected time and advances the phase", () => {
  const current = currentWith(baseTask);
  const next = approveSnapshot(current, snapshotRow(baseTask), "T1", "human reviewer", COMMIT, RECORDED_AT);
  const task = next.state.tasks.T1;
  assert.equal(task.phase, "wrap");
  assert.deepEqual(next.touchedTaskIds, ["T1"]);
  const approval = task.evidence.at(-1);
  assert.equal(approval.kind, "approval");
  assert.equal(approval.recordedAt, RECORDED_AT);
  assert.equal(current.state.tasks.T1.phase, "build");
  assert.throws(() => approveSnapshot(current, snapshotRow(baseTask), "T1", " ", COMMIT, RECORDED_AT), /explicit approval source is required/);
  assert.throws(() => approveSnapshot(current, snapshotRow({ ...baseTask, title: "changed" }), "T1", "human", COMMIT, RECORDED_AT), /stale gate snapshot/);
  assert.throws(
    () => approveSnapshot(current, snapshotRow(baseTask), "T1", "human", "b".repeat(40), RECORDED_AT),
    /reviewed integration commit does not match/,
  );
});

test("rejectSnapshot returns the task to active with an audited cancellation", () => {
  const current = currentWith(baseTask);
  const next = rejectSnapshot(current, snapshotRow(baseTask), "T1", "please change", "snap-1", RECORDED_AT);
  const task = next.state.tasks.T1;
  assert.equal(task.status, "active");
  assert.equal(task.updatedAt, RECORDED_AT);
  assert.equal(task.evidence.at(-1).detail, "Cancelled gate wait at G2_codereview: please change");
  assert.equal(task.evidence.at(-1).source, "Fleet reviewer: feedback (snap-1)");
  assert.throws(() => rejectSnapshot(current, snapshotRow(baseTask), "T1", "", "snap-1", RECORDED_AT), /bounded feedback text is required/);
});

test("verifyFence checks epoch, expiry, owner token and the bound supervisor against injected time", () => {
  const token = "t".repeat(32);
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const fleet = { leads: { T1: { epoch: 2, expiresAt: "2026-01-01T00:10:00.000Z", ownerTokenHash: tokenHash } }, supervisors: {} };
  const before = Date.parse("2026-01-01T00:05:00.000Z");
  assert.doesNotThrow(() => verifyFence(fleet, "T1", 2, token, before));
  assert.throws(() => verifyFence(fleet, "T1", 1, token, before), /stale or expired lead epoch/);
  assert.throws(() => verifyFence(fleet, "T1", 2, "other", before), /stale or expired lead epoch/);
  assert.throws(() => verifyFence(fleet, "T1", 2, token, Date.parse("2026-01-01T00:10:00.000Z")), /stale or expired lead epoch/);
  const supervised = { ...fleet, supervisors: { T1: { epoch: 1, actor: "lead", ownerTokenHash: "h", expiresAt: "2026-01-01T00:10:00.000Z" } } };
  assert.throws(() => verifyFence(supervised, "T1", 2, token, before), /stale or expired supervisor epoch/);
});

test("assertCheckpointAllowsDecision enforces the pending checkpoint for supervised tasks", () => {
  const pending = { status: "pending", snapshot_id: "s1" };
  assert.doesNotThrow(() => assertCheckpointAllowsDecision(undefined, undefined, "s1", GATE_DECISION.APPROVE));
  assert.doesNotThrow(() => assertCheckpointAllowsDecision({}, pending, "s1", GATE_DECISION.REJECT));
  assert.throws(() => assertCheckpointAllowsDecision({}, undefined, "s1", GATE_DECISION.APPROVE), /supervised approval requires matching pending checkpoint/);
  assert.throws(
    () => assertCheckpointAllowsDecision({}, { ...pending, status: "approved" }, "s1", GATE_DECISION.REJECT),
    /supervised rejection requires matching pending checkpoint/,
  );
  assert.throws(() => assertCheckpointAllowsDecision(undefined, pending, "s2", GATE_DECISION.APPROVE), /gate checkpoint does not match snapshot/);
});
