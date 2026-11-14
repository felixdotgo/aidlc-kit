import { randomUUID } from "node:crypto";
import { explainFleetConflict } from "./loop-holder.mjs";
import { EVIDENCE_KIND, EVIDENCE_RESULT, FLEET_ERROR_CODE, GATE_CHECKPOINT_STATUS, ITEM_STATUS, JOB_STATUS } from "./constants/index.mjs";

/** Coordination service MCP tools this adapter calls. */
const MCP_TOOL = Object.freeze({
  FLEET_GET: "fleet_get",
  STATE_GET: "state_get",
  STATE_APPLY: "state_apply",
  TASK_GET: "task_get",
  SUPERVISOR_CLAIM: "supervisor_claim",
  SUPERVISOR_HEARTBEAT: "supervisor_heartbeat",
  SUPERVISOR_RELEASE: "supervisor_release",
  GATE_CHECKPOINT_GET: "gate_checkpoint_get",
  GATE_SNAPSHOT_PUT: "gate_snapshot_put",
  FEATURE_READY: "feature_ready",
  RUN_CLAIM: "run_claim",
  RUN_HEARTBEAT: "run_heartbeat",
  RUN_RELEASE: "run_release",
  JOB_SCHEDULE: "job_schedule",
  JOB_CLAIM: "job_claim",
  JOB_HEARTBEAT: "job_heartbeat",
  JOB_CHECKPOINT: "job_checkpoint",
  JOB_REPORT: "job_report",
  JOB_ABANDON: "job_abandon",
  JOB_RECONCILE: "job_reconcile",
  JOB_RECOVER: "job_recover",
});
/** Lifecycle state commands sent through state_apply. */
const STATE_COMMAND = Object.freeze({ UPSERT_TASK: "upsertTask" });
/** Attempts of a revision-conflicted mutation when retrying is enabled. */
const REVISION_RETRY_ATTEMPTS = 3;
/** Longest abandon reason, in characters. */
const ABANDON_REASON_MAX_LENGTH = 2000;

const idempotency = () => randomUUID();

/** Map the coordination service's versioned MCP tools to the headless runner. */
export function createFleetRemoteRepository({ callTool, url, token, workspace, root, workerId }) {
  if (typeof callTool !== "function" || !url || !token || !workspace || !root) throw new Error("Fleet remote requires MCP callTool, URL, token, workspace, and project root");
  // A FleetConflict keeps its code/current for retry logic; its message gains
  // a lease/claim explanation and the inspect command (original kept in parentheses).
  const call = async (name, args) => {
    try { return await callTool({ url, token, name, args: { workspace, ...args } }); }
    catch (error) {
      if (error?.code === FLEET_ERROR_CODE.FLEET_CONFLICT && typeof error.message === "string") error.message = explainFleetConflict(error.message);
      throw error;
    }
  };
  let ownerToken;
  let supervisorToken, supervisorEpoch, supervisorTask;
  const fleet = () => call(MCP_TOOL.FLEET_GET, {});
  const owner = () => { if (!ownerToken) throw new Error("Lead owner token unavailable"); return ownerToken; };
  const mutation = async (name, args, key, retryRevision = false) => {
    const mutationKey = key ?? idempotency();
    for (let attempt = 0; attempt < (retryRevision ? REVISION_RETRY_ATTEMPTS : 1); attempt++) {
      const current = await fleet();
      try { return await call(name, { expectedRevision: current.revision, idempotencyKey: mutationKey, ...args }); }
      catch (error) { if (!retryRevision || error?.code !== FLEET_ERROR_CODE.FLEET_CONFLICT || attempt === REVISION_RETRY_ATTEMPTS - 1) throw error; }
    }
  };
  const normalizeJob = (job) => job && ({ ...job, assignmentId: job.id, expiresAt: job.expiresAt });
  return {
    leadOwnerToken: owner,
    claimSupervisor: async ({ taskId, leaseMs, idempotencyKey }) => {
      if (supervisorToken) throw new Error("Supervisor already claimed by this adapter");
      const token = randomUUID() + randomUUID();
      const value = await mutation(MCP_TOOL.SUPERVISOR_CLAIM, { taskId, leaseMs, ownerToken: token }, idempotencyKey);
      const claim = value.fleet.supervisors[taskId];
      if (!Number.isSafeInteger(claim?.epoch)) throw new Error("Supervisor claim lacks epoch");
      supervisorToken = token; supervisorEpoch = claim.epoch; supervisorTask = taskId;
      return claim;
    },
    renewSupervisor: async ({ taskId, leaseMs }) => {
      if (taskId !== supervisorTask || !supervisorToken) throw new Error("Supervisor ownership unavailable");
      return mutation(MCP_TOOL.SUPERVISOR_HEARTBEAT, { taskId, epoch: supervisorEpoch, leaseMs, ownerToken: supervisorToken }, undefined, true);
    },
    releaseSupervisor: async ({ taskId }) => {
      if (taskId !== supervisorTask || !supervisorToken) throw new Error("Supervisor ownership unavailable");
      const result = await mutation(MCP_TOOL.SUPERVISOR_RELEASE, { taskId, epoch: supervisorEpoch, ownerToken: supervisorToken });
      supervisorToken = undefined; supervisorEpoch = undefined; supervisorTask = undefined;
      return result;
    },
    readGateCheckpoint: async ({ taskId }) => call(MCP_TOOL.GATE_CHECKPOINT_GET, { taskId }),
    getFeature: async ({ featureId }) => (await fleet()).fleet.features[featureId] ?? null,
    featureReady: async ({ featureId }) => call(MCP_TOOL.FEATURE_READY, { featureId }),
    listAllJobs: async () => Object.values((await fleet()).fleet.jobs).map(normalizeJob),
    /** Every canonical task in the workspace (unordered), for daemon task discovery. */
    listTasks: async () => {
      const value = await call(MCP_TOOL.STATE_GET, {});
      const tasks = value?.state?.tasks;
      if (!tasks || typeof tasks !== "object" || Array.isArray(tasks)) throw new Error("Invalid remote workspace state");
      return Object.values(tasks);
    },
    readTask: async ({ taskId }) => {
      const value = await call(MCP_TOOL.TASK_GET, { taskId, clientProjectRoot: root });
      return { task: value.task, nextAction: value.nextAction, revision: value.revision };
    },
    claimLead: async ({ taskId, leaseMs, idempotencyKey, expectedStateRevision, expectedTaskDigest, checkpoint }) => {
      ownerToken = randomUUID() + randomUUID();
      if (supervisorToken && supervisorTask !== taskId) throw new Error("Supervisor task mismatch");
      const binding = supervisorToken ? { supervisorEpoch, supervisorOwnerToken: supervisorToken, expectedStateRevision, expectedTaskDigest, ...(checkpoint?.status === GATE_CHECKPOINT_STATUS.APPROVED ? { checkpointSnapshotId: checkpoint.snapshotId, checkpointApprovalRevision: checkpoint.approvalRevision } : {}) } : {};
      const value = await mutation(MCP_TOOL.RUN_CLAIM, { taskId, leaseMs, ownerToken, ...binding }, idempotencyKey);
      return value.fleet.leads[taskId];
    },
    renewLead: async ({ taskId, epoch, leaseMs }) => mutation(MCP_TOOL.RUN_HEARTBEAT, { taskId, epoch, leaseMs, ownerToken: owner() }, undefined, true),
    releaseLead: async ({ taskId, epoch }) => mutation(MCP_TOOL.RUN_RELEASE, { taskId, epoch, ownerToken: owner() }),
    listJobs: async ({ taskId }) => Object.values((await fleet()).fleet.jobs).filter((job) => job.taskId === taskId).map(normalizeJob),
    scheduleJob: async ({ taskId, itemId, workerId: assignedWorker, leadEpoch, baseCommit, branch, ownedPaths, agent, idempotencyKey }) => {
      const before = await fleet();
      const prior = Object.values(before.fleet.jobs).filter((job) => job.taskId === taskId && job.itemId === itemId);
      const attempt = Math.max(0, ...prior.map((job) => job.attempt)) + 1;
      const jobId = randomUUID();
      const value = await call(MCP_TOOL.JOB_SCHEDULE, { expectedRevision: before.revision, idempotencyKey, jobId, taskId, itemId, workerId: assignedWorker, attempt, leadEpoch, ownerToken: owner(), baseCommit, branch, ownedPaths, agent });
      return normalizeJob(value.fleet.jobs[jobId]);
    },
    claimJob: async ({ workerId: claimingWorker, leaseMs, idempotencyKey }) => {
      if (workerId && workerId !== claimingWorker) throw new Error("Worker identity does not match configured credential");
      const before = await fleet();
      const ready = Object.values(before.fleet.jobs).find((job) => job.workerId === claimingWorker && job.state === JOB_STATUS.READY);
      if (!ready) return null;
      const value = await call(MCP_TOOL.JOB_CLAIM, { expectedRevision: before.revision, idempotencyKey, jobId: ready.id, leaseMs });
      return normalizeJob(value.fleet.jobs[ready.id]);
    },
    renewJob: async ({ assignmentId, epoch, leaseMs }) => mutation(MCP_TOOL.JOB_HEARTBEAT, { jobId: assignmentId, epoch, leaseMs }, undefined, true),
    checkpointJob: async ({ assignmentId, epoch, sessionId, checkpoint }) => mutation(MCP_TOOL.JOB_CHECKPOINT, { jobId: assignmentId, epoch, sessionId, checkpoint: JSON.stringify(checkpoint) }, undefined, true),
    reportJob: async ({ assignmentId, epoch, report, idempotencyKey }) => report.status === JOB_STATUS.REPORTED
      ? mutation(MCP_TOOL.JOB_REPORT, { jobId: assignmentId, epoch, commitSha: report.commitSha, changedPaths: report.changedPaths, summary: report.summary ?? "" }, idempotencyKey)
      : mutation(MCP_TOOL.JOB_ABANDON, { jobId: assignmentId, epoch, reason: String(report.reason ?? report.status).slice(0, ABANDON_REASON_MAX_LENGTH) }, idempotencyKey),
    reconcileJob: async ({ assignmentId, leadEpoch, decision, idempotencyKey }) => mutation(MCP_TOOL.JOB_RECONCILE, { jobId: assignmentId, leadEpoch, ownerToken: owner(), state: decision }, idempotencyKey),
    recoverJob: async ({ assignmentId, leadEpoch, commitSha, changedPaths, idempotencyKey }) => mutation(MCP_TOOL.JOB_RECOVER, { jobId: assignmentId, leadEpoch, ownerToken: owner(), commitSha, changedPaths }, idempotencyKey),
    saveGateSnapshot: async ({ taskId, leadEpoch, expectedRevision, gate, gateView, integrationCommit, idempotencyKey }) => {
      const value = await call(MCP_TOOL.GATE_SNAPSHOT_PUT, { taskId, leadEpoch, leadOwnerToken: owner(), checkpoint: true, expectedRevision, gate, reviewText: gateView, ...(integrationCommit ? { integrationCommit } : {}), idempotencyKey });
      return { snapshotId: value.id };
    },
    completeItem: async ({ taskId, itemId, job, integrated, snapshot, leadEpoch }) => {
      const task = structuredClone(snapshot.task);
      const item = task.tasks?.find((entry) => entry.id === itemId);
      if (!item) throw new Error(`Unknown canonical item ${itemId}`);
      if (item.status === ITEM_STATUS.DONE) return { alreadyDone: true };
      if (!integrated?.integrationCommit || !integrated?.commitSha) throw new Error("Missing verified integration commit");
      item.status = ITEM_STATUS.DONE;
      task.evidence.push({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source: `Git integration ${integrated.integrationCommit} for ${job.assignmentId}; worker commit ${integrated.commitSha}`, recordedAt: new Date().toISOString() });
      task.updatedAt = new Date().toISOString();
      return call(MCP_TOOL.STATE_APPLY, { expectedRevision: snapshot.revision, idempotencyKey: `item-${job.assignmentId}`, clientProjectRoot: root, leadEpoch, leadOwnerToken: owner(), command: { type: STATE_COMMAND.UPSERT_TASK, taskId, task } });
    }
  };
}
