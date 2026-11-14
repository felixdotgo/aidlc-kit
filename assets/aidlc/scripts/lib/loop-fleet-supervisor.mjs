import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { explainFleetConflict } from "./loop-holder.mjs";
import { runFleetCoordinator, validateFleetLimits } from "./loop-fleet.mjs";
import { GATE, GATE_CHECKPOINT_STATUS, ID_PATTERN, LOOP_POLL_MS, LOOP_RUN_STATE, NEXT_ACTION, PHASE, TASK_STATUS } from "./constants/index.mjs";

/** Result statuses of the supervisor that have no shared constant. */
const SUPERVISOR_RESULT = Object.freeze({ WAITING: "waiting" });

const taskDigest = (task) => createHash("sha256").update(JSON.stringify(task)).digest("hex");
const targets = { [GATE.G0_CONFIRM]: PHASE.PLAN, [GATE.G1_REVIEW]: PHASE.BUILD, [GATE.G2_CODEREVIEW]: PHASE.WRAP };

/** The service owns the checkpoint and atomically binds each run claim to this
 * supervisor. An unavailable or ambiguous checkpoint never authorizes work.
 *
 * `signal` stops at the next turn boundary; `cancelSignal` also aborts the
 * in-flight lead turn. Both end as `{ status: "stopped" }`.
 *
 * `untilStop: true` (daemon mode) never polls a human gate: a newly published
 * gate returns `{ status: "gate", taskId, gate, snapshotId, gateView }` and an
 * already pending checkpoint returns `{ status: "waiting", taskId, gate,
 * snapshotId }`. The supervisor lease is released either way; the service
 * accepts the reviewer approval against the pending checkpoint, and a later
 * supervisor resumes from the `approved` checkpoint. */
export async function runFleetSupervisor({ repository, taskId, limits: inputLimits, pollMs = LOOP_POLL_MS.DEFAULT, signal, cancelSignal, untilStop = false, onEvent = () => {}, coordinator = runFleetCoordinator, ...options }) {
  const limits = validateFleetLimits(inputLimits);
  if (!repository || typeof taskId !== "string" || !ID_PATTERN.test(taskId) || !Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > LOOP_POLL_MS.MAX) throw new Error("Invalid fleet supervisor configuration");
  for (const name of ["claimSupervisor", "renewSupervisor", "releaseSupervisor", "readGateCheckpoint", "readTask", "claimLead"]) if (typeof repository[name] !== "function") throw new Error(`Fleet supervisor requires ${name}`);
  await repository.claimSupervisor({ taskId, leaseMs: limits.leaseMs, idempotencyKey: randomUUID() });
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, cancelSignal, controller.signal].filter(Boolean));
  let failure; let pending = Promise.resolve();
  const timer = setInterval(() => { pending = pending.then(() => repository.renewSupervisor({ taskId, leaseMs: limits.leaseMs })).catch((error) => { failure = error; controller.abort(error); }); }, limits.heartbeatMs);
  timer.unref?.();
  try {
    while (!combined.aborted) {
      const snapshot = await repository.readTask({ taskId });
      const checkpoint = await repository.readGateCheckpoint({ taskId });
      if (!snapshot?.task || snapshot.task.id !== taskId || !Number.isSafeInteger(snapshot.revision)) throw new Error("Invalid fleet canonical snapshot");
      const task = snapshot.task;
      if (task.status === TASK_STATUS.PAUSED || task.handoff || [NEXT_ACTION.BLOCKED, NEXT_ACTION.TERMINAL].includes(snapshot.nextAction?.classification)) return { status: LOOP_RUN_STATE.BLOCKED, taskId, reason: "Task is paused, blocked, or terminal" };
      if (snapshot.nextAction?.classification === NEXT_ACTION.COMPLETE) return { status: LOOP_RUN_STATE.COMPLETE, taskId };
      if (checkpoint?.status === GATE_CHECKPOINT_STATUS.PENDING) {
        if (task.status !== TASK_STATUS.BLOCKED_ON_USER || task.gate !== checkpoint.gate || taskDigest(task) !== checkpoint.taskDigest || snapshot.nextAction?.classification !== NEXT_ACTION.AWAIT_USER) return { status: LOOP_RUN_STATE.BLOCKED, taskId, reason: "Pending checkpoint does not match canonical gate" };
        await onEvent({ type: "waiting", taskId, gate: checkpoint.gate, snapshotId: checkpoint.snapshotId });
        if (untilStop) return { status: SUPERVISOR_RESULT.WAITING, taskId, gate: checkpoint.gate, snapshotId: checkpoint.snapshotId };
        try { await sleep(pollMs, undefined, { signal: combined }); } catch (error) { if (error?.name !== "AbortError") throw error; }
        continue;
      }
      if (checkpoint?.status === GATE_CHECKPOINT_STATUS.CONSUMED) return { status: LOOP_RUN_STATE.BLOCKED, taskId, reason: "Consumed checkpoint requires reconciliation before restart" };
      if (checkpoint?.status === GATE_CHECKPOINT_STATUS.REJECTED) {
        if (task.status !== TASK_STATUS.ACTIVE || task.phase !== checkpoint.phase || task.gate !== checkpoint.gate || snapshot.nextAction?.classification !== NEXT_ACTION.RUN_PHASE) return { status: LOOP_RUN_STATE.BLOCKED, taskId, reason: "Rejected checkpoint does not match canonical state" };
      } else if (checkpoint && checkpoint.status !== GATE_CHECKPOINT_STATUS.APPROVED) {
        return { status: LOOP_RUN_STATE.BLOCKED, taskId, reason: "Approved checkpoint does not match canonical state" };
      }
      if (checkpoint?.status === GATE_CHECKPOINT_STATUS.APPROVED) {
        // A task snapshot older than the atomic approval is a read race between
        // the two reads, not a mismatch: re-read the canonical task immediately.
        if (Number.isSafeInteger(checkpoint.approvalRevision) && checkpoint.approvalRevision > snapshot.revision) { await onEvent({ type: "resync", taskId, gate: checkpoint.gate }); continue; }
        if (task.phase !== targets[checkpoint.gate] || task.status !== TASK_STATUS.ACTIVE || !Number.isSafeInteger(checkpoint.approvalRevision)) return { status: LOOP_RUN_STATE.BLOCKED, taskId, reason: "Approved checkpoint does not match canonical state" };
      }
      if (snapshot.nextAction?.classification !== NEXT_ACTION.RUN_PHASE || task.status !== TASK_STATUS.ACTIVE) return { status: LOOP_RUN_STATE.BLOCKED, taskId, reason: "Task is not actionable or gate checkpoint is missing" };
      await repository.renewSupervisor({ taskId, leaseMs: limits.leaseMs });
      if (combined.aborted) break;
      const claim = await repository.claimLead({ taskId, leaseMs: limits.leaseMs, expectedStateRevision: snapshot.revision, expectedTaskDigest: taskDigest(task), checkpoint, idempotencyKey: randomUUID() });
      const result = await coordinator({ ...options, repository, taskId, limits, claimedLead: claim, supervisorSignal: controller.signal, stopSignal: signal, cancelSignal, onEvent });
      if (failure) throw failure;
      if (result?.status !== LOOP_RUN_STATE.GATE) return result;
      // gate_snapshot_put stores snapshot and checkpoint in one service transaction.
      await onEvent({ type: "gate", taskId, gate: result.gate, snapshotId: result.snapshotId, gateView: result.gateView });
      if (untilStop) return { status: LOOP_RUN_STATE.GATE, taskId, gate: result.gate, snapshotId: result.snapshotId, gateView: result.gateView };
    }
    if (failure) throw new Error(`Supervisor lease renewal failed: ${explainFleetConflict(failure.message)}`);
    return { status: LOOP_RUN_STATE.STOPPED, taskId };
  } finally {
    clearInterval(timer); await pending;
    await repository.releaseSupervisor({ taskId });
  }
}
