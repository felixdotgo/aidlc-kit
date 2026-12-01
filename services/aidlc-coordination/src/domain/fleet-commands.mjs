/**
 * Pure fleet rules: feature DAG validation, the lease state machine, replay fences, resume verification and Git intents.
 * No database, environment or ambient clock; time is injected (default Date.now).
 */
import { createHash } from "node:crypto";
import { ruleNextAction as nextAction } from "./core-rules.mjs";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors.mjs";
import {
  EVIDENCE_KIND,
  EVIDENCE_RESULT,
  FLEET_COMMAND,
  GATE,
  GATE_CHECKPOINT_STATUS,
  GIT_OPERATION_STATUS,
  JOB_STATUS,
  LOOP_ROLE,
  NEXT_ACTION,
  OWNER_TOKEN_LENGTH,
  PHASE,
  PROVIDERS,
  REMOTE_LEASE_MS,
  SUPERVISOR_COMMAND_PREFIX,
  TASK_STATUS,
  isId,
} from "../constants/index.mjs";

const MAX_FEATURE_TASKS = 100;
const MAX_JOB_PATHS = 100;
const SESSION_ID_MAX_LENGTH = 256;
const JOB_CHECKPOINT_MAX_CHARS = 4000;
const JOB_REASON_MAX_CHARS = 2000;
const JOB_SUMMARY_MAX_CHARS = 2000;
/** Safety margin applied to the lead lease when fencing Git operations. */
export const GIT_FENCE_MARGIN_MS = 1000;

const now = () => Date.now();
const iso = (time) => new Date(time).toISOString();
const id = isId;
const branchName = (value) => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(value) && !value.includes("..") && !value.endsWith("/");
const copy = (value) => structuredClone(value);
/** Empty fleet record for a new workspace. */
export const initialFleet = () => ({ schemaVersion: 1, features: {}, leads: {}, supervisors: {}, jobs: {} });
const validLease = (value) => Number.isInteger(value) && value >= REMOTE_LEASE_MS.MIN && value <= REMOTE_LEASE_MS.MAX;

/** Raised when a fleet command conflicts with the stored lease, revision or Git state; carries the public current view. */
export class FleetConflict extends Error {
  constructor(message, current) {
    super(message);
    this.name = "FleetConflict";
    this.current = current;
  }
}

/** Validate a feature manifest (ids, branch, dependency DAG) and return its normalised form. */
export const validateFeature = (feature) => {
  if (
    !feature ||
    !id(feature.id) ||
    !Array.isArray(feature.tasks) ||
    !feature.tasks.length ||
    feature.tasks.length > MAX_FEATURE_TASKS ||
    !branchName(feature.integrationBranch)
  )
    throw new ValidationError("invalid feature manifest");
  const tasks = new Map();
  for (const task of feature.tasks) {
    if (!id(task?.id) || tasks.has(task.id) || !Array.isArray(task.dependsOn) || task.dependsOn.some((dependency) => !id(dependency)))
      throw new ValidationError("invalid or duplicate feature task");
    tasks.set(task.id, task);
  }
  const visiting = new Set(),
    visited = new Set();
  const visit = (taskId) => {
    if (!tasks.has(taskId)) throw new ValidationError(`unknown feature dependency: ${taskId}`);
    if (visiting.has(taskId)) throw new ValidationError("feature dependency cycle");
    if (visited.has(taskId)) return;
    visiting.add(taskId);
    for (const dependency of tasks.get(taskId).dependsOn) visit(dependency);
    visiting.delete(taskId);
    visited.add(taskId);
  };
  for (const taskId of tasks.keys()) visit(taskId);
  return {
    schemaVersion: 1,
    id: feature.id,
    integrationBranch: feature.integrationBranch,
    tasks: feature.tasks.map((task) => ({ id: task.id, dependsOn: [...new Set(task.dependsOn)] })),
  };
};

/** Per task: whether it is ready (not done, all dependencies done) and which dependencies still block it. */
export const featureReady = (feature, completedIds = []) => {
  const completed = new Set(completedIds);
  return feature.tasks.map((task) => ({
    taskId: task.id,
    ready: !completed.has(task.id) && task.dependsOn.every((dependency) => completed.has(dependency)),
    blockers: task.dependsOn.filter((dependency) => !completed.has(dependency)),
  }));
};

/** Validate a manifest and require every member task to exist in canonical state and not belong to another feature. */
export const validateCanonicalFeature = (feature, state) => {
  const manifest = validateFeature(feature);
  for (const member of manifest.tasks) {
    const task = state.tasks?.[member.id];
    if (!task) throw new ValidationError(`feature task does not exist in canonical state: ${member.id}`);
    if (task.featureId && task.featureId !== manifest.id) throw new ValidationError(`task belongs to another feature: ${member.id}`);
  }
  return manifest;
};

const tokenHash = (token) => createHash("sha256").update(token).digest("hex");
const requireSupervisor = (state, taskId, actor, epoch, time, ownerToken) => {
  const supervisor = state.supervisors?.[taskId];
  if (
    !supervisor ||
    supervisor.actor !== actor ||
    supervisor.epoch !== epoch ||
    Date.parse(supervisor.expiresAt) <= time ||
    typeof ownerToken !== "string" ||
    tokenHash(ownerToken) !== supervisor.ownerTokenHash
  )
    throw new FleetConflict("stale or expired supervisor claim");
  return supervisor;
};
const verifyBoundSupervisor = (state, lead, time) => {
  if (state.supervisors?.[lead.taskId]) {
    const supervisor = state.supervisors[lead.taskId];
    if (
      !lead.supervisorEpoch ||
      supervisor.epoch !== lead.supervisorEpoch ||
      supervisor.actor !== lead.actor ||
      supervisor.ownerTokenHash !== lead.supervisorOwnerTokenHash ||
      Date.parse(supervisor.expiresAt) <= time
    )
      throw new FleetConflict("stale or expired bound supervisor claim");
  }
};
const requireLead = (state, taskId, actor, epoch, time, ownerToken) => {
  const lead = state.leads[taskId];
  if (
    !lead ||
    lead.actor !== actor ||
    lead.epoch !== epoch ||
    Date.parse(lead.expiresAt) <= time ||
    (lead.ownerTokenHash && (typeof ownerToken !== "string" || tokenHash(ownerToken) !== lead.ownerTokenHash))
  )
    throw new FleetConflict("stale or expired lead claim");
  verifyBoundSupervisor(state, lead, time);
  return lead;
};
const requireJob = (state, jobId, actor, epoch, time) => {
  const job = state.jobs[jobId];
  if (!job || job.workerId !== actor || job.epoch !== epoch || job.state !== JOB_STATUS.LEASED || Date.parse(job.expiresAt) <= time)
    throw new FleetConflict("stale or expired job claim");
  const lead = state.leads[job.taskId];
  if (state.supervisors?.[job.taskId] && (!lead || lead.epoch !== job.leadEpoch || Date.parse(lead.expiresAt) <= time))
    throw new FleetConflict("job lead lease is stale");
  if (lead) verifyBoundSupervisor(state, lead, time);
  return job;
};
const validChangedPaths = (job, paths) =>
  Array.isArray(paths) &&
  paths.length <= MAX_JOB_PATHS &&
  paths.every(
    (path) =>
      typeof path === "string" &&
      Boolean(path) &&
      !path.startsWith("/") &&
      !path.split("/").includes("..") &&
      job.ownedPaths.some((scope) => path === scope || path.startsWith(`${scope.replace(/\/$/, "")}/`)),
  );

const isOwnerToken = (value) => typeof value === "string" && value.length >= OWNER_TOKEN_LENGTH.MIN && value.length <= OWNER_TOKEN_LENGTH.MAX;
const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

const applyFeatureCommand = (state, c, { role, time }) => {
  if (role !== LOOP_ROLE.LEAD) throw new ForbiddenError("lead credential required");
  const feature = validateFeature(c.feature);
  for (const existing of Object.values(state.features)) {
    for (const member of existing.tasks) {
      if (existing.id !== feature.id && feature.tasks.some((task) => task.id === member.id)) {
        throw new ValidationError(`task already belongs to feature ${existing.id}`);
      }
    }
  }
  const old = state.features[feature.id];
  if (old && c.feature.revision !== old.revision) throw new FleetConflict("feature revision conflict");
  state.features[feature.id] = { ...feature, revision: (old?.revision ?? 0) + 1, updatedAt: iso(time) };
};

const applySupervisorClaim = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.LEAD || !id(c.taskId) || !validLease(c.leaseMs) || !isOwnerToken(c.ownerToken)) throw new ValidationError("invalid supervisor claim");
  state.supervisors ??= {};
  const old = state.supervisors[c.taskId];
  const lead = state.leads[c.taskId];
  if ((old && Date.parse(old.expiresAt) > time) || (lead && Date.parse(lead.expiresAt) > time)) {
    throw new FleetConflict("supervisor or prior lead claim is held");
  }
  state.supervisors[c.taskId] = {
    taskId: c.taskId,
    actor,
    epoch: (old?.epoch ?? 0) + 1,
    expiresAt: iso(time + c.leaseMs),
    ownerTokenHash: tokenHash(c.ownerToken),
  };
};

const applySupervisorLease = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.LEAD || !id(c.taskId) || !Number.isInteger(c.epoch)) throw new ValidationError("invalid supervisor mutation");
  const supervisor = requireSupervisor(state, c.taskId, actor, c.epoch, time, c.ownerToken);
  if (c.type === FLEET_COMMAND.SUPERVISOR_HEARTBEAT) {
    if (!validLease(c.leaseMs)) throw new ValidationError("invalid lease duration");
    supervisor.expiresAt = iso(time + c.leaseMs);
  } else supervisor.expiresAt = iso(time);
};

const applyRunClaim = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.LEAD || !id(c.taskId) || !validLease(c.leaseMs)) throw new ValidationError("invalid lead claim");
  if (c.ownerToken !== undefined && !isOwnerToken(c.ownerToken)) throw new ValidationError("invalid owner token");
  const supervisor = state.supervisors?.[c.taskId];
  if (supervisor) {
    requireSupervisor(state, c.taskId, actor, c.supervisorEpoch, time, c.supervisorOwnerToken);
    if (typeof c.ownerToken !== "string" || c.ownerToken.length < OWNER_TOKEN_LENGTH.MIN) {
      throw new ValidationError("supervised run requires a secret owner token");
    }
  }
  const old = state.leads[c.taskId];
  if (old && Date.parse(old.expiresAt) > time) throw new FleetConflict("lead claim is held");
  state.leads[c.taskId] = {
    taskId: c.taskId,
    actor,
    epoch: (old?.epoch ?? 0) + 1,
    expiresAt: iso(time + c.leaseMs),
    ...(c.ownerToken ? { ownerTokenHash: tokenHash(c.ownerToken) } : {}),
    ...(supervisor
      ? {
          supervisorEpoch: supervisor.epoch,
          supervisorOwnerTokenHash: supervisor.ownerTokenHash,
          ...(c.checkpointSnapshotId ? { checkpointSnapshotId: c.checkpointSnapshotId } : {}),
        }
      : {}),
  };
  for (const job of Object.values(state.jobs)) {
    if (job.taskId === c.taskId && job.state !== JOB_STATUS.INTEGRATED && job.leadEpoch < state.leads[c.taskId].epoch) {
      job.state = JOB_STATUS.UNCERTAIN;
      job.uncertainAt = iso(time);
      job.expiresAt = null;
    }
  }
};

const applyRunLease = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.LEAD || !id(c.taskId) || !Number.isInteger(c.epoch)) throw new ValidationError("invalid lead mutation");
  const lead = requireLead(state, c.taskId, actor, c.epoch, time, c.ownerToken);
  if (c.type === FLEET_COMMAND.RUN_HEARTBEAT) {
    if (!validLease(c.leaseMs)) throw new ValidationError("invalid lease duration");
    lead.expiresAt = iso(time + c.leaseMs);
  } else lead.expiresAt = iso(time);
};

const validScheduleInput = (c) =>
  id(c.jobId) &&
  id(c.taskId) &&
  id(c.itemId) &&
  id(c.workerId) &&
  PROVIDERS.includes(c.agent) &&
  Number.isInteger(c.attempt) &&
  c.attempt >= 1 &&
  Array.isArray(c.ownedPaths) &&
  c.ownedPaths.length <= MAX_JOB_PATHS &&
  !c.ownedPaths.some((path) => typeof path !== "string" || !path || path.startsWith("/") || path.split("/").includes("..")) &&
  COMMIT_SHA_PATTERN.test(c.baseCommit) &&
  branchName(c.branch);

const applyJobSchedule = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.LEAD || !validScheduleInput(c)) throw new ValidationError("invalid job schedule");
  requireLead(state, c.taskId, actor, c.leadEpoch, time, c.ownerToken);
  if (state.jobs[c.jobId]) throw new FleetConflict("job ID already exists");
  const priorJobs = Object.values(state.jobs).filter((job) => job.taskId === c.taskId && job.itemId === c.itemId);
  if (priorJobs.some((job) => job.state === JOB_STATUS.INTEGRATED)) throw new FleetConflict("item already integrated");
  if (priorJobs.some((job) => ![JOB_STATUS.INTEGRATED, JOB_STATUS.UNCERTAIN].includes(job.state))) throw new FleetConflict("item already has an active job");
  if (priorJobs.length && c.attempt <= Math.max(...priorJobs.map((job) => job.attempt)))
    throw new FleetConflict("job attempt must increase after reconciliation");
  state.jobs[c.jobId] = {
    schemaVersion: 1,
    id: c.jobId,
    taskId: c.taskId,
    itemId: c.itemId,
    workerId: c.workerId,
    agent: c.agent,
    attempt: c.attempt,
    leadEpoch: c.leadEpoch,
    epoch: 0,
    ownedPaths: c.ownedPaths,
    baseCommit: c.baseCommit,
    branch: c.branch,
    state: JOB_STATUS.READY,
    expiresAt: null,
    uncertainAt: null,
    sessionId: null,
    checkpoint: null,
    report: null,
  };
};

const applyJobClaim = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.WORKER || !id(c.jobId) || !validLease(c.leaseMs)) throw new ValidationError("invalid job claim");
  const job = state.jobs[c.jobId];
  if (!job || job.workerId !== actor) throw new ValidationError("job is not assigned to worker");
  const lead = state.leads[job.taskId];
  if (!lead || lead.epoch !== job.leadEpoch || Date.parse(lead.expiresAt) <= time) throw new FleetConflict("stale or expired lead claim");
  verifyBoundSupervisor(state, lead, time);
  if (job.state === JOB_STATUS.LEASED) {
    throw new FleetConflict(Date.parse(job.expiresAt) > time ? "job lease is held" : "expired job lease requires lead reconciliation");
  }
  if (job.state !== JOB_STATUS.READY) throw new FleetConflict("job requires lead reconciliation");
  job.epoch += 1;
  job.state = JOB_STATUS.LEASED;
  job.expiresAt = iso(time + c.leaseMs);
  job.sessionId = null;
  job.checkpoint = null;
};

const recordJobCheckpoint = (job, c) => {
  if (
    typeof c.sessionId !== "string" ||
    !c.sessionId ||
    c.sessionId.length > SESSION_ID_MAX_LENGTH ||
    typeof c.checkpoint !== "string" ||
    c.checkpoint.length > JOB_CHECKPOINT_MAX_CHARS
  ) {
    throw new ValidationError("invalid job checkpoint");
  }
  if (job.sessionId && job.sessionId !== c.sessionId) throw new FleetConflict("job session cannot change within a leased attempt");
  job.sessionId = c.sessionId;
  job.checkpoint = c.checkpoint;
};

const recordJobAbandon = (job, c, time) => {
  if (typeof c.reason !== "string" || !c.reason.trim() || c.reason.length > JOB_REASON_MAX_CHARS) throw new ValidationError("invalid abandonment reason");
  job.state = JOB_STATUS.UNCERTAIN;
  job.uncertainAt = iso(time);
  job.report = { reason: c.reason, reportedAt: iso(time) };
  job.expiresAt = iso(time);
};

const recordJobReport = (job, c, time) => {
  if (!COMMIT_SHA_PATTERN.test(c.commitSha) || !validChangedPaths(job, c.changedPaths)) throw new ValidationError("invalid or out-of-scope job report");
  job.report = {
    commitSha: c.commitSha,
    changedPaths: c.changedPaths,
    summary: typeof c.summary === "string" ? c.summary.slice(0, JOB_SUMMARY_MAX_CHARS) : "",
    reportedAt: iso(time),
  };
  job.state = JOB_STATUS.REPORTED;
  job.expiresAt = iso(time);
};

const applyJobWorkerMutation = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.WORKER || !id(c.jobId) || !Number.isInteger(c.epoch)) throw new ValidationError("invalid job mutation");
  const job = requireJob(state, c.jobId, actor, c.epoch, time);
  const lead = state.leads[job.taskId];
  if (!lead || lead.epoch !== job.leadEpoch || Date.parse(lead.expiresAt) <= time) throw new FleetConflict("stale or expired lead claim");
  if (c.type === FLEET_COMMAND.JOB_HEARTBEAT) {
    if (!validLease(c.leaseMs)) throw new ValidationError("invalid lease duration");
    job.expiresAt = iso(time + c.leaseMs);
  } else if (c.type === FLEET_COMMAND.JOB_CHECKPOINT) recordJobCheckpoint(job, c);
  else if (c.type === FLEET_COMMAND.JOB_ABANDON) recordJobAbandon(job, c, time);
  else recordJobReport(job, c, time);
};

const applyJobRecover = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.LEAD || !id(c.jobId)) throw new ValidationError("invalid job recovery");
  const job = state.jobs[c.jobId];
  if (!job) throw new NotFoundError("unknown job");
  requireLead(state, job.taskId, actor, c.leadEpoch, time, c.ownerToken);
  if (![JOB_STATUS.UNCERTAIN, JOB_STATUS.READY].includes(job.state)) throw new FleetConflict("job is not awaiting recovery");
  if (!COMMIT_SHA_PATTERN.test(c.commitSha) || !validChangedPaths(job, c.changedPaths)) throw new ValidationError("invalid or out-of-scope recovered commit");
  job.leadEpoch = c.leadEpoch;
  job.report = {
    commitSha: c.commitSha,
    changedPaths: c.changedPaths,
    summary: typeof c.summary === "string" ? c.summary.slice(0, JOB_SUMMARY_MAX_CHARS) : "",
    recoveredAt: iso(time),
  };
  job.state = JOB_STATUS.REPORTED;
  job.expiresAt = null;
  job.uncertainAt = null;
};

const RECONCILE_TARGETS = [JOB_STATUS.READY, JOB_STATUS.UNCERTAIN, JOB_STATUS.INTEGRATED];

const applyJobReconcile = (state, c, { actor, role, time }) => {
  if (role !== LOOP_ROLE.LEAD || !id(c.jobId) || !RECONCILE_TARGETS.includes(c.state)) throw new ValidationError("invalid job reconciliation");
  const job = state.jobs[c.jobId];
  if (!job) throw new NotFoundError("unknown job");
  requireLead(state, job.taskId, actor, c.leadEpoch, time, c.ownerToken);
  if (c.state === JOB_STATUS.INTEGRATED && (job.state !== JOB_STATUS.REPORTED || !job.report?.commitSha || job.leadEpoch !== c.leadEpoch)) {
    throw new ValidationError("only a current-epoch reported commit may be integrated");
  }
  if (c.state === JOB_STATUS.READY) {
    if (job.state !== JOB_STATUS.UNCERTAIN) throw new ValidationError("only an uncertain job may be retried");
    job.leadEpoch = c.leadEpoch;
    job.sessionId = null;
    job.checkpoint = null;
    job.report = null;
    job.uncertainAt = null;
  }
  if (c.state === JOB_STATUS.UNCERTAIN) job.uncertainAt = iso(time);
  if (c.state === JOB_STATUS.INTEGRATED) job.uncertainAt = null;
  job.state = c.state;
  job.expiresAt = null;
};

const FLEET_COMMAND_HANDLERS = new Map([
  [FLEET_COMMAND.FEATURE_APPLY, applyFeatureCommand],
  [FLEET_COMMAND.SUPERVISOR_CLAIM, applySupervisorClaim],
  [FLEET_COMMAND.SUPERVISOR_HEARTBEAT, applySupervisorLease],
  [FLEET_COMMAND.SUPERVISOR_RELEASE, applySupervisorLease],
  [FLEET_COMMAND.RUN_CLAIM, applyRunClaim],
  [FLEET_COMMAND.RUN_HEARTBEAT, applyRunLease],
  [FLEET_COMMAND.RUN_RELEASE, applyRunLease],
  [FLEET_COMMAND.JOB_SCHEDULE, applyJobSchedule],
  [FLEET_COMMAND.JOB_CLAIM, applyJobClaim],
  [FLEET_COMMAND.JOB_HEARTBEAT, applyJobWorkerMutation],
  [FLEET_COMMAND.JOB_CHECKPOINT, applyJobWorkerMutation],
  [FLEET_COMMAND.JOB_REPORT, applyJobWorkerMutation],
  [FLEET_COMMAND.JOB_ABANDON, applyJobWorkerMutation],
  [FLEET_COMMAND.JOB_RECOVER, applyJobRecover],
  [FLEET_COMMAND.JOB_RECONCILE, applyJobReconcile],
]);

/** Pure lease state machine: returns the next fleet state for a command, or throws; time is injectable (epoch ms). */
export const applyFleetCommand = (before, command, actor, role, time = now()) => {
  const state = copy(before);
  const c = command ?? {};
  const handler = FLEET_COMMAND_HANDLERS.get(c.type);
  if (!handler) throw new ValidationError("unsupported fleet command");
  handler(state, c, { actor, role, time });
  return state;
};

/** Validate the identity and revision preconditions of a fleet mutation. */
export const validateMutation = (workspace, revision, key, actor, role) => {
  if (!id(workspace) || !Number.isInteger(revision) || revision < 0 || !id(key) || !id(actor) || ![LOOP_ROLE.LEAD, LOOP_ROLE.WORKER].includes(role))
    throw new ValidationError("invalid fleet mutation precondition");
};
/** Copy of a fleet record with every owner token hash removed. */
export const publicFleet = (input) => {
  const fleet = copy(input);
  for (const entry of Object.values(fleet.leads ?? {})) {
    delete entry.ownerTokenHash;
    delete entry.supervisorOwnerTokenHash;
  }
  for (const entry of Object.values(fleet.supervisors ?? {})) delete entry.ownerTokenHash;
  return fleet;
};
/** Digest of the caller identity and command, used to detect idempotency key reuse with a different payload. */
export const payloadDigest = (role, actor, command) =>
  createHash("sha256")
    .update(JSON.stringify([role, actor, command]))
    .digest("hex");
/** Re-check the lease fences of a replayed command; time is injectable (epoch ms). */
export const verifyReplayFence = (state, command, actor, role, time = now()) => {
  const type = command.type;
  if (type.startsWith(SUPERVISOR_COMMAND_PREFIX))
    return requireSupervisor(
      state,
      command.taskId,
      actor,
      type === FLEET_COMMAND.SUPERVISOR_CLAIM ? state.supervisors?.[command.taskId]?.epoch : command.epoch,
      time,
      command.ownerToken,
    );
  if (type === FLEET_COMMAND.RUN_CLAIM) return requireLead(state, command.taskId, actor, state.leads?.[command.taskId]?.epoch, time, command.ownerToken);
  if (type === FLEET_COMMAND.RUN_HEARTBEAT || type === FLEET_COMMAND.RUN_RELEASE)
    return requireLead(state, command.taskId, actor, command.epoch, time, command.ownerToken);
  if ([FLEET_COMMAND.JOB_SCHEDULE, FLEET_COMMAND.JOB_RECONCILE, FLEET_COMMAND.JOB_RECOVER].includes(type))
    return requireLead(state, command.taskId ?? state.jobs?.[command.jobId]?.taskId, actor, command.leadEpoch, time, command.ownerToken);
  if ([FLEET_COMMAND.JOB_CLAIM, FLEET_COMMAND.JOB_HEARTBEAT, FLEET_COMMAND.JOB_CHECKPOINT, FLEET_COMMAND.JOB_REPORT, FLEET_COMMAND.JOB_ABANDON].includes(type))
    return requireJob(state, command.jobId, actor, type === FLEET_COMMAND.JOB_CLAIM ? state.jobs?.[command.jobId]?.epoch : command.epoch, time);
};
/** Verify a supervised run claim against the canonical state row, gate checkpoint and review snapshot. */
export const verifyResume = (command, row, checkpoint, review) => {
  if (!row || !Number.isSafeInteger(command.expectedStateRevision) || command.expectedStateRevision !== Number(row.revision))
    throw new FleetConflict("canonical revision changed before run claim");
  const state = typeof row.state === "string" ? JSON.parse(row.state) : row.state;
  const task = state?.tasks?.[command.taskId];
  if (
    !task ||
    typeof command.expectedTaskDigest !== "string" ||
    createHash("sha256").update(JSON.stringify(task)).digest("hex") !== command.expectedTaskDigest ||
    task.status !== TASK_STATUS.ACTIVE ||
    task.handoff ||
    nextAction(task).classification !== NEXT_ACTION.RUN_PHASE
  )
    throw new FleetConflict("canonical task changed or is not runnable");
  if (checkpoint?.status === GATE_CHECKPOINT_STATUS.PENDING) throw new FleetConflict("human approval is still pending");
  if (checkpoint?.status === GATE_CHECKPOINT_STATUS.APPROVED) {
    const target = { [GATE.G0_CONFIRM]: PHASE.PLAN, [GATE.G1_REVIEW]: PHASE.BUILD, [GATE.G2_CODEREVIEW]: PHASE.WRAP }[checkpoint.gate];
    const originalPhase = { [GATE.G0_CONFIRM]: PHASE.CLARIFY, [GATE.G1_REVIEW]: PHASE.PLAN, [GATE.G2_CODEREVIEW]: PHASE.BUILD }[checkpoint.gate];
    if (
      checkpoint.phase !== originalPhase ||
      command.checkpointSnapshotId !== checkpoint.snapshot_id ||
      command.checkpointApprovalRevision !== Number(checkpoint.approval_revision) ||
      Number(row.revision) !== Number(checkpoint.approval_revision) ||
      !review ||
      review.task_id !== command.taskId ||
      review.gate !== checkpoint.gate ||
      review.task_digest !== checkpoint.task_digest ||
      Number(review.state_revision) !== Number(checkpoint.state_revision) ||
      review.integration_commit !== checkpoint.integration_commit ||
      task.phase !== target ||
      !task.evidence?.some(
        (e) =>
          e.kind === EVIDENCE_KIND.APPROVAL &&
          e.gate === checkpoint.gate &&
          e.result === EVIDENCE_RESULT.PASS &&
          typeof e.source === "string" &&
          e.source.trim(),
      )
    )
      throw new FleetConflict("approved gate checkpoint is stale or mismatched");
  } else if (command.checkpointSnapshotId !== undefined || command.checkpointApprovalRevision !== undefined)
    throw new FleetConflict("unexpected checkpoint precondition");
};
/** Validate and normalise a Git operation intent. */
export const gitIntent = (input) => {
  const { workspace, taskId, epoch, ownerToken, operationId, ref, oldOid, newOid } = input ?? {};
  if (
    !id(workspace) ||
    !id(taskId) ||
    !Number.isInteger(epoch) ||
    typeof ownerToken !== "string" ||
    !id(operationId) ||
    typeof ref !== "string" ||
    !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(ref) ||
    ref.includes("..") ||
    ref.endsWith("/") ||
    !/^[a-f0-9]{40}$/.test(oldOid ?? "") ||
    !/^[a-f0-9]{40}$/.test(newOid ?? "") ||
    oldOid === newOid
  )
    throw new ValidationError("invalid Git operation intent");
  return { workspace, taskId, epoch, ownerToken, operationId, ref, oldOid, newOid };
};
/** Require a supervisor-bound live lead lease (with a safety margin) for a Git operation; time is injectable (epoch ms). */
export const gitFence = (fleet, taskId, epoch, ownerToken, marginMs = GIT_FENCE_MARGIN_MS, time = now()) => {
  const lead = fleet?.leads?.[taskId];
  if (!fleet?.supervisors?.[taskId] || !lead) throw new FleetConflict("Git gateway requires supervisor-bound run");
  requireLead(fleet, taskId, lead.actor, epoch, time + marginMs, ownerToken);
};

/** Idempotency key scoped to the caller's role and actor. */
export const scopedKey = (role, actor, idempotencyKey) => `${role}:${actor}:${idempotencyKey}`;

/**
 * Commands that renew a lease the caller holds: heartbeats and the job checkpoint. Their own fence (actor, epoch, owner token and expiry
 * of the lease, checked against the record under the write lock) proves the caller still holds it, so a stale document revision does
 * not refuse them. Every other command is guarded by the document revision alone.
 */
const LEASE_RENEWAL_COMMANDS = new Set([
  FLEET_COMMAND.SUPERVISOR_HEARTBEAT,
  FLEET_COMMAND.RUN_HEARTBEAT,
  FLEET_COMMAND.JOB_HEARTBEAT,
  FLEET_COMMAND.JOB_CHECKPOINT,
]);

/** True when the command is a lease renewal that its fence alone authorises (see LEASE_RENEWAL_COMMANDS). */
export const isLeaseRenewal = (command) => LEASE_RENEWAL_COMMANDS.has(command.type);

/** Error for a replayed key whose stored payload digest differs from the current command. */
export const replayMismatchError = () => new FleetConflict("idempotency payload mismatch");

/** True when a supervised run claim must be verified against canonical state and the gate checkpoint. */
export const requiresResumeCheck = (fleet, command) => command.type === FLEET_COMMAND.RUN_CLAIM && Boolean(fleet.supervisors?.[command.taskId]);

/** True when a command must be refused while a Git operation of its task is still pending. */
export const blocksOnPendingGitOperation = (command) => command.type === FLEET_COMMAND.JOB_SCHEDULE;

/** Checkpoint snapshot a job schedule consumes, or undefined when the command consumes none. */
export const dispatchCheckpointId = (fleet, command) =>
  command.type === FLEET_COMMAND.JOB_SCHEDULE ? fleet.leads?.[command.taskId]?.checkpointSnapshotId : undefined;

/** Error raised when a committed fleet mutation is refused because Git work is pending. */
export const pendingGitOperationConflict = () => new FleetConflict("pending Git operation requires reconciliation");

/** Public response for a committed fleet mutation. */
export const fleetResponse = (workspace, revision, fleet, time = now()) => ({ workspace, revision, fleet: publicFleet(fleet), updatedAt: iso(time) });

/** Conflict raised when the expected fleet revision is stale; carries the public current view. */
export const fleetRevisionConflict = (current) => new FleetConflict("fleet revision conflict", { ...current, fleet: publicFleet(current.fleet) });

/** Validate a Git operation lookup request. */
export const assertGitLookup = ({ workspace, operationId }) => {
  if (!id(workspace) || !id(operationId)) throw new ValidationError("invalid Git operation lookup");
};

/** Validate a Git fence request (identity fields and callback). */
export const assertGitFenceRequest = ({ workspace, taskId, epoch, ownerToken, operationId }, callback) => {
  if (!id(workspace) || !id(taskId) || !Number.isInteger(epoch) || typeof ownerToken !== "string" || !id(operationId) || typeof callback !== "function") {
    throw new ValidationError("invalid Git fence request");
  }
};

/** A repeated prepare must describe exactly the stored operation. */
export const assertGitIntentMatches = (old, intent) => {
  if (old.taskId !== intent.taskId || old.epoch !== intent.epoch || old.ref !== intent.ref || old.oldOid !== intent.oldOid || old.newOid !== intent.newOid) {
    throw new FleetConflict("Git operation intent mismatch");
  }
};

/** Only a pending operation of the same task and epoch may be completed under the fence. */
export const assertGitOperationPending = (record, taskId, epoch) => {
  if (!record || record.taskId !== taskId || record.epoch !== epoch || record.status !== GIT_OPERATION_STATUS.PENDING) {
    throw new FleetConflict("Git operation is absent, stale or already completed");
  }
};
