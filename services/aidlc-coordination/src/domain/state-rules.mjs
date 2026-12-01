/**
 * Pure state rules: integrity checks, lead policy, idempotency fingerprints and state command application.
 * No database, environment or clock access; callers inject persistence and time.
 */
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  ruleHasCurrentBuildApproval as hasCurrentBuildApproval,
  ruleNextAction as nextAction,
  ruleStampLegacyG2Waits as stampLegacyG2Waits,
  ruleTransitionDiagnostics as transitionDiagnostics,
  ruleTransitionTask as transitionTask,
  ruleValidateState as validateState,
} from "./core-rules.mjs";
import { ForbiddenError, ValidationError } from "../errors.mjs";
import {
  DIAGNOSTIC_LEVEL,
  EVIDENCE_KIND,
  EVIDENCE_RESULT,
  GATE,
  NEXT_ACTION,
  PHASE,
  STATE_COMMAND,
  STATE_SCHEMA_VERSION,
  TASK_STATUS,
  TASK_TRACK,
  TERMINAL_TASK_STATUSES,
} from "../constants/index.mjs";

/** Empty task index for a workspace at the given revision. */
export const emptyIndex = (revision, at = new Date().toISOString()) => ({ schemaVersion: 1, sourceRevision: revision, taskIds: [], updatedAt: at });
/** Stable SHA-256 fingerprint of an authenticated request, used to reject key reuse with a different payload. */
export const requestHash = (principal, operation, payload) =>
  createHash("sha256")
    .update(JSON.stringify([principal, operation, payload]))
    .digest("hex");
const FINGERPRINT_MISMATCH_MESSAGE = "idempotency payload or principal mismatch";
const LEGACY_KEY_MESSAGE = "legacy idempotency key cannot be reused by authenticated fleet";

/** Outcome of comparing a stored request fingerprint with the current one. */
export const FINGERPRINT_STATUS = Object.freeze({ MATCH: "match", NEW: "new" });

/** Classify the stored fingerprint digest (undefined when absent) against the current digest; throws on mismatch. */
export const classifyFingerprint = (existingDigest, digest) => {
  if (existingDigest === undefined) return FINGERPRINT_STATUS.NEW;
  if (existingDigest !== digest) throw new ValidationError(FINGERPRINT_MISMATCH_MESSAGE);
  return FINGERPRINT_STATUS.MATCH;
};

/** Reject an unseen authenticated key that was already used by an unauthenticated (legacy) request. */
export const assertNotLegacyKey = (legacyKeyExists) => {
  if (legacyKeyExists) throw new ValidationError(LEGACY_KEY_MESSAGE);
};

// Rows persisted by a pre-v4 service are the only trusted source of legacy G2 stamps; the stamp
// timestamp reuses task.updatedAt so repeated loads stay byte-identical until a write persists v4.
/** Upgrade a stored v3 state to the current schema, stamping legacy G2 waits; other states pass through. */
export const upgradeStoredState = (state) => {
  if (Number(state?.schemaVersion) !== 3) return state;
  const next = structuredClone(state);
  next.schemaVersion = STATE_SCHEMA_VERSION;
  stampLegacyG2Waits(next);
  return next;
};
const same = (left, right) => isDeepStrictEqual(left, right);
const hasText = (value) => typeof value === "string" && Boolean(value.trim());
const withoutVolatile = ({ evidence, updatedAt, status, ...rest }) => rest;

const assertMarkersUnchanged = (before, after) => {
  for (const [taskId, current] of Object.entries(after.tasks ?? {})) {
    const marker = current?.legacyG2Wait;
    if (marker !== undefined && !same(marker, before.tasks?.[taskId]?.legacyG2Wait)) {
      throw new ValidationError(`Task ${taskId} legacy G2 wait marker is migration-owned and cannot be created or changed by a client`);
    }
  }
};

const isGatelessWrapRecovery = (previous, current) =>
  previous.gate === GATE.NONE &&
  previous.phase === PHASE.WRAP &&
  current.status === TASK_STATUS.ACTIVE &&
  current.phase === previous.phase &&
  current.gate === previous.gate;

const isSourcedApproval = (item, gate) =>
  item?.kind === EVIDENCE_KIND.APPROVAL && item.result === EVIDENCE_RESULT.PASS && item.gate === gate && hasText(item.source);

const isAuditedCancellation = (item, gate) =>
  item?.kind === EVIDENCE_KIND.DIAGNOSTIC &&
  item.result === EVIDENCE_RESULT.PASS &&
  hasText(item.source) &&
  typeof item.detail === "string" &&
  item.detail.startsWith(`Cancelled gate wait at ${gate}: `);

const isSourcedClosure = (current) =>
  (current.status === TASK_STATUS.CLOSED || current.status === TASK_STATUS.SUPERSEDED) && hasText(current.closure?.reason) && hasText(current.closure?.source);

const isSourcedHandoff = (current) => current.status === TASK_STATUS.PAUSED && hasText(current.handoff?.reason) && hasText(current.handoff?.source);

/** A task that was waiting at a gate may only stay frozen, recover a gateless wrap wait, or leave through an audited exit. */
const assertWaitingTaskIntegrity = (taskId, previous, current, appended) => {
  const leftWait = current.status !== TASK_STATUS.BLOCKED_ON_USER || current.phase !== previous.phase || current.gate !== previous.gate;
  if (!leftWait) {
    // Readiness-bearing state is frozen while a task waits at a gate; only evidence may be appended.
    if (!same(withoutVolatile(current), withoutVolatile(previous))) {
      throw new ValidationError(`Task ${taskId} is frozen while waiting at ${previous.gate}; only evidence may be appended`);
    }
    return;
  }
  // Mirrors the local CLI recovery for an invalid wait at the gateless wrap phase; it flips only the status and is not a human approval.
  if (isGatelessWrapRecovery(previous, current)) {
    if (!same(withoutVolatile(current), withoutVolatile(previous))) {
      throw new ValidationError(`Task ${taskId} gateless wrap recovery may only return the wait to active`);
    }
    return;
  }
  const approved = appended.some((item) => isSourcedApproval(item, previous.gate));
  const cancelled = appended.some((item) => isAuditedCancellation(item, previous.gate));
  if (!approved && !cancelled && !isSourcedClosure(current) && !isSourcedHandoff(current)) {
    throw new ValidationError(
      `Task ${taskId} cannot leave ${previous.gate} without a same-gate approval, audited cancellation, or sourced closure/handoff record`,
    );
  }
};

const assertTaskIntegrity = (taskId, previous, current) => {
  if (!current) {
    if (previous.status === TASK_STATUS.BLOCKED_ON_USER) throw new ValidationError(`Task ${taskId} cannot be removed while waiting at ${previous.gate}`);
    return;
  }
  const priorEvidence = Array.isArray(previous.evidence) ? previous.evidence : [];
  const currentEvidence = Array.isArray(current.evidence) ? current.evidence : [];
  if (currentEvidence.length < priorEvidence.length || !same(currentEvidence.slice(0, priorEvidence.length), priorEvidence)) {
    throw new ValidationError(`Task ${taskId} evidence history is append-only`);
  }
  if (previous.status !== TASK_STATUS.BLOCKED_ON_USER) return;
  assertWaitingTaskIntegrity(taskId, previous, current, currentEvidence.slice(priorEvidence.length));
};

/** Reject client mutations that break migration markers, evidence history or the freeze of tasks waiting at a gate. */
export const assertStateIntegrity = (before, after) => {
  assertMarkersUnchanged(before, after);
  for (const [taskId, previous] of Object.entries(before.tasks ?? {})) assertTaskIntegrity(taskId, previous, after.tasks?.[taskId]);
};

/** Validate a computed mutation and the blocked_on_user readiness of every touched task; returns the mutation record. */
export const mutationResult = (before, state, index, touchedTaskIds = []) => {
  validateState(state);
  if (Number(state.schemaVersion) < STATE_SCHEMA_VERSION) {
    state.schemaVersion = STATE_SCHEMA_VERSION;
    state.archive ??= {};
    validateState(state);
  }
  assertStateIntegrity(before, state);
  for (const taskId of touchedTaskIds) {
    const task = state.tasks?.[taskId];
    if (task?.status === TASK_STATUS.BLOCKED_ON_USER && nextAction(task).classification !== NEXT_ACTION.AWAIT_USER)
      throw new ValidationError(`Task ${taskId} cannot enter or hold blocked_on_user unless its gate wait is valid and ready`);
  }
  return { state, index, touchedTaskIds };
};
/** A lead credential may never record human gate approvals (except the audited G1 rejection recovery). */
export const rejectLeadApprovals = (before, after) => {
  for (const [taskId, task] of Object.entries(after.tasks ?? {})) {
    const prior = before.tasks?.[taskId]?.evidence ?? [];
    const appended = (task.evidence ?? []).slice(prior.length).filter((item) => item.kind === EVIDENCE_KIND.APPROVAL);
    if (appended.some((item) => item.result === EVIDENCE_RESULT.PASS)) throw new ForbiddenError("lead credential cannot record human gate approval");
    if (
      appended.length &&
      !(
        appended.length === 1 &&
        appended[0].result === EVIDENCE_RESULT.FAIL &&
        appended[0].gate === GATE.G1_REVIEW &&
        before.tasks?.[taskId]?.phase === PHASE.BUILD &&
        before.tasks[taskId].status === TASK_STATUS.PAUSED &&
        before.tasks[taskId].handoff &&
        task.phase === PHASE.PLAN &&
        task.status === TASK_STATUS.ACTIVE
      )
    )
      throw new ForbiddenError("lead credential cannot record gate approval evidence");
  }
};
const SMALL_TRACK_REFUSED_MESSAGE = "fleet tasks cannot use the small track; create the task without --small, or write it without a track";
/** A lead credential may only create tasks at G0, finish wrapped tasks, or recover a rejected G1 handoff. */
export const assertLeadTransitions = (before, after) => {
  for (const [taskId, task] of Object.entries(after.tasks ?? {})) {
    const previous = before.tasks?.[taskId];
    // Only tasks this write creates or changes are checked, so a stale non-standard task cannot block writes to others.
    if ((!previous || !same(task, previous)) && task.track !== undefined && task.track !== TASK_TRACK.STANDARD) {
      throw new ValidationError(SMALL_TRACK_REFUSED_MESSAGE);
    }
    if (!previous) {
      if (
        task.phase !== PHASE.CLARIFY ||
        task.gate !== GATE.G0_CONFIRM ||
        task.status !== TASK_STATUS.ACTIVE ||
        task.evidence.some((item) => item.kind === EVIDENCE_KIND.APPROVAL)
      )
        throw new ValidationError("new fleet task must start active at G0 without approvals");
      continue;
    }
    if (task.phase === previous.phase) continue;
    if (
      previous.phase === PHASE.WRAP &&
      task.phase === PHASE.DONE &&
      previous.status === TASK_STATUS.ACTIVE &&
      task.status === TASK_STATUS.DONE &&
      task.gate === GATE.NONE &&
      hasCurrentBuildApproval(previous, GATE.G2_CODEREVIEW) &&
      !transitionDiagnostics(previous, PHASE.DONE).some((item) => item.level === DIAGNOSTIC_LEVEL.ERROR)
    )
      continue;
    if (
      previous.phase === PHASE.BUILD &&
      task.phase === PHASE.PLAN &&
      previous.status === TASK_STATUS.PAUSED &&
      previous.handoff &&
      task.status === TASK_STATUS.ACTIVE &&
      task.gate === GATE.G1_REVIEW &&
      task.evidence
        .slice(previous.evidence.length)
        .some((item) => item.kind === EVIDENCE_KIND.APPROVAL && item.gate === GATE.G1_REVIEW && item.result === EVIDENCE_RESULT.FAIL)
    )
      continue;
    throw new ForbiddenError(`lead credential cannot change phase ${previous.phase} to ${task.phase}; human gate approval is required`);
  }
  for (const [taskId, previous] of Object.entries(before.tasks ?? {}))
    if (!after.tasks?.[taskId] && !TERMINAL_TASK_STATUSES.includes(previous.status)) throw new ValidationError("active fleet task cannot be removed");
};

/** Raised when the expected revision is stale; carries the current snapshot. */
export class RevisionConflict extends Error {
  constructor(current) {
    super(`State revision conflict: expected a newer snapshot than ${current.revision}`);
    this.name = "RevisionConflict";
    this.current = current;
  }
}

/** Apply one typed state command to a snapshot without touching it; returns { state, index, touchedTaskIds }. */
export const applyStateCommand = (current, command) => {
  if (!command || typeof command !== "object" || typeof command.type !== "string") throw new ValidationError("state.apply requires a typed command");
  const state = structuredClone(current.state);
  let index = structuredClone(current.index);
  if (command.type === STATE_COMMAND.REPLACE_STATE) {
    if (!command.state || typeof command.state !== "object" || Array.isArray(command.state)) throw new ValidationError("replaceState requires an object state");
    const nextState = structuredClone(command.state);
    return mutationResult(current.state, nextState, index, [...new Set([...Object.keys(current.state.tasks ?? {}), ...Object.keys(nextState.tasks ?? {})])]);
  }
  if (command.type === STATE_COMMAND.UPSERT_TASK) {
    if (typeof command.taskId !== "string" || !command.taskId || !command.task || typeof command.task !== "object" || Array.isArray(command.task))
      throw new ValidationError("upsertTask requires taskId and task");
    state.tasks ??= {};
    state.tasks[command.taskId] = structuredClone(command.task);
    index = { ...index, taskIds: Object.keys(state.tasks).sort() };
    return mutationResult(current.state, state, index, [command.taskId]);
  }
  if (command.type === STATE_COMMAND.REMOVE_TASK) {
    if (typeof command.taskId !== "string" || !command.taskId) throw new ValidationError("removeTask requires taskId");
    delete state.tasks?.[command.taskId];
    index = { ...index, taskIds: Object.keys(state.tasks ?? {}).sort() };
    return mutationResult(current.state, state, index, [command.taskId]);
  }
  if (command.type === STATE_COMMAND.TRANSITION) {
    if (typeof command.taskId !== "string" || typeof command.target !== "string") throw new ValidationError("transition requires taskId and target");
    transitionTask(state, command.taskId, command.target);
    index = { ...index, taskIds: Object.keys(state.tasks ?? {}).sort() };
    return mutationResult(current.state, state, index, [command.taskId]);
  }
  if (command.type === STATE_COMMAND.REPLACE_INDEX) {
    if (!command.index || typeof command.index !== "object" || Array.isArray(command.index)) throw new ValidationError("replaceIndex requires an object index");
    return mutationResult(current.state, state, structuredClone(command.index));
  }
  throw new ValidationError(`Unsupported state command: ${command.type}`);
};

/** Validate the arguments of a state.apply call; throws the same messages for every adapter. */
export const assertApplyPreconditions = (expectedRevision, idempotencyKey, clientProjectRoot) => {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new ValidationError("expectedRevision must be a non-negative integer");
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) throw new ValidationError("idempotencyKey is required");
  if (typeof clientProjectRoot !== "string" || !clientProjectRoot.trim() || !isAbsolute(clientProjectRoot))
    throw new ValidationError("clientProjectRoot must be an absolute path");
};

/** Validate the idempotency key of a gate snapshot publication. */
export const assertSnapshotPreconditions = (idempotencyKey) => {
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) throw new ValidationError("idempotencyKey is required");
};

/** Validate the arguments of a gate decision (`approval` or `rejection`). */
export const assertGateDecisionPreconditions = (idempotencyKey, clientProjectRoot, decision) => {
  if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || typeof clientProjectRoot !== "string" || !isAbsolute(clientProjectRoot)) {
    throw new ValidationError(`invalid ${decision} precondition`);
  }
};

/**
 * Stamp the next revision on a computed mutation and build the response shared by state.apply and gate decisions.
 * `actionRoot` is the resolved client project root used for next-action commands; `updatedAt` is injectable.
 */
export const stateMutationResponse = (workspace, current, next, actionRoot, updatedAt = new Date().toISOString()) => {
  const revision = current.revision + 1;
  next.index = { ...next.index, sourceRevision: revision, updatedAt };
  const nextActions = Object.fromEntries(
    next.touchedTaskIds.flatMap((taskId) => (next.state.tasks?.[taskId] ? [[taskId, nextAction(next.state.tasks[taskId], actionRoot)]] : [])),
  );
  return { revision, updatedAt, response: { workspace, revision, state: next.state, index: next.index, nextActions, updatedAt } };
};
