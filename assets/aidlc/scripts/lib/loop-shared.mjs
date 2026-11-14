/**
 * Pieces shared by the local loop and the fleet loop: pending reviewer feedback,
 * limit validation, the lease heartbeat, the worker prompt footer, and applying
 * a worker snapshot back onto a checkout.
 */
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { digestJson, sha256 } from "./util.mjs";
import { COMPLETION_MARKER, EVIDENCE_KIND, EVIDENCE_RESULT, GATE } from "./constants/index.mjs";

/** Evidence detail recorded when a human cancels a gate wait with feedback. */
const FEEDBACK_DETAIL = new RegExp(`^Cancelled gate wait at (${[GATE.G0_CONFIRM, GATE.G1_REVIEW, GATE.G2_CODEREVIEW].join("|")}): `);
/** Git identity of the worker commits. */
const WORKER_GIT_IDENTITY = Object.freeze(["-c", "user.name=AI-DLC worker", "-c", "user.email=aidlc-worker@localhost"]);
/** Shared tail of every worker instruction footer: how the worker reports its commit message and completion. */
const COMMIT_INSTRUCTION = `a Conventional Commits message on its own line as AI-DLC-COMMIT: type(scope): subject (for example AI-DLC-COMMIT: docs(ui): add web UI improvement proposal), followed by ${COMPLETION_MARKER} on its own line.`;
/** Permission bits kept when a snapshot file is copied back. */
const FILE_MODE_MASK = 0o777;

/**
 * Reviewer feedback recorded on the task that the lead has not yet consumed:
 * the `Cancelled gate wait` diagnostics with no later passing approval of the same gate.
 */
export function pendingFeedback(task) {
  const evidence = Array.isArray(task?.evidence) ? task.evidence : [];
  const pending = [];
  for (let i = 0; i < evidence.length; i++) {
    const entry = evidence[i];
    if (entry?.kind !== EVIDENCE_KIND.DIAGNOSTIC || typeof entry.detail !== "string") continue;
    const match = entry.detail.match(FEEDBACK_DETAIL);
    if (!match) continue;
    const approvedAfter = evidence.slice(i + 1).some((later) => later?.kind === EVIDENCE_KIND.APPROVAL && later.result === EVIDENCE_RESULT.PASS && later.gate === match[1]);
    if (!approvedAfter) pending.push(entry.detail);
  }
  return pending;
}

/** Strict limit check: a safe integer from 1 to `max`, returned unchanged. */
export function boundedInteger(value, name, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name} must be an integer from 1 to ${max}`);
  return value;
}

/** Check every key of `defaults` in `value` against `bounds` (strict integers), in the order of `defaults`. */
export function assertLimitSet(value, defaults, bounds) {
  for (const name of Object.keys(defaults)) boundedInteger(value[name], name, bounds[name]);
  return value;
}

/** Local-loop limit validation: missing keys take the default and numeric strings are accepted. */
export function resolveLimitSet(input, defaults, bounds) {
  const limits = {};
  for (const name of Object.keys(defaults)) limits[name] = boundedInteger(Number(input[name] ?? defaults[name]), name, bounds[name]);
  return limits;
}

/**
 * Start a periodic lease renewal. Renewals are serialized; the first failure is
 * remembered, passed to `onFailure`, and aborts `controller`.
 * Returns `{ signal, failure(), settled(), stop() }`; `stop()` clears the timer and returns the pending renewal.
 */
export function startHeartbeat(renew, intervalMs, { controller = new AbortController(), onFailure } = {}) {
  let failure;
  let pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(() => renew()).catch((error) => {
      failure = error;
      onFailure?.(error);
      controller.abort(error);
    });
  }, intervalMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    failure: () => failure,
    settled: () => pending,
    stop: () => {
      clearInterval(timer);
      return pending;
    },
  };
}

/**
 * Run `work(signal)` while renewing a lease; when a renewal failed, throw the error built by `failureError(failure)`.
 * `signal` aborts on the first renewal failure.
 */
export async function runWithHeartbeat(renew, intervalMs, work, failureError) {
  const heartbeat = startHeartbeat(renew, intervalMs);
  try {
    const result = await work(heartbeat.signal);
    await heartbeat.settled();
    if (heartbeat.failure()) throw failureError(heartbeat.failure());
    return result;
  } finally {
    await heartbeat.stop();
  }
}

/**
 * The instruction footer appended to every worker prompt. The wording of the scope sentence,
 * the lifecycle sentence and the commit lead-in differs per path; the commit-message and
 * completion-marker instruction is identical.
 */
export function workerInstructionFooter({ scope, lifecycle, commitLeadIn }) {
  return `${scope} ${lifecycle} ${commitLeadIn} ${COMMIT_INSTRUCTION}`;
}

/** True when the worker's final answer carries the completion marker on a line of its own. */
export function hasCompletionMarker(resultText) {
  return typeof resultText === "string" && resultText.split(/\r?\n/).some((line) => line.trim() === COMPLETION_MARKER);
}

/** Digest of the changed snapshot files (path, mode, content); a removed file counts as `[path, null]`. */
export function snapshotFingerprint(snapshotRoot, changedPaths) {
  return digestJson(changedPaths.map((path) => {
    try {
      const full = join(snapshotRoot, path);
      const info = lstatSync(full);
      return [path, info.mode, sha256(readFileSync(full))];
    } catch (error) {
      if (error.code === "ENOENT") return [path, null];
      throw error;
    }
  }));
}

/**
 * Copy the changed snapshot files into the checkout (removing the ones the worker deleted).
 * Refuses unsafe directories (symlinks) and unsafe targets (symlinks or hard links).
 */
export function applySnapshotChanges(snapshotRoot, checkoutRoot, changedPaths) {
  for (const path of changedPaths) {
    const destination = join(checkoutRoot, path);
    const from = join(snapshotRoot, path);
    let parent = checkoutRoot;
    for (const segment of path.split("/").slice(0, -1)) {
      parent = join(parent, segment);
      try {
        const info = lstatSync(parent);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe integration directory");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        mkdirSync(parent);
      }
    }
    try {
      const info = lstatSync(destination);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("Unsafe integration target");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      const info = lstatSync(from);
      copyFileSync(from, destination);
      chmodSync(destination, info.mode & FILE_MODE_MASK);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      rmSync(destination, { force: true });
    }
  }
}

/**
 * Stage `paths` and commit them as the AI-DLC worker. `run(cwd, ...args)` runs git and returns stdout.
 * With `onlyIfStaged` the commit is skipped when staging produced nothing; returns whether a commit was made.
 * `message` is a function so it is only computed when a commit happens.
 */
export function commitWorkerPaths(run, cwd, paths, message, { onlyIfStaged = false } = {}) {
  run(cwd, "add", "-A", "--", ...paths);
  if (onlyIfStaged && !run(cwd, "diff", "--cached", "--name-only").trim()) return false;
  run(cwd, ...WORKER_GIT_IDENTITY, "commit", "-m", message());
  return true;
}
