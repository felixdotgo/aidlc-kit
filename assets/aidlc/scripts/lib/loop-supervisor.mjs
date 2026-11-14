import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { EVIDENCE_KIND, ID_PATTERN, EVIDENCE_RESULT, GATE, GATE_CHECKPOINT_STATUS, GATE_VERDICT, LOOP_EVENT, LOOP_MODE, LOOP_POLL_MS, LOOP_RUN_STATE, NEXT_ACTION, PHASE, TASK_STATUS } from "./constants/index.mjs";

const TARGET = { [GATE.G0_CONFIRM]: PHASE.PLAN, [GATE.G1_REVIEW]: PHASE.BUILD, [GATE.G2_CODEREVIEW]: PHASE.WRAP };
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const required = (value, name) => { if (typeof value !== "function") throw new Error(`${name} is required`); return value; };
const validId = (value, name) => { if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new Error(`invalid ${name}`); };

function validateSnapshot(snapshot, taskId) {
  if (!snapshot || snapshot.task?.id !== taskId || !Array.isArray(snapshot.task.evidence) || !snapshot.nextAction || ![NEXT_ACTION.RUN_PHASE, NEXT_ACTION.AWAIT_USER, NEXT_ACTION.BLOCKED, NEXT_ACTION.TERMINAL, NEXT_ACTION.COMPLETE].includes(snapshot.nextAction.classification)) throw new Error("invalid canonical task snapshot");
  return snapshot;
}

/** Checkpoints contain a digest, not the task evidence or user-provided approval text. */
export function makeGateCheckpoint({ taskId, authority, snapshot, result }) {
  validId(taskId, "task ID");
  if (![LOOP_MODE.LOCAL, LOOP_MODE.FLEET].includes(authority)) throw new Error("invalid authority");
  validateSnapshot(snapshot, taskId);
  const gate = result?.gate ?? result?.nextAction?.gate;
  if (!TARGET[gate] || snapshot.task.gate !== gate || snapshot.task.status !== TASK_STATUS.BLOCKED_ON_USER || snapshot.nextAction.classification !== NEXT_ACTION.AWAIT_USER || (result.taskId && result.taskId !== taskId)) throw new Error("gate changed before supervisor checkpoint; inspect state manually");
  if (authority === LOOP_MODE.FLEET && (!result.snapshotId || !Number.isSafeInteger(snapshot.revision))) throw new Error("fleet gate requires snapshot ID and revision");
  return { version: 1, taskId, authority, gate, phase: snapshot.task.phase, taskHash: hash(snapshot.task), evidenceCount: snapshot.task.evidence.length, evidenceHash: hash(snapshot.task.evidence), ...(authority === LOOP_MODE.FLEET ? { snapshotId: result.snapshotId, revision: snapshot.revision } : {}) };
}

/** Return wait/resume/blocked only from fresh canonical state, never grant approval. */
export async function checkGateCheckpoint({ checkpoint, snapshot, verifyFleetApproval, verifyLocalApproval }) {
  if (!checkpoint || checkpoint.version !== 1 || !TARGET[checkpoint.gate] || ![LOOP_MODE.LOCAL, LOOP_MODE.FLEET].includes(checkpoint.authority) || !Number.isSafeInteger(checkpoint.evidenceCount) || checkpoint.evidenceCount < 0 || typeof checkpoint.evidenceHash !== "string" || typeof checkpoint.taskHash !== "string") throw new Error("invalid gate checkpoint");
  validId(checkpoint.taskId, "checkpoint task ID");
  validateSnapshot(snapshot, checkpoint.taskId);
  const { task, nextAction } = snapshot;
  if (task.evidence.length < checkpoint.evidenceCount || hash(task.evidence.slice(0, checkpoint.evidenceCount)) !== checkpoint.evidenceHash) return { status: GATE_VERDICT.BLOCKED, reason: "gate evidence changed since checkpoint" };
  if (task.status === TASK_STATUS.PAUSED || task.handoff || [NEXT_ACTION.BLOCKED, NEXT_ACTION.TERMINAL, NEXT_ACTION.COMPLETE].includes(nextAction.classification)) return { status: GATE_VERDICT.BLOCKED, reason: "task is paused, blocked, or terminal" };
  if (task.phase === checkpoint.phase && task.gate === checkpoint.gate && task.status === TASK_STATUS.BLOCKED_ON_USER && nextAction.classification === NEXT_ACTION.AWAIT_USER) {
    if (checkpoint.authority === LOOP_MODE.FLEET && hash(task) !== checkpoint.taskHash) return { status: GATE_VERDICT.BLOCKED, reason: "fleet review snapshot is stale" };
    return { status: GATE_VERDICT.WAIT };
  }
  const appended = task.evidence.slice(checkpoint.evidenceCount);
  const approvals = appended.filter((entry) => entry.kind === EVIDENCE_KIND.APPROVAL && entry.gate === checkpoint.gate && entry.result === EVIDENCE_RESULT.PASS && typeof entry.source === "string" && entry.source.trim());
  const cancelled = appended.some((entry) => entry.kind === EVIDENCE_KIND.DIAGNOSTIC && entry.result === EVIDENCE_RESULT.PASS && typeof entry.source === "string" && entry.source.trim() && typeof entry.detail === "string" && entry.detail.startsWith(`Cancelled gate wait at ${checkpoint.gate}: `));
  if (task.phase === checkpoint.phase && task.gate === checkpoint.gate && task.status === TASK_STATUS.ACTIVE && nextAction.classification === NEXT_ACTION.RUN_PHASE && approvals.length === 0 && cancelled) return { status: GATE_CHECKPOINT_STATUS.REJECTED, precondition: { taskId: checkpoint.taskId, gate: checkpoint.gate, phase: task.phase, taskHash: hash(task), evidenceCount: task.evidence.length, evidenceHash: hash(task.evidence) } };
  if (task.phase !== TARGET[checkpoint.gate] || task.status !== TASK_STATUS.ACTIVE || nextAction.classification !== NEXT_ACTION.RUN_PHASE || approvals.length !== 1) return { status: GATE_VERDICT.BLOCKED, reason: "gate changed without its matching approval" };
  if (checkpoint.authority === LOOP_MODE.LOCAL && verifyLocalApproval && !await verifyLocalApproval({ checkpoint, snapshot })) return { status: GATE_VERDICT.BLOCKED, reason: "local approval lacks the matching host receipt" };
  if (checkpoint.authority === LOOP_MODE.FLEET) {
    if (!checkpoint.snapshotId || !Number.isSafeInteger(checkpoint.revision) || !Number.isSafeInteger(snapshot.revision) || snapshot.revision <= checkpoint.revision) return { status: GATE_VERDICT.BLOCKED, reason: "fleet gate revision is stale" };
    if (!await required(verifyFleetApproval, "verifyFleetApproval")({ checkpoint, snapshot })) return { status: GATE_VERDICT.BLOCKED, reason: "fleet approval does not match review snapshot" };
  }
  return { status: GATE_VERDICT.RESUME, precondition: { taskId: checkpoint.taskId, gate: checkpoint.gate, phase: task.phase, taskHash: hash(task), evidenceCount: task.evidence.length, evidenceHash: hash(task.evidence), ...(checkpoint.authority === LOOP_MODE.FLEET ? { revision: snapshot.revision, snapshotId: checkpoint.snapshotId } : {}) } };
}

/**
 * Supervises short runner invocations. runTurn MUST acquire its existing exclusive
 * loop lease/lead epoch, reread canonical state, and enforce the supplied precondition
 * before doing any work; if no precondition is supplied it MUST still verify
 * run_phase under the lease. It MUST release the lease before returning a gate. Fleet
 * runTurn additionally reconciles uncertain jobs and Git before dispatch. The
 * checkpoint adapter MUST persist atomically, be scoped to task+authority, and be
 * concurrency safe. acquireSupervisor MUST provide an independently fenced,
 * renewable exclusive supervisor lease that does not block human gate approval.
 * No callback is allowed to approve a human gate.
 */
export async function runSupervisor({ taskId, authority, acquireSupervisor, readTask, runTurn, loadCheckpoint, saveCheckpoint, clearCheckpoint, verifyFleetApproval, verifyLocalApproval, pollMs = LOOP_POLL_MS.DEFAULT, signal, untilStop = false, onEvent = () => {} }) {
  validId(taskId, "task ID");
  if (![LOOP_MODE.LOCAL, LOOP_MODE.FLEET].includes(authority)) throw new Error("invalid authority");
  for (const [name, value] of Object.entries({ acquireSupervisor, readTask, runTurn, loadCheckpoint, saveCheckpoint, clearCheckpoint, onEvent })) required(value, name);
  if (!Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > LOOP_POLL_MS.MAX) throw new Error("invalid poll interval");
  const ownership = await acquireSupervisor({ taskId, authority, signal });
  if (!ownership || typeof ownership.assertOwned !== "function" || typeof ownership.release !== "function") throw new Error("supervisor ownership must provide assertOwned and release");
  try {
  let checkpoint = await loadCheckpoint({ taskId, authority });
  if (checkpoint && (checkpoint.taskId !== taskId || checkpoint.authority !== authority)) throw new Error("checkpoint authority or task mismatch");
  while (!signal?.aborted) {
    const snapshot = validateSnapshot(await readTask({ taskId }), taskId);
    let precondition;
    if (checkpoint) {
      const verdict = await checkGateCheckpoint({ checkpoint, snapshot, verifyFleetApproval, verifyLocalApproval });
      if (verdict.status === GATE_VERDICT.BLOCKED) return { status: LOOP_RUN_STATE.BLOCKED, taskId, reason: verdict.reason };
      if (verdict.status === GATE_VERDICT.WAIT) {
        if (untilStop) return { status: LOOP_RUN_STATE.GATE, taskId, gate: checkpoint.gate };
        try { await sleep(pollMs, undefined, { signal }); } catch (error) { if (error?.name !== "AbortError") throw error; }
        continue;
      }
      if (verdict.status === GATE_CHECKPOINT_STATUS.REJECTED) {
        await clearCheckpoint({ taskId, authority, checkpoint });
        checkpoint = null;
      }
      precondition = verdict.precondition;
    } else if (snapshot.nextAction.classification !== NEXT_ACTION.RUN_PHASE) {
      return { status: snapshot.nextAction.classification === NEXT_ACTION.AWAIT_USER ? LOOP_RUN_STATE.BLOCKED : snapshot.nextAction.classification, taskId, reason: snapshot.nextAction.classification === NEXT_ACTION.AWAIT_USER ? "gate checkpoint missing; inspect the gate before resuming" : snapshot.nextAction.reason };
    }
    // Leave the durable gate checkpoint intact until the next stop is saved. A
    // crash during a turn then cannot cause an unverified automatic restart.
    await ownership.assertOwned();
    const result = await runTurn({ taskId, authority, precondition, signal });
    if (result?.status !== LOOP_RUN_STATE.GATE) {
      if (checkpoint && [LOOP_RUN_STATE.COMPLETE, LOOP_RUN_STATE.TERMINAL].includes(result?.status)) await clearCheckpoint({ taskId, authority, checkpoint });
      return result;
    }
    const fresh = validateSnapshot(await readTask({ taskId }), taskId);
    const next = makeGateCheckpoint({ taskId, authority, snapshot: fresh, result });
    await ownership.assertOwned();
    await saveCheckpoint({ taskId, authority, checkpoint: next, previous: checkpoint });
    checkpoint = next;
    if (untilStop) return { status: LOOP_RUN_STATE.GATE, taskId, gate: next.gate, ...(next.snapshotId ? { snapshotId: next.snapshotId } : {}), gateView: result.gateView };
    await onEvent({ type: LOOP_EVENT.GATE, taskId, gate: next.gate, ...(next.snapshotId ? { snapshotId: next.snapshotId } : {}), gateView: result.gateView });
  }
  return { status: LOOP_RUN_STATE.STOPPED, taskId };
  } finally { await ownership.release(); }
}
