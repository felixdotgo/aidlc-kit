/**
 * Pure gate rules: review snapshot validation, approval and rejection decisions, and the lead fence check.
 * No database, environment or clock access beyond injectable timestamps.
 */
import { createHash } from "node:crypto";
import { ruleNextAction as nextAction, ruleTransitionTask as transitionTask } from "./core-rules.mjs";
import { ValidationError } from "../errors.mjs";
import { EVIDENCE_KIND, EVIDENCE_RESULT, GATE, GATE_CHECKPOINT_STATUS, NEXT_ACTION, PHASE, TASK_STATUS } from "../constants/index.mjs";
import { COMMIT_SHA_PATTERN, GATE_FEEDBACK_MAX_CHARS, GATE_REVIEW_TEXT_MAX_CHARS, GATE_SOURCE_MAX_CHARS } from "../limits.mjs";
import { mutationResult } from "./state-rules.mjs";

/** Gate decision names used in checkpoint error messages. */
export const GATE_DECISION = Object.freeze({ APPROVE: "approval", REJECT: "rejection" });

/** Deterministic id of a review snapshot. */
export const snapshotId = (workspace, taskId, revision, gate, reviewText, integrationCommit) =>
  createHash("sha256")
    .update(JSON.stringify([workspace, taskId, revision, gate, reviewText, integrationCommit ?? null]))
    .digest("hex");
/** SHA-256 digest of a task, used to detect changes after a review was published. */
export const taskDigest = (task) => createHash("sha256").update(JSON.stringify(task)).digest("hex");
/** Bind the integration commit into G2 review text; other gates keep the text unchanged. */
export const reviewWithCommit = (gate, reviewText, integrationCommit) =>
  gate === GATE.G2_CODEREVIEW && typeof reviewText === "string" ? `${reviewText.trimEnd()}\n\nIntegration commit: ${integrationCommit}` : reviewText;
/** Require a ready gate wait, bounded review text and (for G2) a 40-character integration commit. */
export const validateGateSnapshot = (current, taskId, gate, reviewText, integrationCommit) => {
  const task = current.state.tasks?.[taskId];
  if (!task || task.gate !== gate || task.status !== TASK_STATUS.BLOCKED_ON_USER || nextAction(task).classification !== NEXT_ACTION.AWAIT_USER)
    throw new ValidationError("task is not ready at requested gate");
  if (typeof reviewText !== "string" || !reviewText.trim() || reviewText.length > GATE_REVIEW_TEXT_MAX_CHARS)
    throw new ValidationError("bounded gate review text is required");
  if (
    (integrationCommit !== undefined && integrationCommit !== null && !COMMIT_SHA_PATTERN.test(integrationCommit)) ||
    (gate === GATE.G2_CODEREVIEW && !COMMIT_SHA_PATTERN.test(integrationCommit ?? ""))
  )
    throw new ValidationError("G2 review snapshot requires a 40-character integration commit SHA");
};
/**
 * Record a human approval against an unchanged snapshot and advance the task; the timestamp is injectable.
 * `approvedBy` is the authenticated principal that approved; it is stored in the evidence only when given.
 */
export const approveSnapshot = (current, snapshot, taskId, source, integrationCommit, recordedAt = new Date().toISOString(), approvedBy = undefined) => {
  if (typeof source !== "string" || !source.trim() || source.length > GATE_SOURCE_MAX_CHARS) throw new ValidationError("explicit approval source is required");
  if (!snapshot || snapshot.task_id !== taskId || !current.state.tasks?.[taskId] || snapshot.task_digest !== taskDigest(current.state.tasks[taskId]))
    throw new ValidationError("stale gate snapshot");
  if (snapshot.integration_commit && snapshot.integration_commit !== integrationCommit)
    throw new ValidationError("reviewed integration commit does not match approval request");
  const task = current.state.tasks?.[taskId];
  if (!task || task.gate !== snapshot.gate || task.status !== TASK_STATUS.BLOCKED_ON_USER || nextAction(task).classification !== NEXT_ACTION.AWAIT_USER)
    throw new ValidationError("gate is no longer ready");
  const state = structuredClone(current.state);
  const approval = { kind: EVIDENCE_KIND.APPROVAL, gate: snapshot.gate, source, result: EVIDENCE_RESULT.PASS, recordedAt };
  if (approvedBy) approval.approvedBy = approvedBy;
  state.tasks[taskId].evidence.push(approval);
  const target = { [GATE.G0_CONFIRM]: PHASE.PLAN, [GATE.G1_REVIEW]: PHASE.BUILD, [GATE.G2_CODEREVIEW]: PHASE.WRAP }[snapshot.gate];
  if (!target) throw new ValidationError("invalid gate");
  transitionTask(state, taskId, target);
  return mutationResult(current.state, state, current.index, [taskId]);
};
/** Record reviewer feedback against an unchanged snapshot and return the task to active; the timestamp is injectable. */
export const rejectSnapshot = (current, snapshot, taskId, feedback, snapshotId, recordedAt = new Date().toISOString()) => {
  if (typeof feedback !== "string" || !feedback.trim() || feedback.length > GATE_FEEDBACK_MAX_CHARS) {
    throw new ValidationError("bounded feedback text is required");
  }
  if (!snapshot || snapshot.task_id !== taskId || !current.state.tasks?.[taskId] || snapshot.task_digest !== taskDigest(current.state.tasks[taskId]))
    throw new ValidationError("stale gate snapshot");
  const task = current.state.tasks?.[taskId];
  if (!task || task.gate !== snapshot.gate || task.status !== TASK_STATUS.BLOCKED_ON_USER || nextAction(task).classification !== NEXT_ACTION.AWAIT_USER)
    throw new ValidationError("gate is no longer ready");
  const state = structuredClone(current.state);
  state.tasks[taskId].evidence.push({
    kind: EVIDENCE_KIND.DIAGNOSTIC,
    result: EVIDENCE_RESULT.PASS,
    source: `Fleet reviewer: feedback (${snapshotId})`,
    detail: `Cancelled gate wait at ${snapshot.gate}: ${feedback}`,
    recordedAt,
  });
  delete state.tasks[taskId].legacyG2Wait;
  state.tasks[taskId].status = TASK_STATUS.ACTIVE;
  state.tasks[taskId].updatedAt = recordedAt;
  return mutationResult(current.state, state, current.index, [taskId]);
};
/** Require a live lead epoch (and bound supervisor) for a state mutation; time is injectable (epoch ms). */
export const verifyFence = (fleet, taskId, epoch, ownerToken, time = Date.now()) => {
  const lead = fleet?.leads?.[taskId];
  if (
    !lead ||
    !Number.isInteger(epoch) ||
    lead.epoch !== epoch ||
    Date.parse(lead.expiresAt) <= time ||
    (lead.ownerTokenHash && (typeof ownerToken !== "string" || createHash("sha256").update(ownerToken).digest("hex") !== lead.ownerTokenHash))
  )
    throw new ValidationError("stale or expired lead epoch");
  const supervisor = fleet?.supervisors?.[taskId];
  if (
    supervisor &&
    (!lead.supervisorEpoch ||
      lead.supervisorEpoch !== supervisor.epoch ||
      lead.actor !== supervisor.actor ||
      lead.supervisorOwnerTokenHash !== supervisor.ownerTokenHash ||
      Date.parse(supervisor.expiresAt) <= time)
  )
    throw new ValidationError("stale or expired supervisor epoch");
};

/**
 * Supervised tasks only accept a gate decision against the matching pending checkpoint; a pending checkpoint
 * for another snapshot always blocks the decision.
 */
export const assertCheckpointAllowsDecision = (managed, checkpointRow, gateSnapshotId, decision) => {
  if (managed && (!checkpointRow || checkpointRow.status !== GATE_CHECKPOINT_STATUS.PENDING || checkpointRow.snapshot_id !== gateSnapshotId)) {
    throw new ValidationError(`supervised ${decision} requires matching pending checkpoint`);
  }
  if (checkpointRow?.status === GATE_CHECKPOINT_STATUS.PENDING && checkpointRow.snapshot_id !== gateSnapshotId)
    throw new ValidationError("gate checkpoint does not match snapshot");
};

/** Immutable review snapshot record for a task at the current canonical revision; `createdAt` is injectable. */
export const buildSnapshotItem = (workspace, taskId, gate, current, boundReviewText, integrationCommit, createdAt = new Date().toISOString()) => ({
  id: snapshotId(workspace, taskId, current.revision, gate, boundReviewText, integrationCommit),
  workspace,
  taskId,
  gate,
  stateRevision: current.revision,
  taskDigest: taskDigest(current.state.tasks[taskId]),
  integrationCommit: integrationCommit ?? null,
  reviewText: boundReviewText,
  createdAt,
});
