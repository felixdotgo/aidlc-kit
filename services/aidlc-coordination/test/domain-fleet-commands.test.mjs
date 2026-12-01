import assert from "node:assert/strict";
import test from "node:test";
import {
  FleetConflict,
  applyFleetCommand,
  assertGitFenceRequest,
  assertGitIntentMatches,
  assertGitLookup,
  assertGitOperationPending,
  dispatchCheckpointId,
  fleetResponse,
  fleetRevisionConflict,
  replayMismatchError,
  initialFleet,
  isLeaseRenewal,
  requiresResumeCheck,
  scopedKey,
  validateMutation,
} from "../src/domain/fleet-commands.mjs";

const NOW = Date.parse("2026-05-06T07:08:09.000Z");
const manifest = {
  id: "F1",
  integrationBranch: "feature/f1",
  tasks: [
    { id: "T1", dependsOn: [] },
    { id: "T2", dependsOn: ["T1"] },
  ],
};

test("applyFleetCommand dispatches by type, stays pure and uses injected time", () => {
  const before = initialFleet();
  const after = applyFleetCommand(before, { type: "feature_apply", feature: manifest }, "lead", "lead", NOW);
  assert.deepEqual(before, initialFleet());
  assert.equal(after.features.F1.revision, 1);
  assert.equal(after.features.F1.updatedAt, "2026-05-06T07:08:09.000Z");
  assert.throws(() => applyFleetCommand(before, { type: "feature_apply", feature: manifest }, "w1", "worker", NOW), /lead credential required/);
  assert.throws(() => applyFleetCommand(before, { type: "bogus" }, "lead", "lead", NOW), /unsupported fleet command/);
  assert.throws(() => applyFleetCommand(before, undefined, "lead", "lead", NOW), /unsupported fleet command/);
});

test("applyFleetCommand leases a run only to the lead and refuses a held claim until expiry", () => {
  const token = "o".repeat(32);
  const claim = { type: "run_claim", taskId: "T1", leaseMs: 60000, ownerToken: token };
  const claimed = applyFleetCommand(initialFleet(), claim, "lead", "lead", NOW);
  assert.equal(claimed.leads.T1.epoch, 1);
  assert.equal(claimed.leads.T1.expiresAt, "2026-05-06T07:09:09.000Z");
  assert.throws(
    () => applyFleetCommand(claimed, claim, "lead", "lead", NOW + 1000),
    (error) => error instanceof FleetConflict && /lead claim is held/.test(error.message),
  );
  assert.equal(applyFleetCommand(claimed, claim, "lead", "lead", NOW + 61000).leads.T1.epoch, 2);
  assert.throws(() => applyFleetCommand(initialFleet(), claim, "w1", "worker", NOW), /invalid lead claim/);
});

test("replay, response and conflict helpers use the public fleet view", () => {
  assert.equal(scopedKey("lead", "lead", "k"), "lead:lead:k");
  assert.match(replayMismatchError().message, /^idempotency payload mismatch$/);
  const fleet = { ...initialFleet(), leads: { T1: { ownerTokenHash: "secret", supervisorOwnerTokenHash: "secret2", epoch: 1 } } };
  const response = fleetResponse("w", 2, fleet, NOW);
  assert.equal(response.updatedAt, "2026-05-06T07:08:09.000Z");
  assert.equal(response.fleet.leads.T1.ownerTokenHash, undefined);
  const conflict = fleetRevisionConflict({ workspace: "w", revision: 1, fleet });
  assert.equal(conflict.current.fleet.leads.T1.ownerTokenHash, undefined);
});

test("supervised resume and dispatch helpers inspect only the relevant commands", () => {
  const supervised = { ...initialFleet(), supervisors: { T1: { epoch: 1 } }, leads: { T1: { checkpointSnapshotId: "snap" } } };
  assert.equal(requiresResumeCheck(supervised, { type: "run_claim", taskId: "T1" }), true);
  assert.equal(requiresResumeCheck(supervised, { type: "run_claim", taskId: "T2" }), false);
  assert.equal(requiresResumeCheck(supervised, { type: "job_claim", taskId: "T1" }), false);
  assert.equal(dispatchCheckpointId(supervised, { type: "job_schedule", taskId: "T1" }), "snap");
  assert.equal(dispatchCheckpointId(supervised, { type: "run_claim", taskId: "T1" }), undefined);
});

test("mutation, Git intent and fence request validators keep their messages", () => {
  assert.doesNotThrow(() => validateMutation("w1", 0, "key1", "lead", "lead"));
  assert.throws(() => validateMutation("w1", -1, "key1", "lead", "lead"), /invalid fleet mutation precondition/);
  assert.throws(() => validateMutation("w1", 0, "key1", "lead", "reviewer"), /invalid fleet mutation precondition/);
  assert.throws(() => assertGitLookup({ workspace: "w1", operationId: "bad id" }), /invalid Git operation lookup/);
  assert.throws(
    () => assertGitFenceRequest({ workspace: "w1", taskId: "T1", epoch: 1, ownerToken: "t", operationId: "op1" }, null),
    /invalid Git fence request/,
  );
  const intent = { taskId: "T1", epoch: 1, ref: "refs/heads/a", oldOid: "a".repeat(40), newOid: "b".repeat(40) };
  assert.doesNotThrow(() => assertGitIntentMatches({ ...intent }, intent));
  assert.throws(() => assertGitIntentMatches({ ...intent, epoch: 2 }, intent), /Git operation intent mismatch/);
  assert.doesNotThrow(() => assertGitOperationPending({ taskId: "T1", epoch: 1, status: "pending" }, "T1", 1));
  assert.throws(() => assertGitOperationPending({ taskId: "T1", epoch: 1, status: "complete" }, "T1", 1), /absent, stale or already completed/);
  assert.throws(() => assertGitOperationPending(undefined, "T1", 1), /absent, stale or already completed/);
});

test("only heartbeats and the job checkpoint are lease renewals that skip the revision check", () => {
  const renewals = ["supervisor_heartbeat", "run_heartbeat", "job_heartbeat", "job_checkpoint"];
  for (const type of renewals) assert.equal(isLeaseRenewal({ type }), true, type);
  const others = [
    "feature_apply",
    "supervisor_claim",
    "supervisor_release",
    "run_claim",
    "run_release",
    "job_schedule",
    "job_claim",
    "job_report",
    "job_abandon",
    "job_recover",
    "job_reconcile",
  ];
  for (const type of others) assert.equal(isLeaseRenewal({ type }), false, type);
});
