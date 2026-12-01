// `leases` diagnostic: who holds what, until when, what it blocks, and how to
// clear it. Read-only except `--clear-stale`, which removes only stale or old
// corrupt lease/lock/guard files after re-reading them under the holder guard.
// It never removes a live holder, never releases a claim, and never touches the
// lifecycle state lock (that lock reclaims itself).
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { ASSIGNMENT_STATE_LABELS, assignmentReadPath, assignmentRemedy, showLocalAssignments } from "./assignment-store.mjs";
import { CLAIM_SOURCE, formatLeaseDuration, toClaim } from "./claims.mjs";
import { WORKER_INDEX_LOCK_FILE, workerLogDirectory } from "./loop-worker-log.mjs";
import { isRegularFile, legacyTaskRuntimePath, listTaskDirs, taskRuntimePath } from "./task-runtime.mjs";
import { CLEAR_STALE_COMMAND, clearStaleHolder, explainHolder, formatAge, GUARD_STALE_MS, LEASE_TTL_MS, LOCK_TTL_MS, pidAlive, readGuard, readHolder } from "./loop-holder.mjs";
import { CLAIM_EFFECTIVE_STATE, CLAIM_STATUS, HOLDER_ACTIVITY, ID_PATTERN, LEASE_ENTRY_CATEGORY, LEASE_ENTRY_KIND, LEASE_STATE, REMOTE_LEASE_MS } from "./constants/index.mjs";

export const LEASES_SCHEMA_VERSION = 1;
const STATE_LOCK_STALE_MS = 30000;

const tasksDir = (root) => join(root, ".agents", "data", "tasks");
const loopDir = (root) => join(root, ".agents", "data", "loop");
const assignmentsDir = (root) => join(loopDir(root), "assignments");
const isDirectory = (path) => { try { const stat = lstatSync(path); return stat.isDirectory() && !stat.isSymbolicLink(); } catch { return false; } };
const listDir = (dir) => { try { return readdirSync(dir).sort(); } catch (error) { if (error?.code === "ENOENT") return []; throw error; } };
const isFile = (path) => { try { const stat = lstatSync(path); return stat.isFile() && !stat.isSymbolicLink(); } catch { return false; } };

function holderFields(entry) {
  const holder = entry.holder;
  if (!holder) return { holder: null, heartbeatAt: null, expiresAt: null };
  const since = holder.startedAt ?? holder.createdAt ?? null;
  return {
    holder: { pid: holder.pid, host: holder.host ?? null, command: holder.command ?? null, purpose: holder.purpose ?? null, activity: holder.activity ?? null, startedAt: typeof since === "number" ? new Date(since).toISOString() : since, version: entry.version },
    heartbeatAt: holder.heartbeatAt ?? null,
    expiresAt: holder.expiresAt ?? null,
  };
}

function remedyFor(entry, liveRemedy) {
  if (entry.state === LEASE_STATE.LIVE) return liveRemedy;
  return explainHolder(entry).remedy;
}

function holderEntry({ category, kind, scope, entry, blocks, liveRemedy, ttlMs, clearable = true }) {
  const effectiveBlocks = entry.state === LEASE_STATE.STALE ? `nothing while stale (the next acquire reclaims it); it was held for: ${blocks}` : blocks;
  return { category, kind, scope, path: entry.path, state: entry.state, reason: entry.reason, ...holderFields(entry), blocks: effectiveBlocks, remedy: remedyFor(entry, liveRemedy), clearable: clearable && entry.reclaimable, ttlMs };
}

function guardEntry(path, scope, category = LEASE_ENTRY_CATEGORY.GUARD) {
  const guard = readGuard(path);
  if (!guard) return null;
  return {
    category, kind: LEASE_ENTRY_KIND.GUARD, scope, path, state: guard.live ? LEASE_STATE.LIVE : LEASE_STATE.STALE,
    reason: guard.live ? `held for ${formatAge(guard.ageMs)}` : `abandoned (${formatAge(guard.ageMs)} old)`,
    holder: null, heartbeatAt: null, expiresAt: null,
    blocks: "concurrent reclaim/heartbeat/release of the guarded holder (held for milliseconds)",
    remedy: guard.live ? `Short-lived; it is treated as abandoned after ${formatAge(GUARD_STALE_MS)}` : `Removed automatically by the next acquire, or run: ${CLEAR_STALE_COMMAND}`,
    clearable: !guard.live, ttlMs: GUARD_STALE_MS,
  };
}

function stateLockEntry(root) {
  const path = join(root, ".agents", "data", "state", ".aidlc-state.lock");
  const entry = readHolder(path, { ttlMs: STATE_LOCK_STALE_MS });
  if (entry.state === LEASE_STATE.ABSENT) return null;
  // The state lock reclaims itself when its pid is gone AND it is >=30s old.
  let state = entry.state;
  if (entry.holder) state = pidAlive(entry.holder.pid) || entry.ageMs < STATE_LOCK_STALE_MS ? LEASE_STATE.LIVE : LEASE_STATE.STALE;
  return {
    category: LEASE_ENTRY_CATEGORY.STATE_LOCK, kind: LEASE_ENTRY_KIND.LOCK, scope: "lifecycle-state", path, state, reason: entry.holder ? (pidAlive(entry.holder.pid) ? "held" : `pid ${entry.holder.pid} is not running`) : entry.reason,
    ...holderFields(entry),
    blocks: "every lifecycle mutation (state.mjs) waits up to 5s for it",
    remedy: state === LEASE_STATE.LIVE ? "Short-lived; wait for the lifecycle command to finish" : "Reclaimed automatically by the next lifecycle command (pid gone and at least 30s old); leases never removes it",
    clearable: false, ttlMs: STATE_LOCK_STALE_MS,
  };
}

function taskLeaseBlocks(taskId, entry) {
  const turn = entry.version === 2 ? entry.holder?.activity === HOLDER_ACTIVITY.TURN : entry.version === 1;
  return turn
    ? `another loop runner/supervisor for ${taskId}, and state.mjs gate approve ${taskId} (a turn is running)`
    : `another loop runner/supervisor for ${taskId} (gate approval is allowed while it waits)`;
}

function claimState(effective) {
  if (effective === CLAIM_STATUS.LEASED || effective === CLAIM_STATUS.REPORTED) return LEASE_STATE.LIVE;
  if (effective === CLAIM_EFFECTIVE_STATE.EXPIRED || effective === CLAIM_STATUS.UNCERTAIN) return LEASE_STATE.EXPIRED;
  return effective;
}

const REPORTABLE_STATES = [CLAIM_STATUS.LEASED, CLAIM_STATUS.REPORTED, CLAIM_STATUS.UNCERTAIN];

// The one formatting path for a `Claim` from either backend. Only the backend
// extras differ: local claims carry the record path, reason, paths and heartbeat.
function claimEntry(claim, { path, reason, blocks, remedy }) {
  const local = claim.source === CLAIM_SOURCE.LOCAL;
  const state = claimState(claim.effectiveState);
  const holder = local
    ? { worker: claim.workerId, assignmentId: claim.id, attempt: claim.attempt, ownedPaths: claim.ownedPaths, persistedState: claim.state, effectiveState: claim.effectiveState }
    : { worker: claim.workerId, jobId: claim.id, jobEpoch: claim.epoch, attempt: claim.attempt, persistedState: claim.state };
  const entry = { category: local ? LEASE_ENTRY_CATEGORY.CLAIM : LEASE_ENTRY_CATEGORY.FLEET_JOB, kind: LEASE_ENTRY_KIND.CLAIM, scope: `item:${claim.taskId}/${claim.itemId}` };
  if (local) Object.assign(entry, { path });
  entry.state = state;
  if (local) entry.reason = reason;
  entry.holder = holder;
  if (local) entry.heartbeatAt = claim.updatedAt;
  Object.assign(entry, { expiresAt: claim.leaseExpiresAt, blocks, remedy });
  if (local) Object.assign(entry, { clearable: false, ttlMs: null });
  return entry;
}

function collectClaims(root, taskId) {
  const out = [];
  let value, recordPath;
  try { recordPath = assignmentReadPath(root, taskId); value = showLocalAssignments(root, taskId); }
  catch (error) {
    return [{ category: LEASE_ENTRY_CATEGORY.CLAIM, kind: LEASE_ENTRY_KIND.CLAIM, scope: `assignments:${taskId}`, path: recordPath ?? join(assignmentsDir(root), `${taskId}.json`), state: LEASE_STATE.CORRUPT, reason: error.message, holder: null, heartbeatAt: null, expiresAt: null, blocks: `every assignment command for ${taskId}`, remedy: "Inspect the file by hand; leases never edits assignment records", clearable: false, ttlMs: null }];
  }
  for (const assignment of value.assignments) {
    if (!REPORTABLE_STATES.includes(assignment.state)) continue;
    const claim = toClaim.fromAssignment(assignment);
    out.push(claimEntry(claim, {
      path: recordPath,
      reason: ASSIGNMENT_STATE_LABELS[claim.effectiveState] ?? claim.effectiveState,
      blocks: `item ${claim.itemId} and paths ${claim.ownedPaths.join(", ")} for other workers`,
      remedy: assignmentRemedy(taskId, assignment),
    }));
  }
  return out;
}

/** Collect every local holder under `.agents/data` (optionally one task). */
export function collectLocalLeases(rootInput, { taskId } = {}) {
  const root = resolve(rootInput);
  if (taskId !== undefined && !ID_PATTERN.test(taskId)) throw new Error(`Invalid task id: ${taskId}`);
  const entries = [];
  const wanted = (id) => taskId === undefined || id === taskId;
  const daemonPath = join(loopDir(root), "daemon.lock");
  if (taskId === undefined) {
    const daemon = readHolder(daemonPath, { ttlMs: LEASE_TTL_MS });
    if (daemon.state !== LEASE_STATE.ABSENT) entries.push(holderEntry({ category: LEASE_ENTRY_CATEGORY.DAEMON, kind: LEASE_ENTRY_KIND.LEASE, scope: "daemon", entry: daemon, blocks: "a second `loop start` (one daemon per project root)", liveRemedy: `Stop that \`loop start\` (Ctrl-C) or wait; if the process is gone the lease expires after ${formatAge(LEASE_TTL_MS)}`, ttlMs: LEASE_TTL_MS }));
    const guard = guardEntry(`${daemonPath}.guard`, "daemon");
    if (guard) entries.push(guard);
  }
  for (const name of listDir(loopDir(root))) {
    const path = join(loopDir(root), name);
    if (!isFile(path)) continue;
    let match;
    if ((match = /^(.+)\.lease$/.exec(name)) && !name.endsWith(".supervisor.lease") && ID_PATTERN.test(match[1]) && wanted(match[1])) {
      const id = match[1];
      const entry = readHolder(path, { ttlMs: LEASE_TTL_MS });
      entries.push(holderEntry({ category: LEASE_ENTRY_CATEGORY.TASK, kind: LEASE_ENTRY_KIND.LEASE, scope: `task:${id}`, entry, blocks: taskLeaseBlocks(id, entry), liveRemedy: `Stop the owning loop process or wait for it to reach a gate; if the process is gone the lease expires after ${formatAge(LEASE_TTL_MS)}`, ttlMs: LEASE_TTL_MS }));
    } else if ((match = /^(.+)\.supervisor\.lease$/.exec(name)) && ID_PATTERN.test(match[1]) && wanted(match[1])) {
      const id = match[1];
      const entry = readHolder(path, { ttlMs: LEASE_TTL_MS });
      entries.push(holderEntry({ category: LEASE_ENTRY_CATEGORY.LEGACY, kind: LEASE_ENTRY_KIND.LEASE, scope: `task:${id} (v1 supervisor)`, entry, blocks: `the new loop for ${id} (left by a previous aidlc-kit version)`, liveRemedy: "A loop from the previous version is still running: stop the loop daemon and any `loop start`", ttlMs: LEASE_TTL_MS }));
    } else if ((match = /^(.+)\.supervisor\.guard$/.exec(name)) && ID_PATTERN.test(match[1]) && wanted(match[1])) {
      const guard = guardEntry(path, `task:${match[1]} (v1 supervisor)`, LEASE_ENTRY_CATEGORY.LEGACY);
      if (guard) entries.push(guard);
    } else if ((match = /^(.+)\.lease\.guard$/.exec(name)) && ID_PATTERN.test(match[1]) && wanted(match[1])) {
      const guard = guardEntry(path, `task:${match[1]}`);
      if (guard) entries.push(guard);
    }
  }
  const taskIds = new Set();
  const assignmentLock = (path, id) => {
    const entry = readHolder(path, { ttlMs: LOCK_TTL_MS });
    entries.push(holderEntry({ category: LEASE_ENTRY_CATEGORY.ASSIGNMENT_LOCK, kind: LEASE_ENTRY_KIND.LOCK, scope: `assignments:${id}`, entry, blocks: `assignment claim/report/reconcile/release for ${id} (they wait up to 5s)`, liveRemedy: "Short-lived; wait for the assignment command to finish", ttlMs: LOCK_TTL_MS }));
  };
  const workerIndexLock = (path, id) => {
    const entry = readHolder(path, { ttlMs: LOCK_TTL_MS });
    entries.push(holderEntry({ category: LEASE_ENTRY_CATEGORY.ASSIGNMENT_LOCK, kind: LEASE_ENTRY_KIND.LOCK, scope: `workers:${id}`, entry, blocks: `worker container index updates for ${id} (they wait up to 5s)`, liveRemedy: "Short-lived; wait for the worker log update to finish", ttlMs: LOCK_TTL_MS }));
  };
  // Current layout: .agents/data/tasks/<id>/runtime/{assignments.json,assignments.lock}.
  for (const { name, ids } of listTaskDirs(root)) {
    const id = ids.find((candidate) => wanted(candidate));
    if (id === undefined || !isDirectory(join(tasksDir(root), name))) continue;
    let lock, guard, record;
    try { lock = taskRuntimePath(root, id, "assignments.lock"); guard = `${lock}.guard`; record = taskRuntimePath(root, id, "assignments.json"); } catch { continue; }
    if (isFile(lock)) assignmentLock(lock, id);
    const guardFound = isFile(guard) ? guardEntry(guard, `assignments:${id}`) : null;
    if (guardFound) entries.push(guardFound);
    if (isFile(record)) taskIds.add(id);
    let indexLock;
    try { indexLock = join(workerLogDirectory(root, id), WORKER_INDEX_LOCK_FILE); } catch { continue; }
    if (isFile(indexLock)) workerIndexLock(indexLock, id);
    const indexGuard = `${indexLock}.guard`;
    const indexGuardFound = isFile(indexGuard) ? guardEntry(indexGuard, `workers:${id}`) : null;
    if (indexGuardFound) entries.push(indexGuardFound);
  }
  // Pre-runtime layout (.agents/data/loop/assignments/<id>.*): a record still
  // here is never read as claims, only listed as a leftover until migrated; its
  // lock files are short-lived leftovers that `--clear-stale` may remove.
  for (const name of listDir(assignmentsDir(root))) {
    const path = join(assignmentsDir(root), name);
    if (!isFile(path)) continue;
    let match;
    if ((match = /^(.+)\.lock$/.exec(name)) && ID_PATTERN.test(match[1]) && wanted(match[1])) assignmentLock(path, match[1]);
    else if ((match = /^(.+)\.lock\.guard$/.exec(name)) && ID_PATTERN.test(match[1]) && wanted(match[1])) {
      const guard = guardEntry(path, `assignments:${match[1]}`);
      if (guard) entries.push(guard);
    } else if ((match = /^(.+)\.json$/.exec(name)) && ID_PATTERN.test(match[1]) && wanted(match[1])) {
      entries.push({ category: LEASE_ENTRY_CATEGORY.LEGACY, kind: LEASE_ENTRY_KIND.LEFTOVER, scope: `assignments:${match[1]} (pre-runtime copy)`, path, state: LEASE_STATE.STALE, reason: "left by a previous aidlc-kit version; readers ignore it until it is migrated", holder: null, heartbeatAt: null, expiresAt: null, blocks: "nothing (not read; the runtime/ record is authoritative)", remedy: "Run: node .agents/aidlc/scripts/loop-entry.mjs migrate-data (preview with --dry-run --json), or inspect and delete by hand", clearable: false, ttlMs: null });
    }
  }
  for (const id of taskIds) entries.push(...collectClaims(root, id));
  const stateLock = stateLockEntry(root);
  if (stateLock) entries.push(stateLock);
  return entries;
}

/** Read-only fleet view from `fleet_get`: supervisor lease, lead lease
 * (run_claim) and job claims. Supervisor epoch is shown only when it differs
 * from the lead epoch. */
export function summarizeFleet(fleet, { taskId, now = Date.now() } = {}) {
  const live = (expiresAt) => (Date.parse(expiresAt ?? "") > now ? LEASE_STATE.LIVE : LEASE_STATE.EXPIRED);
  const tasks = new Set([...Object.keys(fleet?.leads ?? {}), ...Object.keys(fleet?.supervisors ?? {})].filter((id) => taskId === undefined || id === taskId));
  const entries = [];
  for (const id of [...tasks].sort()) {
    const lead = fleet.leads?.[id];
    const supervisor = fleet.supervisors?.[id];
    if (lead) entries.push({ category: LEASE_ENTRY_CATEGORY.FLEET_LEAD, kind: LEASE_ENTRY_KIND.LEASE, scope: `task:${id}`, state: live(lead.expiresAt), holder: { actor: lead.actor ?? null, leadEpoch: lead.epoch, ...(supervisor && supervisor.epoch !== lead.epoch ? { supervisorEpoch: supervisor.epoch } : {}) }, expiresAt: lead.expiresAt ?? null, blocks: `another lead for ${id}`, remedy: live(lead.expiresAt) === LEASE_STATE.LIVE ? `Stop the \`loop start\` on the lead machine or wait for the lease to expire (${formatLeaseDuration(REMOTE_LEASE_MS.DEFAULT)} without heartbeat)` : "Expired: the next `loop start` takes over" });
    else if (supervisor) entries.push({ category: LEASE_ENTRY_CATEGORY.FLEET_SUPERVISOR, kind: LEASE_ENTRY_KIND.LEASE, scope: `task:${id}`, state: live(supervisor.expiresAt), holder: { actor: supervisor.actor ?? null, supervisorEpoch: supervisor.epoch }, expiresAt: supervisor.expiresAt ?? null, blocks: `another supervisor for ${id}`, remedy: "Stop the other `loop start` or wait for the lease to expire" });
  }
  for (const job of Object.values(fleet?.jobs ?? {}).sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
    if (taskId !== undefined && job.taskId !== taskId) continue;
    if (!REPORTABLE_STATES.includes(job.state)) continue;
    const claim = toClaim.fromJob(job, now);
    const live = claimState(claim.effectiveState) === LEASE_STATE.LIVE;
    entries.push(claimEntry(claim, {
      blocks: `item ${claim.itemId} for other workers`,
      remedy: live ? "Wait for the worker to report" : "The lead reconciles it on its next run",
    }));
  }
  return entries;
}

/** Remove stale/old-corrupt entries from `collectLocalLeases`; returns the
 * removed paths. Live holders, claims, and the state lock are never touched. */
export function clearStaleLeases(entries) {
  const cleared = [];
  for (const entry of entries) {
    if (!entry.clearable || entry.state === LEASE_STATE.LIVE) continue;
    if (entry.kind === LEASE_ENTRY_KIND.GUARD) {
      const observed = readGuard(entry.path);
      const again = observed && !observed.live ? readGuard(entry.path) : null;
      if (again && !again.live && again.token === observed.token) { try { unlinkSync(entry.path); cleared.push(entry.path); } catch (error) { if (error?.code !== "ENOENT") throw error; } }
      continue;
    }
    if (![LEASE_ENTRY_KIND.LEASE, LEASE_ENTRY_KIND.LOCK].includes(entry.kind) || ![LEASE_ENTRY_CATEGORY.DAEMON, LEASE_ENTRY_CATEGORY.TASK, LEASE_ENTRY_CATEGORY.ASSIGNMENT_LOCK, LEASE_ENTRY_CATEGORY.LEGACY].includes(entry.category)) continue;
    if (clearStaleHolder(entry.path, { ttlMs: entry.ttlMs ?? LEASE_TTL_MS })) cleared.push(entry.path);
  }
  return cleared;
}

/** Run the diagnostic. `fleetReader` (optional) returns the `fleet_get` result. */
export async function runLeases({ root: rootInput, taskId, clearStale = false, fleetReader, now = Date.now() } = {}) {
  const root = resolve(rootInput);
  let local = collectLocalLeases(root, { taskId });
  let cleared = [];
  if (clearStale) { cleared = clearStaleLeases(local); local = collectLocalLeases(root, { taskId }); }
  let fleet = null;
  if (fleetReader) {
    try { const current = await fleetReader(); fleet = { revision: current?.revision ?? null, entries: summarizeFleet(current?.fleet, { taskId, now }), error: null }; }
    catch (error) { fleet = { revision: null, entries: [], error: error.message }; }
  }
  return { schemaVersion: LEASES_SCHEMA_VERSION, root, taskId: taskId ?? null, generatedAt: new Date(now).toISOString(), entries: local, fleet, cleared };
}

const VOCABULARY = "lock = short mutex while a file is written · lease = process ownership (daemon, task) · claim = a worker's ownership of an item/paths";

function line(entry) {
  const who = entry.holder
    ? entry.holder.pid !== undefined
      ? `pid ${entry.holder.pid}${entry.holder.host ? ` on ${entry.holder.host}` : ""}${entry.holder.command ? ` (${[entry.holder.command, entry.holder.activity].filter(Boolean).join(", ")})` : entry.holder.activity ? ` (${entry.holder.activity})` : ""}`
      : entry.holder.worker !== undefined
        ? `worker ${entry.holder.worker}${entry.holder.assignmentId ? `, assignment ${entry.holder.assignmentId}` : ""}${entry.holder.jobId ? `, job ${entry.holder.jobId}` : ""}${entry.holder.jobEpoch ? `, job epoch ${entry.holder.jobEpoch}` : ""}`
        : [entry.holder.actor, entry.holder.leadEpoch ? `lead epoch ${entry.holder.leadEpoch}` : null, entry.holder.supervisorEpoch ? `supervisor epoch ${entry.holder.supervisorEpoch}` : null].filter(Boolean).join(", ")
    : "-";
  const rows = [`${entry.state.toUpperCase().padEnd(7)} ${entry.kind} ${entry.scope}  [${entry.category}]`, `  holder:  ${who}`];
  if (entry.heartbeatAt || entry.expiresAt) rows.push(`  timing:  ${entry.heartbeatAt ? `heartbeat ${entry.heartbeatAt}` : ""}${entry.heartbeatAt && entry.expiresAt ? ", " : ""}${entry.expiresAt ? `expires ${entry.expiresAt}` : ""}`);
  if (entry.reason && entry.state !== LEASE_STATE.LIVE) rows.push(`  why:     ${entry.reason}`);
  rows.push(`  blocks:  ${entry.blocks}`);
  if (entry.remedy) rows.push(`  fix:     ${entry.remedy}`);
  if (entry.path) rows.push(`  file:    ${entry.path}`);
  return rows.join("\n");
}

/** Human-readable report. */
export function formatLeases(report) {
  const out = [`Loop leases, locks and claims${report.taskId ? ` for ${report.taskId}` : ""} (${report.root})`, VOCABULARY, ""];
  if (report.cleared.length) out.push(`Cleared ${report.cleared.length} stale file(s):`, ...report.cleared.map((path) => `  - ${path}`), "");
  if (!report.entries.length) out.push("No local holders: nothing is locked.");
  else out.push(...report.entries.map(line).join("\n\n").split("\n"));
  if (report.fleet) {
    out.push("", `Fleet (coordination service${report.fleet.revision !== null ? `, revision ${report.fleet.revision}` : ""}):`);
    if (report.fleet.error) out.push(`  unavailable: ${report.fleet.error}`);
    else if (!report.fleet.entries.length) out.push("  No fleet leases or claims.");
    else out.push(...report.fleet.entries.map(line).join("\n\n").split("\n").map((row) => `  ${row}`));
  }
  const clearable = report.entries.filter((entry) => entry.clearable).length;
  if (clearable && !report.cleared.length) out.push("", `${clearable} stale entr${clearable === 1 ? "y" : "ies"} can be removed with: ${CLEAR_STALE_COMMAND}`);
  return out.join("\n");
}

