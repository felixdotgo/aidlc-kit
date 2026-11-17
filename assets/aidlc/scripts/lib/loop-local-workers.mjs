/**
 * Run a batch of independent local worker jobs in isolated Docker worktrees and integrate their verified commits.
 * Three stages pass explicit data: prepareBatch (validate, claim, worktrees), executeJobs (container turns, verify,
 * commit, report), integrateResults (cherry-pick, held/blocked classification).
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { createWorkerSnapshot, inspectWorkerSnapshot } from "./loop-worker-snapshot.mjs";
import { workerDockerInvocation } from "./loop-worker-docker.mjs";
import { addUsage, emptyTurnsUsage, runAgentTurn, summarize } from "./loop-drivers.mjs";
import { extractCommitMessage } from "./loop-commit-message.mjs";
import { applySnapshotChanges, commitWorkerPaths, hasCompletionMarker, snapshotFingerprint, startHeartbeat, workerInstructionFooter } from "./loop-shared.mjs";
import { claimLocalAssignment, heartbeatLocalAssignment, recordLocalIntegration, reportLocalAssignment, releaseLocalAssignment } from "./assignment-store.mjs";
import { openWorkerLog } from "./loop-worker-log.mjs";
import { providerOf } from "./loop-providers.mjs";
import { secretValues } from "./loop-redact.mjs";
import { assertCleanCheckout, commitPaths, git, nulSeparated, statusPaths } from "./loop-local-git.mjs";
import { jobModelEnv, scoped, validateBatchParameters, validateJobs, resolveWorkerDocker, worktreesInsideCheckout } from "./loop-local-batch.mjs";
import { CONTAINER_PREFIX, createDockerCli, preflightDocker, PROJECT_LABEL_KEY, projectLabelValue, removeWorkerContainer } from "./loop-local-docker.mjs";
import { BRANCH_PREFIX, createWorkerBranchSuffix, jobDisposition, removeJobArtifacts, SNAPSHOT_SUFFIX } from "./loop-local-disposal.mjs";
import {
  batchCauses,
  batchFailureMessage,
  holdReason,
  nextStallCount,
  partialSummaryMessage,
  reasonOf,
  releaseFailureHold,
  turnLimitFailure,
} from "./loop-local-outcome.mjs";
import { CLAIM_LEASE_MS, LOOP_EVENT, LOOP_LIMIT_DEFAULTS, LOOP_MODE, PHASE } from "./constants/index.mjs";

const HEARTBEAT_MIN_INTERVAL_MS = 500;
const HEARTBEAT_LEASE_DIVISOR = 3;
const SESSION_HOME_MODE = 0o700;
const SESSION_HOME_PREFIX = "aidlc-local-home-";
const CONTAINER_WORKSPACE = "/workspace";
const WORKFLOW_DATA_DIR = ".agents/data";
const INTEGRATOR_IDENTITY = Object.freeze(["-c", "user.name=AI-DLC integrator", "-c", "user.email=aidlc-integrator@localhost"]);
const CANCEL_MESSAGE = "Worker batch cancelled by daemon shutdown";
/** Agent turns one worker container turn accounts for in the job usage. */
const WORKER_TURN_COUNT = 1;
/** Footer wording of the local worker prompt; the fleet path uses its own scope wording with the same shared commit instruction. */
const workerFooter = (ownedPaths) => workerInstructionFooter({
  scope: `Only modify assigned paths: ${ownedPaths.join(", ")}.`,
  lifecycle: "Do not modify AI-DLC lifecycle state or approve gates.",
  commitLeadIn: "End with",
});

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Release the claims of failed jobs this batch itself stopped, so a timed-out,
 * stalled, or daemon-cancelled worker does not hold its item and owned paths
 * until a human runs `assignment.mjs release`. A claim is released only when the
 * job rejected before reporting and its container was removed for certain; a
 * reported (successful but unintegrated) job, an uncertain container cleanup,
 * or a failed release keeps the claim for reconciliation. Never throws: a
 * release error must not mask the batch failure.
 * `outcomes`: `[{ assignmentId, itemId, reported, settled }]`, `settled` being
 * the job's `Promise.allSettled` entry. Returns `{ released, held }`.
 */
export async function releaseFailedAssignments({ root, taskId, outcomes, release }) {
  const released = [];
  const held = [];
  for (const outcome of outcomes) {
    const { assignmentId, itemId } = outcome;
    const reason = holdReason(outcome);
    if (reason) {
      held.push({ itemId, reason });
      continue;
    }
    try {
      await release(root, taskId, assignmentId);
      released.push(itemId);
    } catch (error) {
      held.push(releaseFailureHold(itemId, error));
    }
  }
  return { released, held };
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 1: prepareBatch

/** Claim one job and create its worktree and snapshot; `prepared` already holds the entry when a later step fails. */
async function prepareJob({ root, taskId, worktreesRoot, base, leaseMs, claim }, job, prepared) {
  const token = createWorkerBranchSuffix();
  const branch = `${BRANCH_PREFIX}${token}`;
  const workspace = resolve(worktreesRoot, token);
  const snapshot = resolve(worktreesRoot, `${token}${SNAPSHOT_SUFFIX}`);
  const assignment = await claim(root, { taskId, itemId: job.itemId, workerId: job.workerId, ownedPaths: job.ownedPaths, baseCommit: base, branch, leaseMs });
  const entry = { job, assignment, workspace, snapshot, branch, created: false };
  prepared.push(entry);
  git(root, "worktree", "add", "-b", branch, workspace, base);
  entry.created = true;
  mkdirSync(snapshot);
  const tracked = nulSeparated(git(workspace, "ls-files", "-z")).filter((path) => path !== WORKFLOW_DATA_DIR && !path.startsWith(`${WORKFLOW_DATA_DIR}/`));
  entry.baseline = createWorkerSnapshot(workspace, snapshot, tracked);
}

/** Undo a failed preparation: no worker was started, so release only claims whose worktree was never run. */
async function discardPrepared({ root, taskId, worktreesRoot, release }, prepared) {
  for (const entry of prepared) {
    const { workspace, branch, snapshot, created } = entry;
    removeJobArtifacts({ git, root, worktreesRoot, workspace: created ? workspace : undefined, branch: created ? branch : undefined, snapshot });
    await release(root, taskId, entry.assignment.id);
  }
}

/** Claim every job and create its worktree and snapshot; on any failure release what was created and rethrow. */
async function claimJobs(stage, jobs) {
  const prepared = [];
  try {
    for (const job of jobs) {
      await prepareJob(stage, job, prepared);
    }
  } catch (error) {
    await discardPrepared(stage, prepared);
    throw error;
  }
  return prepared;
}

/**
 * Stage 1: validate the batch, check Docker, claim the jobs, and create their worktrees and snapshots.
 * Returns `{ root, base, initialBranch, jobs, prepared, worker, dockerCli, worktreesRoot }`; on failure it releases what it created.
 */
export async function prepareBatch({
  root: inputRoot,
  taskId,
  jobs,
  worktreesRoot: inputWorktreesRoot,
  docker,
  timeoutMs,
  leaseMs,
  maxTurns,
  maxStallTurns,
  claim,
  release,
}) {
  const root = resolve(inputRoot);
  const worktreesRoot = resolve(inputWorktreesRoot);
  validateBatchParameters({ root, worktreesRoot, taskId, jobs, timeoutMs, leaseMs, maxTurns, maxStallTurns });
  validateJobs(jobs);
  const worker = resolveWorkerDocker({ docker, jobs });
  for (const job of jobs) {
    workerDockerInvocation({
      workspace: root,
      image: worker.images[job.agent],
      command: job.agent,
      args: [],
      credentialEnv: worker.credentialsFor(job),
      hostEnv: process.env,
      uid: worker.uid,
      gid: worker.gid,
    });
  }
  const dockerCli = createDockerCli();
  preflightDocker({ docker: dockerCli, images: worker.images, jobs, credentialsFor: worker.credentialsFor, uid: worker.uid, gid: worker.gid });
  assertCleanCheckout(root);
  const base = git(root, "rev-parse", "HEAD").trim();
  const initialBranch = git(root, "symbolic-ref", "--short", "HEAD").trim();
  mkdirSync(worktreesRoot, { recursive: true });
  if (worktreesInsideCheckout(realpathSync(root), realpathSync(worktreesRoot))) {
    throw new Error("Worker worktree root must be outside the integration checkout");
  }
  const prepared = await claimJobs({ root, taskId, worktreesRoot, base, leaseMs, claim, release }, jobs);
  return { root, base, initialBranch, jobs, prepared, worker, dockerCli, worktreesRoot };
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 2: executeJobs

/**
 * Live-log context: worker events name the worker, its item, and the build phase. Worker output is never
 * logged in full: agent text is reduced to a redacted first-line summary (tool and command events already carry summaries only).
 */
function workerEventEmitter({ taskId, job, onEvent }) {
  return (event) => {
    if (!event || typeof event !== "object" || Array.isArray(event)) return onEvent(event);
    const firstLine = String(event.text ?? "").split(/\r?\n/).find((line) => line.trim()) ?? "";
    const brief = event.type === LOOP_EVENT.AGENT_TEXT ? { type: LOOP_EVENT.AGENT_TEXT, text: summarize(firstLine) ?? "" } : event;
    return onEvent({ taskId, actor: job.workerId, phase: PHASE.BUILD, itemId: job.itemId, ...brief });
  };
}

/** The worker's claim ended (renewal stopped or the turn was aborted) before it finished. */
function leaseLostError({ taskId, assignment, job }) {
  return new Error(
    `Worker lease lost: the claim on assignment ${assignment.id} (item ${job.itemId}, worker ${job.workerId}, paths ${job.ownedPaths.join(", ")}) `
    + `ended before the worker finished; its result is not integrated. Run node .agents/aidlc/scripts/assignment.mjs reconcile ${taskId}`,
  );
}

/** Tracks whether a worker still holds its claim: a failed renewal or an external cancel ends it and aborts the turns. */
function createLeaseGuard(context) {
  const controller = new AbortController();
  let failure;
  return {
    controller,
    fail: (error) => {
      failure = error;
    },
    // An external cancel (daemon shutdown stage 2) aborts every worker turn the same way a lost lease does;
    // the batch then fails and is not integrated.
    cancel: () => {
      failure ??= new Error(CANCEL_MESSAGE);
      controller.abort();
    },
    assertHeld: () => {
      if (failure || controller.signal.aborted) throw failure ?? leaseLostError(context);
    },
  };
}

/**
 * Container record and raw output tee under the task's runtime directory (.agents/data/tasks/<task>/runtime/workers).
 * Best-effort: a log failure is reported once as a diagnostic and never fails or delays the worker.
 */
function openJobLog({ root, taskId, assignment, job, onEvent, forwardedKeys }) {
  const logDiagnostic = (error) => {
    const message = `Worker log unavailable for assignment ${assignment.id}: ${errorText(error)}`;
    Promise.resolve().then(() => onEvent({ type: LOOP_EVENT.DIAGNOSTIC, taskId, itemId: job.itemId, message })).catch(() => {});
  };
  try {
    return openWorkerLog({
      root, taskId, assignmentId: assignment.id, itemId: job.itemId, workerId: job.workerId, agent: job.agent, mode: LOOP_MODE.LOCAL, onError: logDiagnostic,
      secrets: secretValues([...providerOf(job.agent).credentialKeys(process.env), ...forwardedKeys], process.env),
    });
  } catch (error) {
    logDiagnostic(error);
    return null;
  }
}

/** Run one container turn of a worker and remove its container for certain afterwards. */
async function runWorkerTurn({ entry, run, guard, workerEvent, workerLog, home, sessionId, turn }) {
  const { job, assignment, snapshot } = entry;
  const { root, taskId, leaseMs, worker } = run;
  const labels = {
    "aidlc.task": taskId,
    "aidlc.item": job.itemId,
    "aidlc.worker": job.workerId,
    "aidlc.assignment": assignment.id,
    [PROJECT_LABEL_KEY]: projectLabelValue(root),
  };
  const containerName = `${CONTAINER_PREFIX}${randomUUID()}`;
  const spawnProcess = (command, args, options) => {
    const invocation = workerDockerInvocation({
      workspace: snapshot, image: worker.images[job.agent], command, args, credentialEnv: worker.credentialsFor(job), hostEnv: process.env,
      uid: worker.uid, gid: worker.gid, containerName, sessionHome: home, labels,
    });
    const child = spawn(invocation.command, invocation.args, { ...options, cwd: snapshot, env: invocation.env, shell: false });
    if (workerLog) {
      workerLog.tee(child);
      child.once("close", (code) => workerLog.turnEnd(code));
    }
    return child;
  };
  workerLog?.turnStart(containerName, turn + 1);
  const turnSummary = summarize(`turn ${turn + 1} on ${job.ownedPaths.join(", ")}`);
  await workerEvent({ type: LOOP_EVENT.WORKER_TURN_START, iteration: turn, agent: job.agent, summary: turnSummary });
  try {
    return await runAgentTurn({
      agent: job.agent,
      root: CONTAINER_WORKSPACE,
      sessionId,
      spawnProcess,
      onEvent: workerEvent,
      env: jobModelEnv(job, process.env),
      prompt: `${job.prompt}\n\n${workerFooter(job.ownedPaths)}`,
      timeoutMs: run.timeoutMs,
      signal: guard.controller.signal,
      onSessionId: async (id) => {
        await run.heartbeat(root, taskId, assignment.id, leaseMs, id);
      },
    });
  } finally {
    removeWorkerContainer(run.dockerCli, containerName);
  }
}

/** Hand one worker turn's usage to the batch's `onUsage` sink; accounting must never fail the job. */
function reportUsage(run, usage) {
  try {
    run.onUsage(usage);
  } catch { /* usage accounting is best-effort and never fails a worker job */ }
}

/**
 * Run the worker's turns until it reports completion, stalls, or runs out of turns. Returns the last turn result.
 * Every finished turn's usage is folded into `entry.usage` and reported at once through `run.onUsage`, so it reaches
 * the run record even when the job later fails, is rejected, or never integrates.
 */
async function runWorkerTurns({ entry, run, guard, workerEvent, workerLog }) {
  const { job, snapshot, baseline } = entry;
  const home = mkdtempSync(join(tmpdir(), SESSION_HOME_PREFIX));
  chmodSync(home, SESSION_HOME_MODE);
  let sessionId;
  let previousFingerprint;
  let stalls = 0;
  let result;
  entry.usage = emptyTurnsUsage();
  try {
    for (let turn = 0; turn < run.maxTurns; turn++) {
      guard.assertHeld();
      result = await runWorkerTurn({ entry, run, guard, workerEvent, workerLog, home, sessionId, turn });
      const turnUsage = { ...result.usage, turns: WORKER_TURN_COUNT };
      entry.usage = addUsage(entry.usage, turnUsage);
      reportUsage(run, turnUsage);
      guard.assertHeld();
      sessionId = result.sessionId;
      const changed = inspectWorkerSnapshot(snapshot, baseline, job.ownedPaths);
      if (hasCompletionMarker(result.resultText)) break;
      const fingerprint = snapshotFingerprint(snapshot, changed);
      stalls = nextStallCount({ fingerprint, previousFingerprint, stalls });
      previousFingerprint = fingerprint;
      const failure = turnLimitFailure({ workerId: job.workerId, stalls, maxStallTurns: run.maxStallTurns, turn, maxTurns: run.maxTurns });
      if (failure) throw new Error(failure);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return result;
}

/**
 * Verify the worker's snapshot, copy it into its worktree, fold it into one scoped commit, and report it.
 * Returns the job outcome `{ assignmentId, itemId, workerId, agent, baseCommit, branch, commit, changedPaths, workspace, usage }`.
 */
async function finalizeJob({ entry, run, guard, workerEvent, result }) {
  const { job, assignment, workspace, snapshot, baseline, branch } = entry;
  const { root, taskId, base, leaseMs } = run;
  if (git(workspace, "rev-parse", "HEAD").trim() !== base || statusPaths(workspace).length) {
    throw new Error("Host worker worktree changed during isolated execution");
  }
  const snapshotChanges = inspectWorkerSnapshot(snapshot, baseline, job.ownedPaths);
  if (!snapshotChanges.length) throw new Error(`Worker ${job.workerId} changed no files`);
  await run.heartbeat(root, taskId, assignment.id, leaseMs);
  guard.assertHeld();
  applySnapshotChanges(snapshot, workspace, snapshotChanges);
  if (git(workspace, "symbolic-ref", "--short", "HEAD").trim() !== branch) throw new Error("Worker changed its assigned branch");
  git(workspace, "merge-base", "--is-ancestor", base, "HEAD");
  const changed = [...new Set([...statusPaths(workspace), ...commitPaths(workspace, base, "HEAD")])];
  if (!changed.length || !scoped(changed, job.ownedPaths)) throw new Error(`Worker ${job.workerId} changed no files or files outside its scope`);
  // Fold any commits made by the agent into one scoped assignment commit.
  git(workspace, "reset", "--soft", base);
  const commitMessage = () => extractCommitMessage(result?.resultText, { itemId: job.itemId, ownedPaths: job.ownedPaths });
  commitWorkerPaths(git, workspace, changed, commitMessage, { onlyIfStaged: true });
  const commit = git(workspace, "rev-parse", "HEAD").trim();
  const committed = commitPaths(workspace, base, commit);
  if (commit === base || !committed.length || !scoped(committed, job.ownedPaths)) throw new Error("Worker commit is outside assignment scope");
  await run.report(root, taskId, assignment.id, { commit, changedPaths: committed, checkpoint: `provider=${job.agent}` });
  entry.reported = true;
  const reportedSummary = summarize(`changed ${committed.length} file(s): ${committed.join(", ")}`);
  await workerEvent({ type: LOOP_EVENT.WORKER_REPORTED, commit, changedPaths: committed, summary: reportedSummary });
  return {
    assignmentId: assignment.id,
    itemId: job.itemId,
    workerId: job.workerId,
    agent: job.agent,
    baseCommit: base,
    branch,
    commit,
    changedPaths: committed,
    workspace,
    usage: entry.usage,
  };
}

/** Run one prepared job: turns under a lease heartbeat, then verification, commit, and report. */
async function executeJob(entry, run) {
  const { job, assignment } = entry;
  const { root, taskId, leaseMs, onEvent, signal } = run;
  const workerEvent = workerEventEmitter({ taskId, job, onEvent });
  const guard = createLeaseGuard({ taskId, assignment, job });
  if (signal?.aborted) guard.cancel();
  else signal?.addEventListener("abort", guard.cancel, { once: true });
  const beat = startHeartbeat(
    () => run.heartbeat(root, taskId, assignment.id, leaseMs),
    Math.max(HEARTBEAT_MIN_INTERVAL_MS, Math.floor(leaseMs / HEARTBEAT_LEASE_DIVISOR)),
    { controller: guard.controller, onFailure: guard.fail },
  );
  const workerLog = openJobLog({ root, taskId, assignment, job, onEvent, forwardedKeys: run.worker.credentialsFor(job) ?? [] });
  try {
    const result = await runWorkerTurns({ entry, run, guard, workerEvent, workerLog });
    return await finalizeJob({ entry, run, guard, workerEvent, result });
  } finally {
    beat.stop();
    signal?.removeEventListener("abort", guard.cancel);
    workerLog?.close();
  }
}

/** Stage 2: run every prepared job concurrently. Returns their `Promise.allSettled` entries, in order. */
export function executeJobs(prepared, run) {
  return Promise.allSettled(prepared.map((entry) => executeJob(entry, run)));
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 3: integrateResults

/**
 * Cherry-pick one verified worker commit onto the checkout and return the integration commit.
 * Throws when the checkout blocks it; a started cherry-pick that failed is aborted (best-effort: guard failures
 * start no pick and `--abort` without a pick in progress errors harmlessly) so the next result can integrate.
 */
function cherryPickOutcome({ root, base, initialBranch, jobs, outcome, expectedHead }) {
  let picking = false;
  try {
    assertCleanCheckout(root);
    if (git(root, "symbolic-ref", "--short", "HEAD").trim() !== initialBranch) throw new Error("Integration branch changed during worker run");
    if (git(root, "rev-parse", "HEAD").trim() !== expectedHead) throw new Error("Integration HEAD changed during worker run");
    const ownedPaths = jobs.find((job) => job.itemId === outcome.itemId).ownedPaths;
    if (!scoped(commitPaths(root, base, outcome.commit), ownedPaths)) throw new Error("Worker scope changed before integration");
    picking = true;
    git(root, ...INTEGRATOR_IDENTITY, "cherry-pick", outcome.commit);
    picking = false;
    return git(root, "rev-parse", "HEAD").trim();
  } catch (error) {
    if (picking) {
      try {
        git(root, "cherry-pick", "--abort");
      } catch { /* no pick in progress to abort */ }
    }
    throw error;
  }
}

/** Record the integration commit (best-effort) and announce the integrated job. */
async function announceIntegrated({ root, taskId, recordIntegration, onEvent }, outcome) {
  // Best-effort: the cherry-pick already happened, so a failed record must not fail the batch;
  // the dashboard then falls back to the worker commit.
  try {
    await recordIntegration(root, taskId, outcome.assignmentId, outcome.integrationCommit);
  } catch (error) {
    await onEvent({ type: LOOP_EVENT.DIAGNOSTIC, taskId, itemId: outcome.itemId, message: `Could not record integration commit: ${errorText(error)}` });
  }
  await onEvent({
    type: LOOP_EVENT.JOB_INTEGRATED,
    taskId,
    actor: outcome.workerId,
    phase: PHASE.BUILD,
    itemId: outcome.itemId,
    assignmentId: outcome.assignmentId,
    commit: outcome.integrationCommit,
    summary: summarize(`integrated ${outcome.changedPaths.length} file(s) as ${outcome.integrationCommit.slice(0, 12)}`),
  });
}

/**
 * Integrate every fulfilled, verified, scoped worker commit in order even when another job in the batch rejected:
 * a failed sibling must not strand a good commit on its `aidlc/local/<uuid>` branch forever. A blocked integration
 * keeps its reported claim (the worker's work is real and recorded) and is retried once the human resolves the blocker.
 * Returns `{ integrated, blocked }`.
 */
async function integrateFulfilled(batch, results, seams) {
  const { root, taskId, onEvent } = seams;
  const integrated = [];
  const blocked = [];
  let expectedHead = batch.base;
  for (const result of results) {
    if (result.status === "rejected") continue;
    const outcome = result.value;
    try {
      outcome.integrationCommit = cherryPickOutcome({ root, base: batch.base, initialBranch: batch.initialBranch, jobs: batch.jobs, outcome, expectedHead });
      expectedHead = outcome.integrationCommit;
    } catch (error) {
      const message = reasonOf(error);
      blocked.push({ itemId: outcome.itemId, message });
      await onEvent({ type: LOOP_EVENT.INTEGRATION_BLOCKED, taskId, itemId: outcome.itemId, assignmentId: outcome.assignmentId, message });
      continue;
    }
    integrated.push(outcome);
    await announceIntegrated(seams, outcome);
  }
  return { integrated, blocked };
}

/**
 * Stage 3: integrate the fulfilled results, then release or hold the claims of the rest. Throws when nothing
 * integrated (naming released and held claims); on partial integration emits a `build_partial` event and returns
 * the integrated outcomes so the caller marks only those items done.
 */
export async function integrateResults(batch, results, seams) {
  const { root, taskId, release, onEvent } = seams;
  const { integrated, blocked } = await integrateFulfilled(batch, results, seams);
  for (const entry of batch.prepared) entry.integrated = integrated.some((outcome) => outcome.assignmentId === entry.assignment.id);
  const rejected = results.filter((result) => result.status === "rejected");
  if (!rejected.length && !blocked.length) return integrated;
  const outcomes = batch.prepared.map((entry, index) => ({
    assignmentId: entry.assignment.id, itemId: entry.job.itemId, reported: entry.reported === true, settled: results[index],
  }));
  const { released, held } = await releaseFailedAssignments({ root, taskId, release, outcomes });
  for (const entry of batch.prepared) entry.released = released.includes(entry.job.itemId);
  if (!integrated.length) throw new Error(batchFailureMessage({ causes: batchCauses(rejected, blocked), released, held }));
  const message = partialSummaryMessage({ integratedCount: integrated.length, totalCount: results.length, prepared: batch.prepared, results, blocked });
  await onEvent({ type: LOOP_EVENT.BUILD_PARTIAL, taskId, message });
  return integrated;
}

// ---------------------------------------------------------------------------------------------------------------
// Stage 4: disposeBatch

/**
 * Remove the worktree, branch and snapshot of every job that is fully settled; keep the ones a human or a retry still needs
 * (the rule is `jobDisposition`). Best effort: a removal problem or a kept job is announced as a `diagnostic` event, never thrown.
 * `git` and `remove` are injectable for tests. Returns `{ removed: itemId[], kept: [{ itemId, reason }] }`.
 */
export async function disposeBatch(batch, results, { taskId, onEvent = () => {}, git: runGit = git, remove } = {}) {
  const removed = [];
  const kept = [];
  const announce = async (itemId, message) => {
    try {
      await onEvent({ type: LOOP_EVENT.DIAGNOSTIC, taskId, itemId, message });
    } catch { /* a diagnostic must not fail the batch */ }
  };
  for (const [index, entry] of batch.prepared.entries()) {
    const itemId = entry.job.itemId;
    const { keep, reason } = jobDisposition({
      integrated: entry.integrated === true,
      reported: entry.reported === true,
      released: entry.released === true,
      settled: results[index],
    });
    if (keep) {
      kept.push({ itemId, reason });
      await announce(itemId, `Kept worktree ${entry.workspace} (branch ${entry.branch}) of item ${itemId}: ${reason}`);
      continue;
    }
    const { failures } = removeJobArtifacts({
      git: runGit,
      root: batch.root,
      worktreesRoot: batch.worktreesRoot,
      workspace: entry.created ? entry.workspace : undefined,
      branch: entry.created ? entry.branch : undefined,
      snapshot: entry.snapshot,
      remove,
    });
    removed.push(itemId);
    for (const failure of failures) await announce(itemId, `Could not remove ${failure.step} of item ${itemId}: ${failure.message}`);
  }
  return { removed, kept };
}

/**
 * Execute a batch of independent local jobs in isolated worktrees, then integrate
 * verified scoped commits sequentially. Assignment metadata is not lifecycle
 * state: the caller alone marks canonical items done after inspecting results.
 * A rejected job never strands a sibling's good commit: every fulfilled result
 * is integrated in order even when another job failed, and an integration the
 * checkout blocks (dirty paths or a cherry-pick conflict) is reported through
 * an `integration_blocked` event while its reported claim stays held. The batch
 * throws only when nothing at all integrated, naming released and held claims;
 * on partial integration it returns the integrated results (with a
 * `build_partial` summary event) so the caller marks only those items done.
 * Claims of failed jobs the batch stopped for certain are released (see
 * releaseFailedAssignments); the rest are left for reconciliation.
 * `onUsage(usage)` receives every finished worker turn's usage (`{ inputTokens, cachedInputTokens, outputTokens,
 * costUsd, turns: 1 }`) as it happens, whatever the job's outcome, including when the batch throws.
 */
export async function runLocalWorkerBatch({
  root,
  taskId,
  jobs,
  worktreesRoot,
  docker,
  timeoutMs = LOOP_LIMIT_DEFAULTS.turnTimeoutMs,
  leaseMs = CLAIM_LEASE_MS.DEFAULT,
  maxTurns = LOOP_LIMIT_DEFAULTS.maxTurns,
  maxStallTurns = LOOP_LIMIT_DEFAULTS.maxStallTurns,
  claim = claimLocalAssignment,
  heartbeat = heartbeatLocalAssignment,
  report = reportLocalAssignment,
  release = releaseLocalAssignment,
  recordIntegration = recordLocalIntegration,
  onEvent = () => {},
  onUsage = () => {},
  signal,
} = {}) {
  const batch = await prepareBatch({ root, taskId, jobs, worktreesRoot, docker, timeoutMs, leaseMs, maxTurns, maxStallTurns, claim, release });
  const run = {
    root: batch.root,
    taskId,
    base: batch.base,
    leaseMs,
    maxTurns,
    maxStallTurns,
    timeoutMs,
    heartbeat,
    report,
    onEvent,
    onUsage,
    signal,
    worker: batch.worker,
    dockerCli: batch.dockerCli,
  };
  const results = await executeJobs(batch.prepared, run);
  try {
    return await integrateResults(batch, results, { root: batch.root, taskId, release, recordIntegration, onEvent });
  } finally {
    await disposeBatch(batch, results, { taskId, onEvent });
  }
}
