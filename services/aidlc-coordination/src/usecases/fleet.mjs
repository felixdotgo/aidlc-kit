/**
 * Fleet use cases written once over the FleetTx port: lease and job mutations, Git operation intents and fenced Git callbacks.
 */
import { ValidationError, isTypedError } from "../errors.mjs";
import { GIT_OPERATION_STATUS, isId } from "../constants/index.mjs";
import {
  GIT_FENCE_MARGIN_MS,
  applyFleetCommand,
  assertGitFenceRequest,
  assertGitIntentMatches,
  assertGitLookup,
  assertGitOperationPending,
  blocksOnPendingGitOperation,
  dispatchCheckpointId,
  fleetResponse,
  fleetRevisionConflict,
  gitFence,
  gitIntent,
  initialFleet,
  isLeaseRenewal,
  payloadDigest,
  pendingGitOperationConflict,
  publicFleet,
  replayMismatchError,
  requiresResumeCheck,
  scopedKey,
  validateMutation,
  verifyReplayFence,
  verifyResume,
  FleetConflict,
} from "../domain/fleet-commands.mjs";
import { findReplay, recordResult } from "./idempotency.mjs";

const DISPATCH_CHECKPOINT_CHANGED_MESSAGE = "checkpoint changed before fenced dispatch";
const INVALID_WORKSPACE_MESSAGE = "invalid workspace";
const GIT_CALLBACK_INCOMPLETE_MESSAGE = "Git callback did not complete operation";

const ensureFleet = (tx, workspace) => tx.ensureFleet(workspace, { fleet: initialFleet(), updatedAt: new Date().toISOString() });

/** The audit-log record of one committed fleet command: which tool and command, who, under which request, and the ids it names. */
const fleetAuditEvent = (workspace, command, audit, revision, time) => ({
  workspace,
  tool: audit.tool,
  operation: command.type,
  principal: audit.principal,
  requestId: audit.requestId,
  taskId: command.taskId,
  jobId: command.jobId,
  revision,
  recordedAt: new Date(time).toISOString(),
});

/** Public fleet view of a workspace. */
export const getFleet = async (tx, { workspace }) => {
  if (!isId(workspace)) throw new ValidationError(INVALID_WORKSPACE_MESSAGE);
  await ensureFleet(tx, workspace);
  const current = await tx.readFleetView(workspace);
  return { ...current, fleet: publicFleet(current.fleet) };
};

/** Revision of a fleet workspace without loading its document: 0 when missing, the same validation as `getFleet`. */
export const fleetRevision = async (tx, { workspace }) => {
  if (!isId(workspace)) throw new ValidationError(INVALID_WORKSPACE_MESSAGE);
  return tx.readRevision(workspace);
};

/** Canonical-state and Git preconditions of a run claim for a supervised task. */
const verifySupervisedResume = async (tx, workspace, command) => {
  if (await tx.hasPendingGitOperation(workspace, command.taskId)) throw pendingGitOperationConflict();
  const { stateRow, checkpoint, review } = await tx.readResumeContext(workspace, command.taskId);
  verifyResume(command, stateRow, checkpoint, review);
};

/**
 * The next fleet record of a command whose expected revision is stale. Only a lease renewal is applied: its own fence (actor, epoch,
 * owner token, expiry; checked by the command against the record just locked) is what proves the caller still holds the lease. If the
 * fence or the command is refused, the caller gets the revision conflict it always got for a stale revision.
 */
const applyRenewalOnStaleRevision = (current, command, actor, role, time) => {
  try {
    return applyFleetCommand(current.fleet, command, actor, role, time);
  } catch (error) {
    if (error instanceof FleetConflict || isTypedError(error)) throw fleetRevisionConflict(current);
    throw error;
  }
};

/** Compare-and-swap one fleet command with idempotent replay, lease fences and dispatch checkpoint consumption. */
export const applyFleet = async (tx, { workspace, expectedRevision, idempotencyKey, actor, role, command, audit }) => {
  validateMutation(workspace, expectedRevision, idempotencyKey, actor, role);
  const key = scopedKey(role, actor, idempotencyKey);
  await ensureFleet(tx, workspace);
  const current = await tx.lockFleetView(workspace);
  const time = await tx.now();
  const principal = `${role}:${actor}`;
  const digest = payloadDigest(role, actor, command);
  const cached = await findReplay(tx, { workspace, key, principal, digest, mismatchError: replayMismatchError });
  if (cached) {
    verifyReplayFence(current.fleet, command, actor, role, time);
    return cached.response;
  }
  const staleRevision = current.revision !== expectedRevision;
  if (staleRevision && !isLeaseRenewal(command)) throw fleetRevisionConflict(current);
  if (requiresResumeCheck(current.fleet, command)) await verifySupervisedResume(tx, workspace, command);
  if (blocksOnPendingGitOperation(command) && (await tx.hasPendingGitOperation(workspace, command.taskId))) throw pendingGitOperationConflict();
  const fleet = staleRevision
    ? applyRenewalOnStaleRevision(current, command, actor, role, time)
    : applyFleetCommand(current.fleet, command, actor, role, time);
  const checkpointId = dispatchCheckpointId(fleet, command);
  if (checkpointId) await tx.consumeDispatchCheckpoint(workspace, command.taskId, checkpointId, DISPATCH_CHECKPOINT_CHANGED_MESSAGE);
  const response = fleetResponse(workspace, current.revision + 1, fleet);
  await tx.saveFleet(workspace, { revision: response.revision, fleet, updatedAt: response.updatedAt });
  await recordResult(tx, { workspace, key, principal, digest, response });
  if (audit) await tx.appendFleetEvent(fleetAuditEvent(workspace, command, audit, response.revision, time));
  return response;
};

/** Record a pending Git operation intent under a live lead fence; a repeat of the same intent returns its status. */
export const prepareGitOperation = async (tx, input) => {
  const intent = gitIntent(input);
  const view = await tx.lockFleetView(intent.workspace);
  gitFence(view?.fleet, intent.taskId, intent.epoch, intent.ownerToken, GIT_FENCE_MARGIN_MS, await tx.now());
  const old = await tx.lockGitOperation(intent.workspace, intent.operationId);
  if (old) {
    assertGitIntentMatches(old, intent);
    return { status: old.status };
  }
  await tx.insertGitOperation(intent);
  return { status: GIT_OPERATION_STATUS.PENDING };
};

/** A recorded Git operation, or null. */
export const getGitOperation = async (tx, { workspace, operationId }) => {
  assertGitLookup({ workspace, operationId });
  return (await tx.readGitOperation(workspace, operationId)) ?? null;
};

/** Run a Git callback while holding the lead fence and the operation row; the operation completes only if the callback says so. */
export const withGitFence = async (tx, { workspace, taskId, epoch, ownerToken, operationId }, callback) => {
  assertGitFenceRequest({ workspace, taskId, epoch, ownerToken, operationId }, callback);
  const view = await tx.lockFleetView(workspace);
  const fleet = view?.fleet;
  const record = await tx.lockGitOperation(workspace, operationId);
  const assertValid = async () => gitFence(fleet, taskId, epoch, ownerToken, GIT_FENCE_MARGIN_MS, await tx.now());
  await assertValid();
  assertGitOperationPending(record, taskId, epoch);
  let complete = false;
  const result = await callback({
    record,
    assertValid,
    complete: async () => {
      await assertValid();
      complete = true;
    },
  });
  await assertValid();
  if (!complete) throw new ValidationError(GIT_CALLBACK_INCOMPLETE_MESSAGE);
  await tx.completeGitOperation(workspace, operationId);
  return result;
};
