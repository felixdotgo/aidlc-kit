/**
 * Fleet coordination: job reconciliation, coordinator loop, and worker loop
 * for multi-host AI-DLC execution.
 */
import { randomUUID } from "node:crypto";
import { assignWorkers, effectiveWorkers, formatGateView, invalidWorkerTags, noEligibleWorkerError, pathsOverlap, readyTaskItems } from "./store.mjs";
import { digestJson, sleep } from "./util.mjs";
import { assertLimitSet, boundedInteger, runWithHeartbeat, workerInstructionFooter } from "./loop-shared.mjs";
import { isLoopProvider, LOOP_PROVIDER_LIST } from "./loop-drivers.mjs";
import { explainFleetConflict, LEASES_COMMAND } from "./loop-holder.mjs";
import { waitForChangeOrSleep } from "./loop-fleet-remote.mjs";
import { FLEET_LIMIT_BOUNDS, FLEET_LIMIT_DEFAULTS, GATE, ID_PATTERN, ITEM_STATUS, JOB_STATUS, LOOP_EVENT, LOOP_LIMIT_BOUNDS, LOOP_LIMIT_DEFAULTS, LOOP_POLL_MS, LOOP_RESULT_STATUS, LOOP_RUN_STATE, NEXT_ACTION, OUTPUT_FORMAT, PHASE, WAIT_SCOPE } from "./constants/index.mjs";

/** Extra milliseconds a stale worker turn gets to quiesce beyond its turn timeout and heartbeat. */
const QUIESCE_MARGIN_MS = 1000;
/** Instruction footer appended to every fleet worker prompt (the packet itself carries no commit instruction). */
const WORKER_FOOTER = workerInstructionFooter({
  scope: "Worker scope: modify only assigned paths.",
  lifecycle: "Do not mutate AI-DLC lifecycle state or approve any gate.",
  commitLeadIn: "When the scoped implementation is ready for commit, end the final answer with",
});
/** Job states that still occupy a worker slot or owned paths. */
const ACTIVE_JOB_STATES = Object.freeze([JOB_STATUS.READY, JOB_STATUS.LEASED, JOB_STATUS.REPORTED, JOB_STATUS.UNCERTAIN]);

export const FLEET_LIMITS = Object.freeze({ ...LOOP_LIMIT_DEFAULTS, ...FLEET_LIMIT_DEFAULTS });
const integer = boundedInteger;
const required = (object, method) => { if (typeof object?.[method] !== "function") throw new Error(`Fleet adapter requires ${method}()`); return object[method].bind(object); };
const assertId = (value, label) => { if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new Error(`Invalid ${label}`); return value; };
const actionKind = (action) => { if (![NEXT_ACTION.RUN_PHASE, NEXT_ACTION.AWAIT_USER, NEXT_ACTION.BLOCKED, NEXT_ACTION.TERMINAL, NEXT_ACTION.COMPLETE].includes(action?.classification)) throw new Error(`Invalid canonical nextAction: ${action?.classification}`); return action.classification; };

export function validateFleetLimits(input = {}) {
  const value = { ...FLEET_LIMITS, ...input };
  assertLimitSet(value, LOOP_LIMIT_DEFAULTS, LOOP_LIMIT_BOUNDS);
  assertLimitSet(value, FLEET_LIMIT_DEFAULTS, FLEET_LIMIT_BOUNDS);
  if (value.heartbeatMs * 2 >= value.leaseMs) throw new Error("heartbeatMs must be less than half the leaseMs");
  return value;
}

function validateSnapshot(snapshot, taskId) {
  if (!snapshot || snapshot.task?.id !== taskId || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) throw new Error(`Invalid remote task snapshot for ${taskId}`);
  actionKind(snapshot.nextAction);
  return snapshot;
}

function readyItems(task) {
  const items = Array.isArray(task.tasks) ? task.tasks : [];
  const ready = new Set(readyTaskItems(task).ready);
  return items.filter((item) => item.status === ITEM_STATUS.TODO && ready.has(item.id));
}
const anySignal = (...signals) => { const live = signals.filter(Boolean); return live.length === 1 ? live[0] : AbortSignal.any(live); };

function key(...parts) { return digestJson(parts); }

export async function reconcileFleetJobs({ repository, taskId, leadEpoch, snapshot, handoff, now = Date.now(), allowCodeOnlyRetry = false, quiesceMs = 0 }) {
  const jobs = await required(repository, "listJobs")({ taskId });
  if (!Array.isArray(jobs)) throw new Error("Invalid job list");
  const pending = [];
  for (const job of jobs) {
    if (job.taskId !== taskId || !job.assignmentId || !job.itemId) throw new Error("Invalid assignment in job list");
    const item = snapshot.task.tasks?.find((candidate) => candidate.id === job.itemId);
    if (item?.status === ITEM_STATUS.DONE) {
      if ([JOB_STATUS.REPORTED, JOB_STATUS.UNCERTAIN].includes(job.state)) {
        const result = job.state === JOB_STATUS.REPORTED ? await required(handoff, "verify")({ job, snapshot }) : await required(handoff, "recover")({ job, snapshot });
        if (!result?.valid || !result.alreadyIntegrated) pending.push({ assignmentId: job.assignmentId, itemId: job.itemId, reason: result?.reason ?? "Canonical item done but reported commit is not integrated" });
        else {
          if (job.state === JOB_STATUS.UNCERTAIN) await required(repository, "recoverJob")({ assignmentId: job.assignmentId, leadEpoch, commitSha: result.report.commitSha, changedPaths: result.report.changedPaths, idempotencyKey: key("recover", job.assignmentId, leadEpoch, result.commitSha) });
          await required(repository, "reconcileJob")({ assignmentId: job.assignmentId, leadEpoch, decision: JOB_STATUS.INTEGRATED, idempotencyKey: key("integrated", job.assignmentId, leadEpoch, result.commitSha) });
        }
      }
      continue;
    }
    if (job.state === JOB_STATUS.LEASED && Date.parse(job.expiresAt) <= now) {
      const reconcileJob = required(repository, "reconcileJob");
      const updated = await reconcileJob({ assignmentId: job.assignmentId, leadEpoch, decision: JOB_STATUS.UNCERTAIN, reason: "worker lease expired", idempotencyKey: key("expire", job.assignmentId, leadEpoch, job.attempt, job.epoch) });
      job.state = JOB_STATUS.UNCERTAIN;
      job.uncertainAt = updated?.fleet?.jobs?.[job.assignmentId]?.uncertainAt ?? new Date(now).toISOString();
    }
    if (job.state === JOB_STATUS.UNCERTAIN) {
      if (typeof handoff?.recover === "function") {
        const recovered = await handoff.recover({ job, snapshot });
        if (recovered?.recovered) {
          await required(repository, "recoverJob")({ assignmentId: job.assignmentId, leadEpoch, commitSha: recovered.report.commitSha, changedPaths: recovered.report.changedPaths, idempotencyKey: key("recover", job.assignmentId, leadEpoch, recovered.report.commitSha) });
          job.report = recovered.report;
          job.state = JOB_STATUS.REPORTED;
          pending.push({ assignmentId: job.assignmentId, itemId: job.itemId, reason: "recovered pushed branch after lost report", artifact: { valid: true, ...recovered } });
        } else if (allowCodeOnlyRetry && recovered?.retryable === true && Number.isFinite(Date.parse(job.uncertainAt))) {
          const waitUntil = Date.parse(job.uncertainAt) + quiesceMs;
          if (now < waitUntil) pending.push({ assignmentId: job.assignmentId, itemId: job.itemId, reason: "waiting for stale worker turn to quiesce", waitUntil });
          else {
            await required(repository, "reconcileJob")({ assignmentId: job.assignmentId, leadEpoch, decision: JOB_STATUS.READY, idempotencyKey: randomUUID() });
            job.state = JOB_STATUS.READY;
          }
        } else pending.push({ assignmentId: job.assignmentId, itemId: job.itemId, reason: recovered?.reason ?? "uncertain assignment; inspect Git branch before retry" });
      } else pending.push({ assignmentId: job.assignmentId, itemId: job.itemId, reason: "uncertain assignment; inspect Git branch before retry" });
    } else if (job.state === JOB_STATUS.REPORTED) {
      if (typeof handoff?.verify !== "function") throw new Error("Reported job requires Git handoff verify adapter");
      const result = await handoff.verify({ job, snapshot });
      if (!result?.valid) pending.push({ assignmentId: job.assignmentId, itemId: job.itemId, reason: result?.reason ?? "Git artifact verification failed" });
      else pending.push({ assignmentId: job.assignmentId, itemId: job.itemId, reason: "verified report awaits lead integration", artifact: result });
    }
  }
  return { jobs, pending };
}

/** Run `work(signal)` while renewing a fleet lease every `limits.heartbeatMs`; an authoritative or repeated renewal failure fails the run. */
function withHeartbeat(renew, limits, work) {
  return runWithHeartbeat(renew, limits.heartbeatMs, work, (failure) => new Error(`Fleet lease renewal failed: ${explainFleetConflict(failure.message)}`), { leaseMs: limits.leaseMs });
}

/** Validate the configured worker tag map (`{ workerId: tags }`) against the worker IDs. */
const assertWorkerTags = (workerTags, workerIds) => {
  const valid = workerTags && typeof workerTags === "object" && !Array.isArray(workerTags)
    && Object.entries(workerTags).every(([workerId, tags]) => workerIds.includes(workerId) && !invalidWorkerTags(tags));
  if (!valid) throw new Error("workerTags must map configured worker IDs to lists of distinct worker tags");
};

/** Effective worker tags in `workerIds` order; the provider tag is known only when `workerProviders` is given. */
const fleetRoster = (workerIds, workerProviders, workerTags) => {
  return effectiveWorkers(Object.fromEntries(workerIds.map((workerId) => [workerId, workerProviders?.[workerId]])), workerTags);
};

/** How a coordinator stage ends: leave the run with `result`, go round the loop again, or carry on to the next stage. */
const STEP = Object.freeze({ RETURN: "return", RETRY: "retry", PROCEED: "proceed" });
const leave = (result) => ({ step: STEP.RETURN, result });
const retry = () => ({ step: STEP.RETRY });
const proceed = (value) => ({ step: STEP.PROCEED, value });

/** Milliseconds a worker turn that stopped renewing gets before its job counts as quiesced. */
const quiesceWindowMs = (limits) => limits.turnTimeoutMs + limits.heartbeatMs + QUIESCE_MARGIN_MS;

const reconcileRunJobs = (run) => reconcileFleetJobs({
  repository: run.repository, taskId: run.taskId, leadEpoch: run.epoch, snapshot: run.snapshot, handoff: run.handoff,
  allowCodeOnlyRetry: run.allowCodeOnlyRetry, quiesceMs: quiesceWindowMs(run.limits),
});

/** The run is stopped without changing canonical task state. */
const stoppedResult = (run, reason) => ({ status: LOOP_RUN_STATE.STOPPED, taskId: run.taskId, reason, revision: run.snapshot.revision });

/** Reconciliation left jobs pending: wait for the ones that are only quiescing, otherwise report them. `undefined` when none are pending. */
async function waitOrReportPending(run, reconciled) {
  if (!reconciled.pending.length) return undefined;
  if (reconciled.pending.every((entry) => entry.waitUntil)) { await sleep(run.pollMs, run.signal, run.stopSignal); return retry(); }
  return leave({ status: LOOP_RESULT_STATUS.RECONCILE, taskId: run.taskId, revision: run.snapshot.revision, pending: reconciled.pending });
}

/** The task awaits a human: reconcile jobs, then save the review snapshot and report the gate. */
async function handleGate(run) {
  const { taskId, epoch, snapshot, gateView, handoff, onEvent, saveGateSnapshot } = run;
  const pending = await waitOrReportPending(run, await reconcileRunJobs(run));
  if (pending) return pending;
  const gate = snapshot.nextAction.gate;
  const baseReview = await (gateView ?? ((value) => formatGateView(value.task, [], OUTPUT_FORMAT.MARKDOWN)))(snapshot);
  if (typeof baseReview !== "string" || !baseReview.trim()) throw new Error("Empty gate review snapshot");
  const integrationCommit = gate === GATE.G2_CODEREVIEW ? await required(handoff, "currentCommit")() : undefined;
  const review = integrationCommit ? `${baseReview.trimEnd()}\n\nIntegration commit: ${integrationCommit}\n` : baseReview;
  const idempotencyKey = key("gate", taskId, snapshot.revision, gate, integrationCommit ?? "");
  const saved = await saveGateSnapshot({ taskId, leadEpoch: epoch, expectedRevision: snapshot.revision, gate, gateView: review, integrationCommit, idempotencyKey });
  onEvent({ type: LOOP_EVENT.GATE, taskId, gate, snapshotId: saved.snapshotId });
  return leave({ status: LOOP_RUN_STATE.GATE, taskId, gate, snapshotId: saved.snapshotId, revision: snapshot.revision, gateView: review });
}

/** Integrate every verified worker result, recording each item done and its job integrated. */
async function integrateVerified(run, reconciled, verified) {
  const { repository, taskId, epoch, handoff, completeItem, readTask, onEvent } = run;
  for (const entry of verified) {
    const job = reconciled.jobs.find((candidate) => candidate.assignmentId === entry.assignmentId);
    const integrated = await handoff.integrate({ job, artifact: entry.artifact });
    const fresh = validateSnapshot(await readTask({ taskId }), taskId);
    await completeItem({ taskId, itemId: job.itemId, job, integrated, snapshot: fresh, leadEpoch: epoch });
    const committed = validateSnapshot(await readTask({ taskId }), taskId);
    if (committed.task.tasks?.find((item) => item.id === job.itemId)?.status !== ITEM_STATUS.DONE) throw new Error(`Canonical item ${job.itemId} was not completed after integration`);
    const idempotencyKey = key("integrated", job.assignmentId, epoch, integrated.integrationCommit);
    await required(repository, "reconcileJob")({ assignmentId: job.assignmentId, leadEpoch: epoch, decision: JOB_STATUS.INTEGRATED, idempotencyKey });
    onEvent({ type: LOOP_EVENT.JOB_INTEGRATED, taskId, itemId: job.itemId, assignmentId: job.assignmentId, commitSha: integrated.integrationCommit });
  }
}

/** Build phase: reconcile jobs and integrate verified results. Proceeds with the reconciliation once no job is pending. */
async function reconcileAndIntegrate(run) {
  const { taskId, handoff, completeItem } = run;
  const reconciled = await reconcileRunJobs(run);
  const pending = await waitOrReportPending(run, reconciled);
  if (!pending) return proceed(reconciled);
  if (pending.step === STEP.RETRY) return pending;
  const verified = reconciled.pending.filter((entry) => entry.artifact?.valid);
  if (verified.length && typeof handoff?.integrate === "function" && typeof completeItem === "function") {
    await integrateVerified(run, reconciled, verified);
    return retry();
  }
  return leave({ status: LOOP_RESULT_STATUS.RECONCILE, taskId, revision: run.snapshot.revision, pending: reconciled.pending });
}

/** Schedule the ready items on the least-loaded eligible workers, then wait while jobs are active. Proceeds to a lead turn when nothing is active. */
async function scheduleReady(run, reconciled) {
  const { repository, taskId, epoch, snapshot, limits, workerIds, workerProviders, roster, reservedJobs, handoff, scheduleJob, pickupTimeoutMs, pollMs, onEvent, readySeen } = run;
  const active = reconciled.jobs.filter((job) => ACTIVE_JOB_STATES.includes(job.state));
  const pathClaims = [...active, ...reservedJobs].filter((job) => ACTIVE_JOB_STATES.includes(job.state));
  const reserved = new Set(active.map((job) => job.itemId));
  const load = new Map(workerIds.map((id) => [id, active.filter((job) => job.workerId === id).length]));
  const unsatisfiable = [];
  for (const item of readyItems(snapshot.task)) {
    if (active.length >= limits.maxWorkers) break;
    if (reserved.has(item.id)) continue;
    if (!workerIds.length) throw new Error("Fleet dispatch requires at least one configured worker ID");
    // Least-loaded worker carrying every required tag; an item no worker can take is skipped this pass.
    const [choice] = assignWorkers([item], roster, Object.fromEntries(load)).assigned;
    if (!choice) { unsatisfiable.push(item); continue; }
    if (typeof handoff?.prepare !== "function") throw new Error("Fleet dispatch requires Git handoff prepare adapter");
    const artifact = await handoff.prepare({ taskId, item, snapshot });
    if (pathClaims.some((job) => pathsOverlap(artifact.ownedPaths, job.ownedPaths))) continue;
    const { workerId } = choice;
    const agent = workerProviders ? workerProviders[workerId] : artifact.agent;
    if (!isLoopProvider(agent)) throw new Error(`Invalid provider for worker ${workerId}`);
    const { baseCommit, branch, ownedPaths } = artifact;
    const job = await scheduleJob({ taskId, itemId: item.id, workerId, leadEpoch: epoch, expectedRevision: snapshot.revision, baseCommit, branch, ownedPaths, agent, idempotencyKey: randomUUID() });
    active.push(job); reserved.add(item.id);
    pathClaims.push({ ...job, ownedPaths: artifact.ownedPaths, state: JOB_STATUS.READY });
    load.set(workerId, load.get(workerId) + 1);
    onEvent({ type: LOOP_EVENT.JOB_SCHEDULED, taskId, itemId: item.id, assignmentId: job.assignmentId });
  }
  // The roster never changes during a run: with nothing in flight, an untakeable item stops the coordinator.
  if (!active.length && unsatisfiable.length) throw noEligibleWorkerError(taskId, unsatisfiable);
  if (!active.length) return proceed();
  for (const job of active) {
    if (job.state !== JOB_STATUS.READY) { readySeen.delete(job.assignmentId); continue; }
    if (!readySeen.has(job.assignmentId)) readySeen.set(job.assignmentId, Date.now());
    if (Date.now() - readySeen.get(job.assignmentId) >= pickupTimeoutMs) {
      await required(repository, "reconcileJob")({ assignmentId: job.assignmentId, leadEpoch: epoch, decision: JOB_STATUS.UNCERTAIN, idempotencyKey: randomUUID() });
      return leave({ status: LOOP_RUN_STATE.BLOCKED, taskId, reason: `Worker did not claim assignment ${job.assignmentId} within ${pickupTimeoutMs} ms` });
    }
  }
  onEvent({ type: LOOP_EVENT.JOBS_ACTIVE, taskId, assignments: active.map((job) => job.assignmentId) });
  await waitForChangeOrSleep(repository, { scope: WAIT_SCOPE.FLEET, timeoutMs: pollMs, signals: [run.signal, run.stopSignal] });
  return retry();
}

/** One lead turn: build its packet, run the driver, and pause the run after too many turns without canonical progress. */
async function leadTurn(run, before) {
  const { taskId, epoch, snapshot, limits, packet, driver, readTask, cancelSignal, leaseLost } = run;
  if (typeof packet !== "function" || typeof driver !== "function") throw new Error("Fleet lead requires packet and driver adapters");
  const prompt = await packet(snapshot, epoch);
  if (typeof prompt !== "string" || !prompt) throw new Error("Empty fleet lead packet");
  try { await driver({ taskId, snapshot, leadEpoch: epoch, prompt, timeoutMs: limits.turnTimeoutMs, signal: run.signal }); }
  catch (error) {
    if (!leaseLost.aborted && cancelSignal?.aborted) return leave(stoppedResult(run, "cancelled the in-flight lead turn"));
    throw error;
  }
  run.turns++;
  const after = validateSnapshot(await readTask({ taskId }), taskId);
  const nextSignal = digestJson({ revision: after.revision, action: after.nextAction });
  run.stalls = nextSignal === before || nextSignal === run.lastSignal ? run.stalls + 1 : 0;
  run.lastSignal = nextSignal;
  if (run.stalls >= limits.maxStallTurns) {
    return leave({ status: LOOP_RUN_STATE.PAUSED, taskId, reason: `${run.stalls} lead turns without canonical progress`, revision: after.revision });
  }
  return retry();
}

/**
 * One fenced coordinator invocation. The repository is the remote authority;
 * no local lifecycle file or PID lease is consulted in fleet mode.
 *
 * `supervisorSignal` reports a lost supervisor lease (aborts the turn and
 * fails). `stopSignal` requests a graceful stop at the next turn boundary;
 * `cancelSignal` additionally aborts the in-flight lead turn. Both end as
 * `{ status: "stopped" }` without changing canonical task state.
 * Each ready item goes to the least-loaded worker carrying every tag in its `requires` (`workerTags` holds the
 * configured tags; the worker ID and provider are implicit); an item no worker can take fails the run once
 * nothing else is in flight.
 */
export async function runFleetCoordinator({ repository, taskId, ownerId = randomUUID(), workerIds = [], workerProviders, workerTags = {}, reservedJobs = [], allowCodeOnlyRetry = false, limits: inputLimits, pollMs = LOOP_POLL_MS.DEFAULT, pickupTimeoutMs: inputPickupTimeout, packet, driver, gateView, handoff, completeItem, claimedLead, supervisorSignal, stopSignal, cancelSignal, onEvent = () => {} }) {
  assertId(taskId, "task ID"); assertId(ownerId, "owner ID");
  if (!Array.isArray(workerIds) || new Set(workerIds).size !== workerIds.length) throw new Error("workerIds must be distinct IDs");
  for (const workerId of workerIds) assertId(workerId, "worker ID");
  if (workerProviders !== undefined && (!workerProviders || typeof workerProviders !== "object" || Array.isArray(workerProviders) || Object.keys(workerProviders).length !== workerIds.length || workerIds.some((workerId) => !isLoopProvider(workerProviders[workerId])) || Object.keys(workerProviders).some((workerId) => !workerIds.includes(workerId)))) throw new Error(`workerProviders must map each configured worker ID to ${LOOP_PROVIDER_LIST}`);
  assertWorkerTags(workerTags, workerIds);
  const roster = fleetRoster(workerIds, workerProviders, workerTags);
  const limits = validateFleetLimits(inputLimits);
  // --- Validate limits and normalize inputs ---------------------------------
  integer(pollMs, "pollMs", LOOP_POLL_MS.MAX);
  const pickupTimeoutMs = integer(inputPickupTimeout ?? limits.leaseMs, "pickupTimeoutMs", FLEET_LIMIT_BOUNDS.pickupTimeoutMs);
  const readTask = required(repository, "readTask");
  const claimLead = required(repository, "claimLead");
  const renewLead = required(repository, "renewLead");
  const releaseLead = required(repository, "releaseLead");
  const listJobs = required(repository, "listJobs");
  const scheduleJob = required(repository, "scheduleJob");
  const saveGateSnapshot = required(repository, "saveGateSnapshot");
  const snapshot = validateSnapshot(await readTask({ taskId }), taskId);
  const claim = claimedLead ?? await claimLead({ taskId, ownerId, leaseMs: limits.leaseMs, expectedRevision: snapshot.revision, idempotencyKey: randomUUID() });
  if (!Number.isSafeInteger(claim?.epoch) || claim.epoch < 1) throw new Error("Lead claim lacks a fencing epoch");
  const epoch = claim.epoch;
  const startedAt = Date.now();
  const run = {
    repository, taskId, epoch, limits, pollMs, pickupTimeoutMs, workerIds, workerProviders, roster, reservedJobs, allowCodeOnlyRetry, handoff, packet, driver, gateView,
    completeItem, cancelSignal, stopSignal, onEvent, readTask, saveGateSnapshot, scheduleJob, snapshot, turns: 0, stalls: 0, lastSignal: null, readySeen: new Map(),
  };
  try {
    return await withHeartbeat(() => renewLead({ taskId, ownerId, epoch, leaseMs: limits.leaseMs }), limits, async (leaseSignal) => {
      run.leaseLost = anySignal(leaseSignal, supervisorSignal);
      run.signal = anySignal(run.leaseLost, cancelSignal);
      const stopping = () => Boolean(stopSignal?.aborted || cancelSignal?.aborted);
      for (;;) {
        if (run.leaseLost.aborted) throw new Error(`Lead lease renewal failed: the lead lease (run_claim, lead epoch ${epoch}) for ${taskId} could not be renewed or the supervisor lease was lost; another lead may have taken over or the coordination service is unreachable. Inspect: ${LEASES_COMMAND} ${taskId}`);
        if (stopping()) return stoppedResult(run, cancelSignal?.aborted ? "cancel requested" : "stop requested");
        if (Date.now() - startedAt >= limits.maxTurns * limits.turnTimeoutMs) return { status: LOOP_RUN_STATE.PAUSED, taskId, reason: "coordinator wall-time limit reached" };
        run.snapshot = validateSnapshot(await readTask({ taskId }), taskId);
        const kind = actionKind(run.snapshot.nextAction);
        if (kind === NEXT_ACTION.AWAIT_USER) {
          const gate = await handleGate(run);
          if (gate.step === STEP.RETRY) continue;
          return gate.result;
        }
        if ([NEXT_ACTION.BLOCKED, NEXT_ACTION.TERMINAL, NEXT_ACTION.COMPLETE].includes(kind)) return { status: kind, taskId, revision: run.snapshot.revision, nextAction: run.snapshot.nextAction };
        if (run.turns >= limits.maxTurns) return { status: LOOP_RUN_STATE.PAUSED, taskId, reason: "turn limit reached", revision: run.snapshot.revision };
        const before = digestJson({ revision: run.snapshot.revision, action: run.snapshot.nextAction });
        if (kind === NEXT_ACTION.RUN_PHASE && run.snapshot.task.phase === PHASE.BUILD) {
          const integrated = await reconcileAndIntegrate(run);
          if (integrated.step === STEP.RETRY) continue;
          if (integrated.step === STEP.RETURN) return integrated.result;
          const scheduled = await scheduleReady(run, integrated.value);
          if (scheduled.step === STEP.RETRY) continue;
          if (scheduled.step === STEP.RETURN) return scheduled.result;
        }
        const turn = await leadTurn(run, before);
        if (turn.step === STEP.RETURN) return turn.result;
      }
    });
  } finally {
    await releaseLead({ taskId, ownerId, epoch }).catch((error) => onEvent({ type: LOOP_EVENT.RELEASE_FAILED, taskId, message: error.message }));
  }
}

/** A worker claims one attempt, persists its exact CLI session, and reports a Git artifact.
 * `cancelSignal` aborts the in-flight worker turn; the attempt is then abandoned
 * (service state `uncertain`, recoverable by the lead) and the result is `stopped`. */
export async function runFleetWorker({ repository, workerId = randomUUID(), workerAgent, preflight, limits: inputLimits, driver, packet, handoff, cancelSignal, onEvent = () => {} }) {
  assertId(workerId, "worker ID");
  if (workerAgent !== undefined && !isLoopProvider(workerAgent)) throw new Error(`workerAgent must be ${LOOP_PROVIDER_LIST}`);
  const limits = validateFleetLimits(inputLimits);
  // --- Validate limits and bind adapter methods ------------------------------
  const claimJob = required(repository, "claimJob");
  const renewJob = required(repository, "renewJob");
  const checkpointJob = required(repository, "checkpointJob");
  const reportJob = required(repository, "reportJob");
  const readTask = required(repository, "readTask");
  const job = await claimJob({ workerId, leaseMs: limits.leaseMs, idempotencyKey: key("worker-claim", workerId, randomUUID()) });
  if (!job) return { status: LOOP_RESULT_STATUS.IDLE };
  if (!isLoopProvider(job.agent) || (workerAgent !== undefined && job.agent !== workerAgent)) throw new Error(`Assigned provider does not match worker ${workerId} capability`);
  if (preflight !== undefined) {
    if (typeof preflight !== "function") throw new Error("Worker preflight must be a function");
    await preflight(job.agent);
  }
  assertId(job.taskId, "job task ID"); assertId(job.itemId, "job item ID");
  if (!Number.isSafeInteger(job.epoch) || job.epoch < 1 || !Number.isSafeInteger(job.attempt) || job.attempt < 1 || !job.assignmentId) throw new Error("Job claim lacks a fenced attempt");
  const identity = { assignmentId: job.assignmentId, attempt: job.attempt, epoch: job.epoch, workerId };
  let sessionId = job.sessionId ?? null;
  let turns = 0, stalls = 0;
  const report = async (outcome) => reportJob({ ...identity, report: outcome, idempotencyKey: key("job-report", job.assignmentId, job.attempt, job.epoch, outcome.status, outcome.commitSha ?? "") });
  return withHeartbeat(() => renewJob({ ...identity, leaseMs: limits.leaseMs }), limits, async (signal) => {
    const cancelled = async () => { await report({ status: JOB_STATUS.UNCERTAIN, reason: "worker turn cancelled", sessionId }); return { status: LOOP_RUN_STATE.STOPPED, assignmentId: job.assignmentId }; };
    if (typeof driver !== "function" || typeof packet !== "function" || typeof handoff?.prepare !== "function" || typeof handoff?.observe !== "function" || typeof handoff?.finish !== "function") throw new Error("Worker requires driver, packet, and Git handoff adapters");
    const workspace = await handoff.prepare(job);
    if (!workspace?.root) throw new Error("Git handoff did not supply a worker root");
    let lastObservation = null;
    for (;;) {
      if (signal.aborted) throw new Error("Job lease renewal failed");
      if (cancelSignal?.aborted) return cancelled();
      const snapshot = validateSnapshot(await readTask({ taskId: job.taskId }), job.taskId);
      const item = snapshot.task.tasks?.find((candidate) => candidate.id === job.itemId);
      if (!item || item.status === ITEM_STATUS.DONE) {
        await report({ status: LOOP_RESULT_STATUS.SUPERSEDED, reason: "Item absent or canonically done" });
        return { status: LOOP_RESULT_STATUS.SUPERSEDED, assignmentId: job.assignmentId };
      }
      const kind = actionKind(snapshot.nextAction);
      if (kind === NEXT_ACTION.AWAIT_USER || kind === NEXT_ACTION.BLOCKED || kind === NEXT_ACTION.TERMINAL) {
        await report({ status: LOOP_RUN_STATE.PAUSED, reason: `Canonical action: ${kind}` });
        return { status: LOOP_RUN_STATE.PAUSED, assignmentId: job.assignmentId };
      }
      if (turns >= limits.maxTurns) {
        await report({ status: JOB_STATUS.UNCERTAIN, reason: "turn limit reached", sessionId });
        return { status: JOB_STATUS.UNCERTAIN, assignmentId: job.assignmentId };
      }
      const prompt = await packet({ job, snapshot, workspace, turns });
      if (typeof prompt !== "string" || !prompt) throw new Error("Empty worker packet");
      let result;
      try { result = await driver({ agent: job.agent, root: workspace.root, sessionId: sessionId ?? undefined, prompt: `${prompt}\n\n${WORKER_FOOTER}`, timeoutMs: limits.turnTimeoutMs, signal: anySignal(signal, cancelSignal), onSessionId: async (id) => {
        if (typeof id !== "string" || !id) throw new Error("Invalid worker session ID");
        if (sessionId && sessionId !== id) throw new Error("Worker session changed during the same assignment");
        sessionId = id;
      }, onEvent }); }
      catch (error) { if (!signal.aborted && cancelSignal?.aborted) return cancelled(); throw error; }
      if (result?.sessionId && sessionId && result.sessionId !== sessionId) throw new Error("Worker session changed during the same assignment");
      if (result?.sessionId && !sessionId) {
        sessionId = result.sessionId;
      }
      if (signal.aborted) throw new Error("Job lease renewal failed after worker turn");
      await renewJob({ ...identity, leaseMs: limits.leaseMs });
      if (signal.aborted) throw new Error("Job lease renewal failed after worker turn");
      turns++;
      if (sessionId) await checkpointJob({ ...identity, sessionId, checkpoint: { agent: job.agent, turns, completedAt: new Date().toISOString() } });
      const observed = await handoff.observe({ job, workspace, result, turns });
      if (observed?.done) {
        await renewJob({ ...identity, leaseMs: limits.leaseMs });
        if (signal.aborted) throw new Error("Job lease renewal failed before Git handoff");
        const artifact = await handoff.finish({ job, workspace, result });
        if (signal.aborted) throw new Error("Job lease renewal failed during Git handoff; reconcile remote state");
        await renewJob({ ...identity, leaseMs: limits.leaseMs });
        if (signal.aborted) throw new Error("Job lease renewal failed after Git handoff; reconcile remote state");
        if (!artifact?.commitSha || !Array.isArray(artifact.changedPaths)) throw new Error("Invalid Git handoff artifact");
        await report({ status: JOB_STATUS.REPORTED, commitSha: artifact.commitSha, changedPaths: artifact.changedPaths, sessionId });
        return { status: JOB_STATUS.REPORTED, assignmentId: job.assignmentId, commitSha: artifact.commitSha };
      }
      const currentObservation = digestJson({ revision: snapshot.revision, artifact: observed?.fingerprint ?? null });
      stalls = currentObservation === lastObservation ? stalls + 1 : 0;
      lastObservation = currentObservation;
      if (stalls >= limits.maxStallTurns) {
        await report({ status: JOB_STATUS.UNCERTAIN, reason: `${stalls} worker turns without observable progress`, sessionId });
        return { status: JOB_STATUS.UNCERTAIN, assignmentId: job.assignmentId };
      }
    }
  });
}
