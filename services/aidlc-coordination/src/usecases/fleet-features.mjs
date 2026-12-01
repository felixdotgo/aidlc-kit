/**
 * Feature and job reconciliation use cases written once over the FleetTx port. Each one reads the canonical lifecycle state and the
 * fleet record inside the same transaction, so a check and the write that depends on it cannot be separated by another writer.
 */
import { NotFoundError, ValidationError } from "../errors.mjs";
import { FLEET_COMMAND, ITEM_STATUS, JOB_STATUS, LOOP_ROLE, TASK_STATUS } from "../constants/index.mjs";
import { emptyState } from "../lifecycle-core.mjs";
import { featureReady, validateCanonicalFeature } from "../domain/fleet-commands.mjs";
import { upgradeStoredState } from "../domain/state-rules.mjs";
import { applyFleet, getFleet } from "./fleet.mjs";

const FEATURE_NOT_FOUND_MESSAGE = "feature not found";
const ITEM_NOT_DONE_MESSAGE = "canonical item must be done before job integration";
const NO_STATE_REVISION = 0;

/** Canonical revision and current-schema state of a workspace; a workspace without a row reads as the empty state at revision 0. */
const canonicalSnapshot = async (tx, workspace) => {
  const row = await tx.readCanonicalState(workspace);
  return row ? { revision: row.revision, state: upgradeStoredState(row.state) } : { revision: NO_STATE_REVISION, state: upgradeStoredState(emptyState()) };
};

/** Validate a feature DAG against the canonical task IDs, then compare-and-swap it into the fleet record. */
export const applyFeature = async (tx, { workspace, expectedRevision, idempotencyKey, actor, feature, audit }) => {
  validateCanonicalFeature(feature, (await canonicalSnapshot(tx, workspace)).state);
  return applyFleet(tx, {
    workspace,
    expectedRevision,
    idempotencyKey,
    actor,
    role: LOOP_ROLE.LEAD,
    command: { type: FLEET_COMMAND.FEATURE_APPLY, feature },
    audit,
  });
};

/** Items of a feature whose dependencies are done in the canonical state (live or archived tasks). */
export const readFeatureReady = async (tx, { workspace, featureId }) => {
  const current = await getFleet(tx, { workspace });
  const feature = current.fleet.features[featureId];
  if (!feature) throw new NotFoundError(FEATURE_NOT_FOUND_MESSAGE);
  const canonical = await canonicalSnapshot(tx, workspace);
  const completed = feature.tasks
    .filter((member) => canonical.state.tasks[member.id]?.status === TASK_STATUS.DONE || canonical.state.archive?.[member.id]?.status === TASK_STATUS.DONE)
    .map((member) => member.id);
  return { workspace, featureId, featureRevision: feature.revision, stateRevision: canonical.revision, items: featureReady(feature, completed) };
};

/** Refuse to integrate a job whose canonical item is not done. */
const assertItemDone = async (tx, workspace, jobId) => {
  const job = (await getFleet(tx, { workspace })).fleet.jobs[jobId];
  const canonical = await canonicalSnapshot(tx, workspace);
  const item = job && canonical.state.tasks[job.taskId]?.tasks.find((candidate) => candidate.id === job.itemId);
  if (item?.status !== ITEM_STATUS.DONE) throw new ValidationError(ITEM_NOT_DONE_MESSAGE);
};

/** Lead-only job reconciliation: integrating a job first checks the canonical item state, then the command is applied. */
export const reconcileJob = async (tx, { workspace, expectedRevision, idempotencyKey, actor, jobId, leadEpoch, ownerToken, state, audit }) => {
  if (state === JOB_STATUS.INTEGRATED) await assertItemDone(tx, workspace, jobId);
  return applyFleet(tx, {
    workspace,
    expectedRevision,
    idempotencyKey,
    actor,
    role: LOOP_ROLE.LEAD,
    command: { type: FLEET_COMMAND.JOB_RECONCILE, jobId, leadEpoch, ownerToken, state },
    audit,
  });
};
