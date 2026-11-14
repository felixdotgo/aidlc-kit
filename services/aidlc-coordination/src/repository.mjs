import Database from "better-sqlite3";
import pg from "pg";
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { emptyState, hasCurrentBuildApproval, nextAction, stampLegacyG2Waits, transitionDiagnostics, transitionTask, validateState } from "./lifecycle-core.mjs";
import {
  DATABASE_BACKEND,
  DIAGNOSTIC_LEVEL,
  ENV,
  EVIDENCE_KIND,
  EVIDENCE_RESULT,
  GATE,
  GATE_CHECKPOINT_STATUS,
  NEXT_ACTION,
  PHASE,
  TASK_STATUS,
  TERMINAL_TASK_STATUSES,
} from "./constants/index.mjs";

/** State command types handled by applyCommand and recorded for gate decisions. */
const STATE_COMMAND = Object.freeze({
  REPLACE_STATE: "replaceState",
  UPSERT_TASK: "upsertTask",
  REMOVE_TASK: "removeTask",
  TRANSITION: "transition",
  REPLACE_INDEX: "replaceIndex",
  GATE_APPROVE: "gate_approve",
  GATE_REJECT: "gate_reject",
});
/** Operation names hashed into the idempotency request fingerprint. */
const STATE_OPERATION = Object.freeze({
  APPLY: "apply",
  GATE_SNAPSHOT_PUT: "gate_snapshot_put",
  GATE_APPROVE: "gate_approve",
  GATE_REJECT: "gate_reject",
});
const GATE_REVIEW_TEXT_MAX_CHARS = 20000;
const GATE_SOURCE_MAX_CHARS = 2000;
const GATE_FEEDBACK_MAX_CHARS = 2000;

const emptyIndex = (revision) => ({ schemaVersion: 1, sourceRevision: revision, taskIds: [], updatedAt: new Date().toISOString() });
const parse = (value) => JSON.parse(value);
const encode = (value) => JSON.stringify(value);
const requestHash = (principal, operation, payload) => createHash("sha256").update(JSON.stringify([principal,operation,payload])).digest("hex");
const sqliteRequest = (db, workspace, key, principal, operation, payload) => {
  if (!principal) return;
  const digest=requestHash(principal,operation,payload), row=db.prepare("SELECT digest FROM state_request_fingerprints WHERE workspace=? AND idempotency_key=?").get(workspace,key);
  if (row && row.digest!==digest) throw new Error("idempotency payload or principal mismatch");
  if (!row) { if (db.prepare("SELECT 1 FROM state_idempotency WHERE workspace=? AND idempotency_key=?").get(workspace,key)) throw new Error("legacy idempotency key cannot be reused by authenticated fleet"); db.prepare("INSERT INTO state_request_fingerprints VALUES (?,?,?)").run(workspace,key,digest); }
};
const postgresRequest = async (client,workspace,key,principal,operation,payload) => {
  if (!principal) return;
  const digest=requestHash(principal,operation,payload), row=(await client.query("SELECT digest FROM state_request_fingerprints WHERE workspace=$1 AND idempotency_key=$2",[workspace,key])).rows[0];
  if(row && row.digest!==digest) throw new Error("idempotency payload or principal mismatch");
  if(!row){if((await client.query("SELECT 1 FROM state_idempotency WHERE workspace=$1 AND idempotency_key=$2",[workspace,key])).rowCount) throw new Error("legacy idempotency key cannot be reused by authenticated fleet"); await client.query("INSERT INTO state_request_fingerprints VALUES ($1,$2,$3)",[workspace,key,digest]);}
};
// Rows persisted by a pre-v4 service are the only trusted source of legacy G2 stamps; the stamp
// timestamp reuses task.updatedAt so repeated loads stay byte-identical until a write persists v4.
const upgradeStoredState = (state) => {
  if (Number(state?.schemaVersion) !== 3) return state;
  const next = structuredClone(state);
  next.schemaVersion = 4;
  stampLegacyG2Waits(next);
  return next;
};
const snapshot = (row) => ({ workspace: row.workspace, revision: Number(row.revision), state: upgradeStoredState(parse(row.state)), index: parse(row.task_index), updatedAt: row.updated_at });
const same = (left, right) => isDeepStrictEqual(left, right);
const assertStateIntegrity = (before, after) => {
  for (const [taskId, current] of Object.entries(after.tasks ?? {})) {
    const marker = current?.legacyG2Wait;
    if (marker !== undefined && !same(marker, before.tasks?.[taskId]?.legacyG2Wait)) throw new Error(`Task ${taskId} legacy G2 wait marker is migration-owned and cannot be created or changed by a client`);
  }
  for (const [taskId, previous] of Object.entries(before.tasks ?? {})) {
    const current = after.tasks?.[taskId];
    if (!current) {
      if (previous.status === TASK_STATUS.BLOCKED_ON_USER) throw new Error(`Task ${taskId} cannot be removed while waiting at ${previous.gate}`);
      continue;
    }
    const priorEvidence = Array.isArray(previous.evidence) ? previous.evidence : [];
    const currentEvidence = Array.isArray(current.evidence) ? current.evidence : [];
    if (currentEvidence.length < priorEvidence.length || !same(currentEvidence.slice(0, priorEvidence.length), priorEvidence)) throw new Error(`Task ${taskId} evidence history is append-only`);
    if (previous.status !== TASK_STATUS.BLOCKED_ON_USER) continue;
    const leftWait = current.status !== TASK_STATUS.BLOCKED_ON_USER || current.phase !== previous.phase || current.gate !== previous.gate;
    const withoutVolatile = ({ evidence, updatedAt, status, ...rest }) => rest;
    if (!leftWait) {
      // Readiness-bearing state is frozen while a task waits at a gate; only evidence may be appended.
      if (!same(withoutVolatile(current), withoutVolatile(previous))) throw new Error(`Task ${taskId} is frozen while waiting at ${previous.gate}; only evidence may be appended`);
      continue;
    }
    // Mirrors the local CLI recovery for an invalid wait at the gateless wrap phase; it flips only the status and is not a human approval.
    if (previous.gate === GATE.NONE && previous.phase === PHASE.WRAP && current.status === TASK_STATUS.ACTIVE && current.phase === previous.phase && current.gate === previous.gate) {
      if (!same(withoutVolatile(current), withoutVolatile(previous))) throw new Error(`Task ${taskId} gateless wrap recovery may only return the wait to active`);
      continue;
    }
    const appended = currentEvidence.slice(priorEvidence.length);
    const approved = appended.some((item) => item?.kind === EVIDENCE_KIND.APPROVAL && item.result === EVIDENCE_RESULT.PASS && item.gate === previous.gate && typeof item.source === "string" && Boolean(item.source.trim()));
    const cancelled = appended.some((item) => item?.kind === EVIDENCE_KIND.DIAGNOSTIC && item.result === EVIDENCE_RESULT.PASS && typeof item.source === "string" && Boolean(item.source.trim()) && typeof item.detail === "string" && item.detail.startsWith(`Cancelled gate wait at ${previous.gate}: `));
    const closureExit = (current.status === TASK_STATUS.CLOSED || current.status === TASK_STATUS.SUPERSEDED) && typeof current.closure?.reason === "string" && Boolean(current.closure.reason.trim()) && typeof current.closure?.source === "string" && Boolean(current.closure.source.trim());
    const handoffExit = current.status === TASK_STATUS.PAUSED && typeof current.handoff?.reason === "string" && Boolean(current.handoff.reason.trim()) && typeof current.handoff?.source === "string" && Boolean(current.handoff.source.trim());
    if (!approved && !cancelled && !closureExit && !handoffExit) throw new Error(`Task ${taskId} cannot leave ${previous.gate} without a same-gate approval, audited cancellation, or sourced closure/handoff record`);
  }
};
const mutationResult = (before, state, index, touchedTaskIds = []) => {
  validateState(state);
  if (Number(state.schemaVersion) < 4) { state.schemaVersion = 4; state.archive ??= {}; validateState(state); }
  assertStateIntegrity(before, state);
  for (const taskId of touchedTaskIds) {
    const task = state.tasks?.[taskId];
    if (task?.status === TASK_STATUS.BLOCKED_ON_USER && nextAction(task).classification !== NEXT_ACTION.AWAIT_USER) throw new Error(`Task ${taskId} cannot enter or hold blocked_on_user unless its gate wait is valid and ready`);
  }
  return { state, index, touchedTaskIds };
};
const rejectLeadApprovals = (before, after) => {
  for(const [taskId, task] of Object.entries(after.tasks ?? {})) {
    const prior=before.tasks?.[taskId]?.evidence ?? [];
    const appended=(task.evidence ?? []).slice(prior.length).filter((item)=>item.kind===EVIDENCE_KIND.APPROVAL);
    if(appended.some((item)=>item.result===EVIDENCE_RESULT.PASS)) throw new Error("lead credential cannot record human gate approval");
    if(appended.length && !(appended.length===1 && appended[0].result===EVIDENCE_RESULT.FAIL && appended[0].gate===GATE.G1_REVIEW && before.tasks?.[taskId]?.phase===PHASE.BUILD && before.tasks[taskId].status===TASK_STATUS.PAUSED && before.tasks[taskId].handoff && task.phase===PHASE.PLAN && task.status===TASK_STATUS.ACTIVE)) throw new Error("lead credential cannot record gate approval evidence");
  }
};
const assertLeadTransitions = (before, after) => {
  for(const [taskId, task] of Object.entries(after.tasks ?? {})) {
    const previous=before.tasks?.[taskId];
    if(!previous) { if(task.phase!==PHASE.CLARIFY || task.gate!==GATE.G0_CONFIRM || task.status!==TASK_STATUS.ACTIVE || task.evidence.some((item)=>item.kind===EVIDENCE_KIND.APPROVAL)) throw new Error("new fleet task must start active at G0 without approvals"); continue; }
    if(task.phase===previous.phase) continue;
    if(previous.phase===PHASE.WRAP && task.phase===PHASE.DONE && previous.status===TASK_STATUS.ACTIVE && task.status===TASK_STATUS.DONE && task.gate===GATE.NONE && hasCurrentBuildApproval(previous,GATE.G2_CODEREVIEW) && !transitionDiagnostics(previous,PHASE.DONE).some((item)=>item.level===DIAGNOSTIC_LEVEL.ERROR)) continue;
    if(previous.phase===PHASE.BUILD && task.phase===PHASE.PLAN && previous.status===TASK_STATUS.PAUSED && previous.handoff && task.status===TASK_STATUS.ACTIVE && task.gate===GATE.G1_REVIEW && task.evidence.slice(previous.evidence.length).some((item)=>item.kind===EVIDENCE_KIND.APPROVAL && item.gate===GATE.G1_REVIEW && item.result===EVIDENCE_RESULT.FAIL)) continue;
    throw new Error(`lead credential cannot change phase ${previous.phase} to ${task.phase}; human gate approval is required`);
  }
  for(const [taskId, previous] of Object.entries(before.tasks ?? {})) if(!after.tasks?.[taskId] && !TERMINAL_TASK_STATUSES.includes(previous.status)) throw new Error("active fleet task cannot be removed");
};
const snapshotId = (workspace, taskId, revision, gate, reviewText, integrationCommit) => createHash("sha256").update(JSON.stringify([workspace, taskId, revision, gate, reviewText, integrationCommit ?? null])).digest("hex");
const taskDigest = (task) => createHash("sha256").update(JSON.stringify(task)).digest("hex");
const reviewWithCommit = (gate, reviewText, integrationCommit) => gate === GATE.G2_CODEREVIEW && typeof reviewText === "string" ? `${reviewText.trimEnd()}\n\nIntegration commit: ${integrationCommit}` : reviewText;
const validateGateSnapshot = (current, taskId, gate, reviewText, integrationCommit) => {
  const task = current.state.tasks?.[taskId];
  if (!task || task.gate !== gate || task.status !== TASK_STATUS.BLOCKED_ON_USER || nextAction(task).classification !== NEXT_ACTION.AWAIT_USER) throw new Error("task is not ready at requested gate");
  if (typeof reviewText !== "string" || !reviewText.trim() || reviewText.length > GATE_REVIEW_TEXT_MAX_CHARS) throw new Error("bounded gate review text is required");
  if ((integrationCommit !== undefined && integrationCommit !== null && !/^[a-f0-9]{40}$/.test(integrationCommit)) || (gate === GATE.G2_CODEREVIEW && !/^[a-f0-9]{40}$/.test(integrationCommit ?? ""))) throw new Error("G2 review snapshot requires a 40-character integration commit SHA");
};
const approveSnapshot = (current, snapshot, taskId, source, integrationCommit) => {
  if (typeof source !== "string" || !source.trim() || source.length > GATE_SOURCE_MAX_CHARS) throw new Error("explicit approval source is required");
  if (!snapshot || snapshot.task_id !== taskId || !current.state.tasks?.[taskId] || snapshot.task_digest !== taskDigest(current.state.tasks[taskId])) throw new Error("stale gate snapshot");
  if(snapshot.integration_commit && snapshot.integration_commit!==integrationCommit) throw new Error("reviewed integration commit does not match approval request");
  const task = current.state.tasks?.[taskId];
  if (!task || task.gate !== snapshot.gate || task.status !== TASK_STATUS.BLOCKED_ON_USER || nextAction(task).classification !== NEXT_ACTION.AWAIT_USER) throw new Error("gate is no longer ready");
  const state = structuredClone(current.state);
  state.tasks[taskId].evidence.push({ kind: EVIDENCE_KIND.APPROVAL, gate: snapshot.gate, source, result: EVIDENCE_RESULT.PASS, recordedAt: new Date().toISOString() });
  const target = { [GATE.G0_CONFIRM]: PHASE.PLAN, [GATE.G1_REVIEW]: PHASE.BUILD, [GATE.G2_CODEREVIEW]: PHASE.WRAP }[snapshot.gate];
  if (!target) throw new Error("invalid gate");
  transitionTask(state, taskId, target);
  return mutationResult(current.state, state, current.index, [taskId]);
};
const rejectSnapshot = (current, snapshot, taskId, feedback, snapshotId) => {
  if (typeof feedback !== "string" || !feedback.trim() || feedback.length > GATE_FEEDBACK_MAX_CHARS) throw new Error("bounded feedback text is required");
  if (!snapshot || snapshot.task_id !== taskId || !current.state.tasks?.[taskId] || snapshot.task_digest !== taskDigest(current.state.tasks[taskId])) throw new Error("stale gate snapshot");
  const task = current.state.tasks?.[taskId];
  if (!task || task.gate !== snapshot.gate || task.status !== TASK_STATUS.BLOCKED_ON_USER || nextAction(task).classification !== NEXT_ACTION.AWAIT_USER) throw new Error("gate is no longer ready");
  const state = structuredClone(current.state);
  const recordedAt = new Date().toISOString();
  state.tasks[taskId].evidence.push({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source: `Fleet reviewer: feedback (${snapshotId})`, detail: `Cancelled gate wait at ${snapshot.gate}: ${feedback}`, recordedAt });
  delete state.tasks[taskId].legacyG2Wait;
  state.tasks[taskId].status = TASK_STATUS.ACTIVE;
  state.tasks[taskId].updatedAt = recordedAt;
  return mutationResult(current.state, state, current.index, [taskId]);
};
const verifyFence = (fleet, taskId, epoch, ownerToken, time = Date.now()) => {
  const lead = fleet?.leads?.[taskId];
  if (!lead || !Number.isInteger(epoch) || lead.epoch !== epoch || Date.parse(lead.expiresAt) <= time || (lead.ownerTokenHash && (typeof ownerToken !== "string" || createHash("sha256").update(ownerToken).digest("hex") !== lead.ownerTokenHash))) throw new Error("stale or expired lead epoch");
  const supervisor = fleet?.supervisors?.[taskId];
  if (supervisor && (!lead.supervisorEpoch || lead.supervisorEpoch !== supervisor.epoch || lead.actor !== supervisor.actor || lead.supervisorOwnerTokenHash !== supervisor.ownerTokenHash || Date.parse(supervisor.expiresAt) <= time)) throw new Error("stale or expired supervisor epoch");
};

export class RevisionConflict extends Error {
  constructor(current) { super(`State revision conflict: expected a newer snapshot than ${current.revision}`); this.name = "RevisionConflict"; this.current = current; }
}

const applyCommand = (current, command) => {
  if (!command || typeof command !== "object" || typeof command.type !== "string") throw new Error("state.apply requires a typed command");
  const state = structuredClone(current.state);
  let index = structuredClone(current.index);
  if (command.type === STATE_COMMAND.REPLACE_STATE) {
    if (!command.state || typeof command.state !== "object" || Array.isArray(command.state)) throw new Error("replaceState requires an object state");
    const nextState = structuredClone(command.state);
    return mutationResult(current.state, nextState, index, [...new Set([...Object.keys(current.state.tasks ?? {}), ...Object.keys(nextState.tasks ?? {})])]);
  }
  if (command.type === STATE_COMMAND.UPSERT_TASK) {
    if (typeof command.taskId !== "string" || !command.taskId || !command.task || typeof command.task !== "object" || Array.isArray(command.task)) throw new Error("upsertTask requires taskId and task");
    state.tasks ??= {}; state.tasks[command.taskId] = structuredClone(command.task);
    index = { ...index, taskIds: Object.keys(state.tasks).sort() };
    return mutationResult(current.state, state, index, [command.taskId]);
  }
  if (command.type === STATE_COMMAND.REMOVE_TASK) {
    if (typeof command.taskId !== "string" || !command.taskId) throw new Error("removeTask requires taskId");
    delete state.tasks?.[command.taskId];
    index = { ...index, taskIds: Object.keys(state.tasks ?? {}).sort() };
    return mutationResult(current.state, state, index, [command.taskId]);
  }
  if (command.type === STATE_COMMAND.TRANSITION) {
    if (typeof command.taskId !== "string" || typeof command.target !== "string") throw new Error("transition requires taskId and target");
    transitionTask(state, command.taskId, command.target);
    index = { ...index, taskIds: Object.keys(state.tasks ?? {}).sort() };
    return mutationResult(current.state, state, index, [command.taskId]);
  }
  if (command.type === STATE_COMMAND.REPLACE_INDEX) {
    if (!command.index || typeof command.index !== "object" || Array.isArray(command.index)) throw new Error("replaceIndex requires an object index");
    return mutationResult(current.state, state, structuredClone(command.index));
  }
  throw new Error(`Unsupported state command: ${command.type}`);
};

export class SqliteStateRepository {
  constructor(filename = process.env[ENV.MCP_STATE_SQLITE_PATH] ?? "./data/mcp-state.db") {
    this.db = new Database(filename);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS state_workspaces (
        workspace TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL, task_index TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS state_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, revision INTEGER NOT NULL, idempotency_key TEXT NOT NULL, command TEXT NOT NULL, recorded_at TEXT NOT NULL,
        UNIQUE(workspace, revision)
      );
      CREATE TABLE IF NOT EXISTS state_idempotency (
        workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(workspace, idempotency_key)
      );
      CREATE TABLE IF NOT EXISTS state_request_fingerprints (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(workspace,idempotency_key));
      CREATE TABLE IF NOT EXISTS state_gate_snapshots (
        id TEXT PRIMARY KEY, workspace TEXT NOT NULL, task_id TEXT NOT NULL, gate TEXT NOT NULL, state_revision INTEGER NOT NULL, task_digest TEXT NOT NULL, integration_commit TEXT, review_text TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS state_gate_checkpoints (workspace TEXT NOT NULL, task_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, gate TEXT NOT NULL, task_digest TEXT NOT NULL, state_revision INTEGER NOT NULL, integration_commit TEXT, status TEXT NOT NULL, approval_revision INTEGER, PRIMARY KEY(workspace, task_id));
    `);
    if(!this.db.prepare("PRAGMA table_info(state_gate_checkpoints)").all().some((column)=>column.name==="phase")) this.db.exec("ALTER TABLE state_gate_checkpoints ADD COLUMN phase TEXT");
    if(!this.db.prepare("PRAGMA table_info(state_gate_snapshots)").all().some((column)=>column.name==="task_digest")) this.db.exec("ALTER TABLE state_gate_snapshots ADD COLUMN task_digest TEXT NOT NULL DEFAULT ''");
    if(!this.db.prepare("PRAGMA table_info(state_gate_snapshots)").all().some((column)=>column.name==="integration_commit")) this.db.exec("ALTER TABLE state_gate_snapshots ADD COLUMN integration_commit TEXT");
  }

  #ensure(workspace) {
    const now = new Date().toISOString();
    this.db.prepare("INSERT OR IGNORE INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES (?, 0, ?, ?, ?)")
      .run(workspace, encode(emptyState()), encode(emptyIndex(0)), now);
  }

  async get(workspace) {
    this.#ensure(workspace);
    return snapshot(this.db.prepare("SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = ?").get(workspace));
  }

  async eventsSince(workspace, cursor = 0) {
    this.#ensure(workspace);
    return this.db.prepare("SELECT id, revision, command, recorded_at FROM state_events WHERE workspace = ? AND id > ? ORDER BY id ASC LIMIT 100").all(workspace, cursor)
      .map((row) => ({ cursor: row.id, revision: row.revision, command: parse(row.command), recordedAt: row.recorded_at }));
  }

  async apply(workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new Error("expectedRevision must be a non-negative integer");
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) throw new Error("idempotencyKey is required");
    if (typeof clientProjectRoot !== "string" || !clientProjectRoot.trim() || !isAbsolute(clientProjectRoot)) throw new Error("clientProjectRoot must be an absolute path");
    const actionRoot = resolve(clientProjectRoot);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#ensure(workspace);
      if (leadEpoch !== undefined) {
        const fleetRow=this.db.prepare("SELECT fleet FROM fleet_workspaces WHERE workspace=?").get(workspace);
        verifyFence(fleetRow && parse(fleetRow.fleet),command.taskId,leadEpoch,leadOwnerToken);
        if(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fleet_git_operations'").get() && this.db.prepare("SELECT 1 FROM fleet_git_operations WHERE workspace=? AND task_id=? AND status='pending' LIMIT 1").get(workspace,command.taskId)) throw new Error("pending Git operation requires reconciliation");
      }
      sqliteRequest(this.db,workspace,idempotencyKey,principal,STATE_OPERATION.APPLY,{expectedRevision,command,clientProjectRoot,leadEpoch,leadOwnerToken});
      const stored = this.db.prepare("SELECT response FROM state_idempotency WHERE workspace = ? AND idempotency_key = ?").get(workspace, idempotencyKey);
      if (stored) { this.db.exec("COMMIT"); return parse(stored.response); }
      const current = snapshot(this.db.prepare("SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = ?").get(workspace));
      if (current.revision !== expectedRevision) throw new RevisionConflict(current);
      const next = applyCommand(current, command);
      if(leadEpoch!==undefined) { rejectLeadApprovals(current.state,next.state); assertLeadTransitions(current.state,next.state); }
      const revision = current.revision + 1; const updatedAt = new Date().toISOString();
      next.index = { ...next.index, sourceRevision: revision, updatedAt };
      const nextActions = Object.fromEntries(next.touchedTaskIds.flatMap((taskId) => next.state.tasks?.[taskId] ? [[taskId, nextAction(next.state.tasks[taskId], actionRoot)]] : []));
      const response = { workspace, revision, state: next.state, index: next.index, nextActions, updatedAt };
      this.db.prepare("UPDATE state_workspaces SET revision = ?, state = ?, task_index = ?, updated_at = ? WHERE workspace = ?")
        .run(revision, encode(next.state), encode(next.index), updatedAt, workspace);
      if (leadEpoch !== undefined) {
        const fleet = parse(this.db.prepare("SELECT fleet FROM fleet_workspaces WHERE workspace=?").get(workspace).fleet);
        const checkpointId = fleet.leads?.[command.taskId]?.checkpointSnapshotId;
        if (checkpointId) {
          const changed = this.db.prepare("UPDATE state_gate_checkpoints SET status='consumed' WHERE workspace=? AND task_id=? AND snapshot_id=? AND status='approved'").run(workspace,command.taskId,checkpointId);
          if (!changed.changes) { const cp=this.db.prepare("SELECT snapshot_id,status FROM state_gate_checkpoints WHERE workspace=? AND task_id=?").get(workspace,command.taskId); if (!cp || cp.snapshot_id !== checkpointId || cp.status !== GATE_CHECKPOINT_STATUS.CONSUMED) throw new Error("checkpoint changed before fenced side effect"); }
        }
      }
      this.db.prepare("INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES (?, ?, ?, ?, ?)")
        .run(workspace, revision, idempotencyKey, encode(command), updatedAt);
      this.db.prepare("INSERT INTO state_idempotency (workspace, idempotency_key, response) VALUES (?, ?, ?)")
        .run(workspace, idempotencyKey, encode(response));
      this.db.exec("COMMIT"); return response;
    } catch (error) { try { this.db.exec("ROLLBACK"); } catch {} throw error; }
  }

  async gateInbox(workspace) {
    const current = await this.get(workspace);
    return this.db.prepare("SELECT id,task_id AS taskId,gate,state_revision AS stateRevision,task_digest AS taskDigest,integration_commit AS integrationCommit,review_text AS reviewText,created_at AS createdAt FROM state_gate_snapshots WHERE workspace=? ORDER BY created_at DESC,id DESC LIMIT 100").all(workspace).filter((item) => current.state.tasks[item.taskId]?.status === TASK_STATUS.BLOCKED_ON_USER && item.taskDigest === taskDigest(current.state.tasks[item.taskId])).map((item)=>({...item,currentRevision:current.revision}));
  }

  async putGateSnapshot(workspace, expectedRevision, idempotencyKey, taskId, gate, reviewText, leadEpoch, integrationCommit, leadOwnerToken, checkpoint = false, principal) {
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) throw new Error("idempotencyKey is required");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#ensure(workspace);
      if (leadEpoch !== undefined) { const fleetRow=this.db.prepare("SELECT fleet FROM fleet_workspaces WHERE workspace=?").get(workspace); verifyFence(fleetRow && parse(fleetRow.fleet),taskId,leadEpoch,leadOwnerToken); }
      sqliteRequest(this.db,workspace,idempotencyKey,principal,STATE_OPERATION.GATE_SNAPSHOT_PUT,{expectedRevision,taskId,gate,reviewText,leadEpoch,integrationCommit,leadOwnerToken,checkpoint});
      const cached=this.db.prepare("SELECT response FROM state_idempotency WHERE workspace=? AND idempotency_key=?").get(workspace,idempotencyKey);
      if(cached){this.db.exec("COMMIT");return parse(cached.response);}
      const current=snapshot(this.db.prepare("SELECT * FROM state_workspaces WHERE workspace=?").get(workspace));
      if(current.revision!==expectedRevision) throw new RevisionConflict(current);
      if (checkpoint) { const prior=this.db.prepare("SELECT status FROM state_gate_checkpoints WHERE workspace=? AND task_id=?").get(workspace,taskId); if (prior?.status === GATE_CHECKPOINT_STATUS.APPROVED) throw new Error("approved checkpoint must be reconciled before replacement"); }
      const boundReviewText=reviewWithCommit(gate,reviewText,integrationCommit);
      validateGateSnapshot(current,taskId,gate,boundReviewText,integrationCommit);
      const item={ id:snapshotId(workspace,taskId,current.revision,gate,boundReviewText,integrationCommit), workspace,taskId,gate,stateRevision:current.revision,taskDigest:taskDigest(current.state.tasks[taskId]),integrationCommit:integrationCommit??null,reviewText:boundReviewText,createdAt:new Date().toISOString() };
      this.db.prepare("INSERT OR IGNORE INTO state_gate_snapshots VALUES (?,?,?,?,?,?,?,?,?)").run(item.id,workspace,taskId,gate,current.revision,item.taskDigest,item.integrationCommit,boundReviewText,item.createdAt);
      item.createdAt=this.db.prepare("SELECT created_at FROM state_gate_snapshots WHERE id=?").get(item.id).created_at;
      if (checkpoint) this.db.prepare("INSERT INTO state_gate_checkpoints (workspace,task_id,snapshot_id,gate,task_digest,state_revision,integration_commit,status,approval_revision,phase) VALUES (?,?,?,?,?,?,?,'pending',NULL,?) ON CONFLICT(workspace,task_id) DO UPDATE SET snapshot_id=excluded.snapshot_id,gate=excluded.gate,task_digest=excluded.task_digest,state_revision=excluded.state_revision,integration_commit=excluded.integration_commit,status='pending',approval_revision=NULL,phase=excluded.phase").run(workspace,taskId,item.id,gate,item.taskDigest,current.revision,item.integrationCommit,current.state.tasks[taskId].phase);
      this.db.prepare("INSERT INTO state_idempotency VALUES (?,?,?)").run(workspace,idempotencyKey,encode(item));
      this.db.exec("COMMIT"); return item;
    } catch(error){try{this.db.exec("ROLLBACK");}catch{} throw error;}
  }

  async gateCheckpoint(workspace, taskId) { return this.db.prepare("SELECT snapshot_id AS snapshotId, gate, phase, task_digest AS taskDigest, state_revision AS stateRevision, integration_commit AS integrationCommit, status, approval_revision AS approvalRevision FROM state_gate_checkpoints WHERE workspace=? AND task_id=?").get(workspace,taskId) ?? null; }

  async approveGate(workspace,expectedRevision,idempotencyKey,taskId,gateSnapshotId,source,clientProjectRoot,integrationCommit,principal) {
    if(typeof idempotencyKey!=="string"||!idempotencyKey.trim()||typeof clientProjectRoot!=="string"||!isAbsolute(clientProjectRoot)) throw new Error("invalid approval precondition");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#ensure(workspace);
      sqliteRequest(this.db,workspace,idempotencyKey,principal,STATE_OPERATION.GATE_APPROVE,{expectedRevision,taskId,gateSnapshotId,source,clientProjectRoot,integrationCommit});
      const cached=this.db.prepare("SELECT response FROM state_idempotency WHERE workspace=? AND idempotency_key=?").get(workspace,idempotencyKey);
      if(cached){this.db.exec("COMMIT");return parse(cached.response);}
      const current=snapshot(this.db.prepare("SELECT * FROM state_workspaces WHERE workspace=?").get(workspace));
      if(current.revision!==expectedRevision) throw new RevisionConflict(current);
      const gateSnapshot=this.db.prepare("SELECT * FROM state_gate_snapshots WHERE workspace=? AND id=?").get(workspace,gateSnapshotId);
      const checkpointRow=this.db.prepare("SELECT * FROM state_gate_checkpoints WHERE workspace=? AND task_id=?").get(workspace,taskId);
      const fleetRow=this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fleet_workspaces'").get() ? this.db.prepare("SELECT fleet FROM fleet_workspaces WHERE workspace=?").get(workspace) : null;
      const managed=fleetRow && parse(fleetRow.fleet)?.supervisors?.[taskId];
      if (managed && (!checkpointRow || checkpointRow.status !== GATE_CHECKPOINT_STATUS.PENDING || checkpointRow.snapshot_id !== gateSnapshotId)) throw new Error("supervised approval requires matching pending checkpoint");
      if (checkpointRow?.status === GATE_CHECKPOINT_STATUS.PENDING && checkpointRow.snapshot_id !== gateSnapshotId) throw new Error("gate checkpoint does not match snapshot");
      const next=approveSnapshot(current,gateSnapshot,taskId,source,integrationCommit); const revision=current.revision+1; const updatedAt=new Date().toISOString(); next.index={...next.index,sourceRevision:revision,updatedAt};
      const response={workspace,revision,state:next.state,index:next.index,nextActions:{[taskId]:nextAction(next.state.tasks[taskId],resolve(clientProjectRoot))},updatedAt};
      this.db.prepare("UPDATE state_workspaces SET revision=?,state=?,task_index=?,updated_at=? WHERE workspace=?").run(revision,encode(next.state),encode(next.index),updatedAt,workspace);
      this.db.prepare("UPDATE state_gate_checkpoints SET status='approved',approval_revision=? WHERE workspace=? AND task_id=? AND snapshot_id=? AND status='pending'").run(revision,workspace,taskId,gateSnapshotId);
      this.db.prepare("INSERT INTO state_events (workspace,revision,idempotency_key,command,recorded_at) VALUES (?,?,?,?,?)").run(workspace,revision,idempotencyKey,encode({type:STATE_COMMAND.GATE_APPROVE,taskId,snapshotId:gateSnapshotId,integrationCommit:integrationCommit??null}),updatedAt);
      this.db.prepare("INSERT INTO state_idempotency VALUES (?,?,?)").run(workspace,idempotencyKey,encode(response));
      this.db.exec("COMMIT");return response;
    } catch(error){try{this.db.exec("ROLLBACK");}catch{} throw error;}
  }

  async rejectGate(workspace,expectedRevision,idempotencyKey,taskId,gateSnapshotId,feedback,clientProjectRoot,principal) {
    if(typeof idempotencyKey!=="string"||!idempotencyKey.trim()||typeof clientProjectRoot!=="string"||!isAbsolute(clientProjectRoot)) throw new Error("invalid rejection precondition");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.#ensure(workspace);
      sqliteRequest(this.db,workspace,idempotencyKey,principal,STATE_OPERATION.GATE_REJECT,{expectedRevision,taskId,gateSnapshotId,feedback,clientProjectRoot});
      const cached=this.db.prepare("SELECT response FROM state_idempotency WHERE workspace=? AND idempotency_key=?").get(workspace,idempotencyKey);
      if(cached){this.db.exec("COMMIT");return parse(cached.response);}
      const current=snapshot(this.db.prepare("SELECT * FROM state_workspaces WHERE workspace=?").get(workspace));
      if(current.revision!==expectedRevision) throw new RevisionConflict(current);
      const gateSnapshot=this.db.prepare("SELECT * FROM state_gate_snapshots WHERE workspace=? AND id=?").get(workspace,gateSnapshotId);
      const checkpointRow=this.db.prepare("SELECT * FROM state_gate_checkpoints WHERE workspace=? AND task_id=?").get(workspace,taskId);
      const fleetRow=this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fleet_workspaces'").get() ? this.db.prepare("SELECT fleet FROM fleet_workspaces WHERE workspace=?").get(workspace) : null;
      const managed=fleetRow && parse(fleetRow.fleet)?.supervisors?.[taskId];
      if (managed && (!checkpointRow || checkpointRow.status !== GATE_CHECKPOINT_STATUS.PENDING || checkpointRow.snapshot_id !== gateSnapshotId)) throw new Error("supervised rejection requires matching pending checkpoint");
      if (checkpointRow?.status === GATE_CHECKPOINT_STATUS.PENDING && checkpointRow.snapshot_id !== gateSnapshotId) throw new Error("gate checkpoint does not match snapshot");
      const next=rejectSnapshot(current,gateSnapshot,taskId,feedback,gateSnapshotId); const revision=current.revision+1; const updatedAt=new Date().toISOString(); next.index={...next.index,sourceRevision:revision,updatedAt};
      const response={workspace,revision,state:next.state,index:next.index,nextActions:{[taskId]:nextAction(next.state.tasks[taskId],resolve(clientProjectRoot))},updatedAt};
      this.db.prepare("UPDATE state_workspaces SET revision=?,state=?,task_index=?,updated_at=? WHERE workspace=?").run(revision,encode(next.state),encode(next.index),updatedAt,workspace);
      this.db.prepare("UPDATE state_gate_checkpoints SET status='rejected' WHERE workspace=? AND task_id=? AND snapshot_id=? AND status='pending'").run(workspace,taskId,gateSnapshotId);
      this.db.prepare("INSERT INTO state_events (workspace,revision,idempotency_key,command,recorded_at) VALUES (?,?,?,?,?)").run(workspace,revision,idempotencyKey,encode({type:STATE_COMMAND.GATE_REJECT,taskId,snapshotId:gateSnapshotId}),updatedAt);
      this.db.prepare("INSERT INTO state_idempotency VALUES (?,?,?)").run(workspace,idempotencyKey,encode(response));
      this.db.exec("COMMIT");return response;
    } catch(error){try{this.db.exec("ROLLBACK");}catch{} throw error;}
  }

  close() { this.db.close(); }
}

export class PostgresStateRepository {
  constructor(connectionString = process.env[ENV.MCP_STATE_POSTGRES_URL]) { if (!connectionString) throw new Error("MCP_STATE_POSTGRES_URL is required for PostgreSQL"); this.pool = new pg.Pool({ connectionString }); }
  async #init(client) {
    await client.query(`CREATE TABLE IF NOT EXISTS state_workspaces (workspace TEXT PRIMARY KEY, revision BIGINT NOT NULL, state JSONB NOT NULL, task_index JSONB NOT NULL, updated_at TEXT NOT NULL)`);
    await client.query(`CREATE TABLE IF NOT EXISTS state_events (id BIGSERIAL PRIMARY KEY, workspace TEXT NOT NULL, revision BIGINT NOT NULL, idempotency_key TEXT NOT NULL, command JSONB NOT NULL, recorded_at TEXT NOT NULL, UNIQUE(workspace, revision))`);
    await client.query(`CREATE TABLE IF NOT EXISTS state_idempotency (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, response JSONB NOT NULL, PRIMARY KEY(workspace, idempotency_key))`);
    await client.query(`CREATE TABLE IF NOT EXISTS state_request_fingerprints (workspace TEXT NOT NULL, idempotency_key TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(workspace,idempotency_key))`);
    await client.query(`CREATE TABLE IF NOT EXISTS state_gate_snapshots (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, task_id TEXT NOT NULL, gate TEXT NOT NULL, state_revision BIGINT NOT NULL, task_digest TEXT NOT NULL, integration_commit TEXT, review_text TEXT NOT NULL, created_at TEXT NOT NULL)`);
    await client.query(`CREATE TABLE IF NOT EXISTS state_gate_checkpoints (workspace TEXT NOT NULL, task_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, gate TEXT NOT NULL, task_digest TEXT NOT NULL, state_revision BIGINT NOT NULL, integration_commit TEXT, status TEXT NOT NULL, approval_revision BIGINT, PRIMARY KEY(workspace, task_id))`);
    await client.query(`ALTER TABLE state_gate_checkpoints ADD COLUMN IF NOT EXISTS phase TEXT`);
    await client.query(`ALTER TABLE state_gate_snapshots ADD COLUMN IF NOT EXISTS task_digest TEXT NOT NULL DEFAULT ''`);
    await client.query(`ALTER TABLE state_gate_snapshots ADD COLUMN IF NOT EXISTS integration_commit TEXT`);
  }
  async get(workspace) {
    const client = await this.pool.connect();
    try { await this.#init(client); await client.query("INSERT INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES ($1, 0, $2, $3, $4) ON CONFLICT DO NOTHING", [workspace, emptyState(), emptyIndex(0), new Date().toISOString()]); const row = (await client.query("SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = $1", [workspace])).rows[0]; return { ...row, revision: Number(row.revision), state: upgradeStoredState(row.state), index: row.task_index }; } finally { client.release(); }
  }
  async eventsSince(workspace, cursor = 0) { const client = await this.pool.connect(); try { await this.#init(client); return (await client.query("SELECT id, revision, command, recorded_at FROM state_events WHERE workspace = $1 AND id > $2 ORDER BY id ASC LIMIT 100", [workspace, cursor])).rows.map((row) => ({ cursor: Number(row.id), revision: Number(row.revision), command: row.command, recordedAt: row.recorded_at })); } finally { client.release(); } }
  async apply(workspace, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, principal) {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new Error("expectedRevision must be a non-negative integer");
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) throw new Error("idempotencyKey is required");
    if (typeof clientProjectRoot !== "string" || !clientProjectRoot.trim() || !isAbsolute(clientProjectRoot)) throw new Error("clientProjectRoot must be an absolute path");
    const actionRoot = resolve(clientProjectRoot);
    const client = await this.pool.connect();
    try {
      await this.#init(client); await client.query("BEGIN");
      if (leadEpoch !== undefined) { const fleetRow=(await client.query("SELECT fleet FROM fleet_workspaces WHERE workspace=$1 FOR UPDATE",[workspace])).rows[0]; verifyFence(fleetRow?.fleet,command.taskId,leadEpoch,leadOwnerToken,Number((await client.query("SELECT extract(epoch from clock_timestamp()) * 1000 AS ms")).rows[0].ms)); if((await client.query("SELECT to_regclass('fleet_git_operations') AS name")).rows[0].name && (await client.query("SELECT 1 FROM fleet_git_operations WHERE workspace=$1 AND task_id=$2 AND status='pending' LIMIT 1",[workspace,command.taskId])).rowCount) throw new Error("pending Git operation requires reconciliation"); }
      await client.query("INSERT INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES ($1, 0, $2, $3, $4) ON CONFLICT DO NOTHING", [workspace, emptyState(), emptyIndex(0), new Date().toISOString()]);
      const row = (await client.query("SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces WHERE workspace = $1 FOR UPDATE", [workspace])).rows[0]; const current = { workspace: row.workspace, revision: Number(row.revision), state: upgradeStoredState(row.state), index: row.task_index, updatedAt: row.updated_at };
      await postgresRequest(client,workspace,idempotencyKey,principal,STATE_OPERATION.APPLY,{expectedRevision,command,clientProjectRoot,leadEpoch,leadOwnerToken});
      const stored = (await client.query("SELECT response FROM state_idempotency WHERE workspace = $1 AND idempotency_key = $2", [workspace, idempotencyKey])).rows[0]; if (stored) { await client.query("COMMIT"); return stored.response; }
      if (current.revision !== expectedRevision) throw new RevisionConflict(current);
      const next = applyCommand(current, command); const revision = current.revision + 1; const updatedAt = new Date().toISOString(); next.index = { ...next.index, sourceRevision: revision, updatedAt }; const nextActions = Object.fromEntries(next.touchedTaskIds.flatMap((taskId) => next.state.tasks?.[taskId] ? [[taskId, nextAction(next.state.tasks[taskId], actionRoot)]] : [])); const response = { workspace, revision, state: next.state, index: next.index, nextActions, updatedAt };
      if(leadEpoch!==undefined) { rejectLeadApprovals(current.state,next.state); assertLeadTransitions(current.state,next.state); }
      await client.query("UPDATE state_workspaces SET revision = $1, state = $2, task_index = $3, updated_at = $4 WHERE workspace = $5", [revision, next.state, next.index, updatedAt, workspace]);
      if (leadEpoch !== undefined) {
        const fleetRow=(await client.query("SELECT fleet FROM fleet_workspaces WHERE workspace=$1",[workspace])).rows[0];
        const checkpointId=fleetRow?.fleet?.leads?.[command.taskId]?.checkpointSnapshotId;
        if (checkpointId) {
          const changed=await client.query("UPDATE state_gate_checkpoints SET status='consumed' WHERE workspace=$1 AND task_id=$2 AND snapshot_id=$3 AND status='approved'",[workspace,command.taskId,checkpointId]);
          if (!changed.rowCount) { const cp=(await client.query("SELECT snapshot_id,status FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2",[workspace,command.taskId])).rows[0]; if (!cp || cp.snapshot_id!==checkpointId || cp.status!==GATE_CHECKPOINT_STATUS.CONSUMED) throw new Error("checkpoint changed before fenced side effect"); }
        }
      }
      await client.query("INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES ($1, $2, $3, $4, $5)", [workspace, revision, idempotencyKey, command, updatedAt]);
      await client.query("INSERT INTO state_idempotency (workspace, idempotency_key, response) VALUES ($1, $2, $3)", [workspace, idempotencyKey, response]); await client.query("COMMIT"); return response;
    } catch (error) { try { await client.query("ROLLBACK"); } catch {} throw error; } finally { client.release(); }
  }
  async gateInbox(workspace) { const current=await this.get(workspace); const c=await this.pool.connect(); try { await this.#init(c); return (await c.query("SELECT id,task_id AS \"taskId\",gate,state_revision AS \"stateRevision\",task_digest AS \"taskDigest\",integration_commit AS \"integrationCommit\",review_text AS \"reviewText\",created_at AS \"createdAt\" FROM state_gate_snapshots WHERE workspace=$1 ORDER BY created_at DESC,id DESC LIMIT 100",[workspace])).rows.filter((item)=>current.state.tasks[item.taskId]?.status===TASK_STATUS.BLOCKED_ON_USER&&item.taskDigest===taskDigest(current.state.tasks[item.taskId])).map((item)=>({...item,currentRevision:current.revision})); } finally { c.release(); } }
  async putGateSnapshot(workspace,expectedRevision,idempotencyKey,taskId,gate,reviewText,leadEpoch,integrationCommit,leadOwnerToken,checkpoint=false,principal) { if(typeof idempotencyKey!=="string"||!idempotencyKey.trim()) throw new Error("idempotencyKey is required"); const c=await this.pool.connect(); try { await this.#init(c); await c.query("BEGIN"); if(leadEpoch!==undefined){const fleetRow=(await c.query("SELECT fleet FROM fleet_workspaces WHERE workspace=$1 FOR UPDATE",[workspace])).rows[0];verifyFence(fleetRow?.fleet,taskId,leadEpoch,leadOwnerToken,Number((await c.query("SELECT extract(epoch from clock_timestamp()) * 1000 AS ms")).rows[0].ms));} await c.query("INSERT INTO state_workspaces VALUES ($1,0,$2,$3,$4) ON CONFLICT DO NOTHING",[workspace,emptyState(),emptyIndex(0),new Date().toISOString()]); const row=(await c.query("SELECT * FROM state_workspaces WHERE workspace=$1 FOR UPDATE",[workspace])).rows[0]; await postgresRequest(c,workspace,idempotencyKey,principal,STATE_OPERATION.GATE_SNAPSHOT_PUT,{expectedRevision,taskId,gate,reviewText,leadEpoch,integrationCommit,leadOwnerToken,checkpoint}); const cached=(await c.query("SELECT response FROM state_idempotency WHERE workspace=$1 AND idempotency_key=$2",[workspace,idempotencyKey])).rows[0]; if(cached){await c.query("COMMIT");return cached.response;} const current={workspace,revision:Number(row.revision),state:upgradeStoredState(row.state),index:row.task_index,updatedAt:row.updated_at}; if(current.revision!==expectedRevision) throw new RevisionConflict(current); if(checkpoint){const prior=(await c.query("SELECT status FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2 FOR UPDATE",[workspace,taskId])).rows[0];if(prior?.status===GATE_CHECKPOINT_STATUS.APPROVED) throw new Error("approved checkpoint must be reconciled before replacement");} const boundReviewText=reviewWithCommit(gate,reviewText,integrationCommit); validateGateSnapshot(current,taskId,gate,boundReviewText,integrationCommit); const item={id:snapshotId(workspace,taskId,current.revision,gate,boundReviewText,integrationCommit),workspace,taskId,gate,stateRevision:current.revision,taskDigest:taskDigest(current.state.tasks[taskId]),integrationCommit:integrationCommit??null,reviewText:boundReviewText,createdAt:new Date().toISOString()}; await c.query("INSERT INTO state_gate_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING",[item.id,workspace,taskId,gate,current.revision,item.taskDigest,item.integrationCommit,boundReviewText,item.createdAt]); item.createdAt=(await c.query("SELECT created_at FROM state_gate_snapshots WHERE id=$1",[item.id])).rows[0].created_at; if(checkpoint) await c.query("INSERT INTO state_gate_checkpoints (workspace,task_id,snapshot_id,gate,task_digest,state_revision,integration_commit,status,approval_revision,phase) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',NULL,$8) ON CONFLICT(workspace,task_id) DO UPDATE SET snapshot_id=excluded.snapshot_id,gate=excluded.gate,task_digest=excluded.task_digest,state_revision=excluded.state_revision,integration_commit=excluded.integration_commit,status='pending',approval_revision=NULL,phase=excluded.phase",[workspace,taskId,item.id,gate,item.taskDigest,current.revision,item.integrationCommit,current.state.tasks[taskId].phase]); await c.query("INSERT INTO state_idempotency VALUES ($1,$2,$3)",[workspace,idempotencyKey,item]); await c.query("COMMIT");return item; } catch(error){try{await c.query("ROLLBACK");}catch{} throw error;} finally{c.release();} }
  async gateCheckpoint(workspace,taskId) { const c=await this.pool.connect(); try { await this.#init(c); const row=(await c.query("SELECT snapshot_id AS \"snapshotId\",gate,phase,task_digest AS \"taskDigest\",state_revision AS \"stateRevision\",integration_commit AS \"integrationCommit\",status,approval_revision AS \"approvalRevision\" FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2",[workspace,taskId])).rows[0]; return row ? {...row,stateRevision:Number(row.stateRevision),approvalRevision:row.approvalRevision===null?null:Number(row.approvalRevision)} : null; } finally { c.release(); } }
  async approveGate(workspace,expectedRevision,idempotencyKey,taskId,gateSnapshotId,source,clientProjectRoot,integrationCommit,principal) { if(typeof idempotencyKey!=="string"||!idempotencyKey.trim()||typeof clientProjectRoot!=="string"||!isAbsolute(clientProjectRoot)) throw new Error("invalid approval precondition"); const c=await this.pool.connect(); try { await this.#init(c); await c.query("BEGIN"); const fleetTable=(await c.query("SELECT to_regclass('fleet_workspaces') AS name")).rows[0].name; const fleetRow=fleetTable ? (await c.query("SELECT fleet FROM fleet_workspaces WHERE workspace=$1 FOR UPDATE",[workspace])).rows[0] : null; await c.query("INSERT INTO state_workspaces VALUES ($1,0,$2,$3,$4) ON CONFLICT DO NOTHING",[workspace,emptyState(),emptyIndex(0),new Date().toISOString()]); const row=(await c.query("SELECT * FROM state_workspaces WHERE workspace=$1 FOR UPDATE",[workspace])).rows[0]; await postgresRequest(c,workspace,idempotencyKey,principal,STATE_OPERATION.GATE_APPROVE,{expectedRevision,taskId,gateSnapshotId,source,clientProjectRoot,integrationCommit}); const cached=(await c.query("SELECT response FROM state_idempotency WHERE workspace=$1 AND idempotency_key=$2",[workspace,idempotencyKey])).rows[0]; if(cached){await c.query("COMMIT");return cached.response;} const current={workspace,revision:Number(row.revision),state:upgradeStoredState(row.state),index:row.task_index,updatedAt:row.updated_at}; if(current.revision!==expectedRevision) throw new RevisionConflict(current); const gateSnapshot=(await c.query("SELECT * FROM state_gate_snapshots WHERE workspace=$1 AND id=$2",[workspace,gateSnapshotId])).rows[0]; const checkpointRow=(await c.query("SELECT * FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2 FOR UPDATE",[workspace,taskId])).rows[0]; if(fleetRow?.fleet?.supervisors?.[taskId] && (!checkpointRow || checkpointRow.status!==GATE_CHECKPOINT_STATUS.PENDING || checkpointRow.snapshot_id!==gateSnapshotId)) throw new Error("supervised approval requires matching pending checkpoint"); if(checkpointRow?.status===GATE_CHECKPOINT_STATUS.PENDING && checkpointRow.snapshot_id!==gateSnapshotId) throw new Error("gate checkpoint does not match snapshot"); const next=approveSnapshot(current,gateSnapshot,taskId,source,integrationCommit); const revision=current.revision+1; const updatedAt=new Date().toISOString(); next.index={...next.index,sourceRevision:revision,updatedAt}; const response={workspace,revision,state:next.state,index:next.index,nextActions:{[taskId]:nextAction(next.state.tasks[taskId],resolve(clientProjectRoot))},updatedAt}; await c.query("UPDATE state_workspaces SET revision=$1,state=$2,task_index=$3,updated_at=$4 WHERE workspace=$5",[revision,next.state,next.index,updatedAt,workspace]); await c.query("UPDATE state_gate_checkpoints SET status='approved',approval_revision=$1 WHERE workspace=$2 AND task_id=$3 AND snapshot_id=$4 AND status='pending'",[revision,workspace,taskId,gateSnapshotId]); await c.query("INSERT INTO state_events (workspace,revision,idempotency_key,command,recorded_at) VALUES ($1,$2,$3,$4,$5)",[workspace,revision,idempotencyKey,{type:STATE_COMMAND.GATE_APPROVE,taskId,snapshotId:gateSnapshotId,integrationCommit:integrationCommit??null},updatedAt]); await c.query("INSERT INTO state_idempotency VALUES ($1,$2,$3)",[workspace,idempotencyKey,response]); await c.query("COMMIT");return response; } catch(error){try{await c.query("ROLLBACK");}catch{} throw error;} finally{c.release();} }
  async rejectGate(workspace,expectedRevision,idempotencyKey,taskId,gateSnapshotId,feedback,clientProjectRoot,principal) {
    if(typeof idempotencyKey!=="string"||!idempotencyKey.trim()||typeof clientProjectRoot!=="string"||!isAbsolute(clientProjectRoot)) throw new Error("invalid rejection precondition");
    const c=await this.pool.connect();
    try {
      await this.#init(c); await c.query("BEGIN");
      const fleetTable=(await c.query("SELECT to_regclass('fleet_workspaces') AS name")).rows[0].name;
      const fleetRow=fleetTable ? (await c.query("SELECT fleet FROM fleet_workspaces WHERE workspace=$1 FOR UPDATE",[workspace])).rows[0] : null;
      await c.query("INSERT INTO state_workspaces VALUES ($1,0,$2,$3,$4) ON CONFLICT DO NOTHING",[workspace,emptyState(),emptyIndex(0),new Date().toISOString()]);
      const row=(await c.query("SELECT * FROM state_workspaces WHERE workspace=$1 FOR UPDATE",[workspace])).rows[0];
      await postgresRequest(c,workspace,idempotencyKey,principal,STATE_OPERATION.GATE_REJECT,{expectedRevision,taskId,gateSnapshotId,feedback,clientProjectRoot});
      const cached=(await c.query("SELECT response FROM state_idempotency WHERE workspace=$1 AND idempotency_key=$2",[workspace,idempotencyKey])).rows[0];
      if(cached){await c.query("COMMIT");return cached.response;}
      const current={workspace,revision:Number(row.revision),state:upgradeStoredState(row.state),index:row.task_index,updatedAt:row.updated_at};
      if(current.revision!==expectedRevision) throw new RevisionConflict(current);
      const gateSnapshot=(await c.query("SELECT * FROM state_gate_snapshots WHERE workspace=$1 AND id=$2",[workspace,gateSnapshotId])).rows[0];
      const checkpointRow=(await c.query("SELECT * FROM state_gate_checkpoints WHERE workspace=$1 AND task_id=$2 FOR UPDATE",[workspace,taskId])).rows[0];
      if(fleetRow?.fleet?.supervisors?.[taskId] && (!checkpointRow || checkpointRow.status!==GATE_CHECKPOINT_STATUS.PENDING || checkpointRow.snapshot_id!==gateSnapshotId)) throw new Error("supervised rejection requires matching pending checkpoint");
      if(checkpointRow?.status===GATE_CHECKPOINT_STATUS.PENDING && checkpointRow.snapshot_id!==gateSnapshotId) throw new Error("gate checkpoint does not match snapshot");
      const next=rejectSnapshot(current,gateSnapshot,taskId,feedback,gateSnapshotId); const revision=current.revision+1; const updatedAt=new Date().toISOString(); next.index={...next.index,sourceRevision:revision,updatedAt};
      const response={workspace,revision,state:next.state,index:next.index,nextActions:{[taskId]:nextAction(next.state.tasks[taskId],resolve(clientProjectRoot))},updatedAt};
      await c.query("UPDATE state_workspaces SET revision=$1,state=$2,task_index=$3,updated_at=$4 WHERE workspace=$5",[revision,next.state,next.index,updatedAt,workspace]);
      await c.query("UPDATE state_gate_checkpoints SET status='rejected' WHERE workspace=$1 AND task_id=$2 AND snapshot_id=$3 AND status='pending'",[workspace,taskId,gateSnapshotId]);
      await c.query("INSERT INTO state_events (workspace,revision,idempotency_key,command,recorded_at) VALUES ($1,$2,$3,$4,$5)",[workspace,revision,idempotencyKey,{type:STATE_COMMAND.GATE_REJECT,taskId,snapshotId:gateSnapshotId},updatedAt]);
      await c.query("INSERT INTO state_idempotency (workspace,idempotency_key,response) VALUES ($1,$2,$3)",[workspace,idempotencyKey,response]);
      await c.query("COMMIT"); return response;
    } catch(error) { try { await c.query("ROLLBACK"); } catch {} throw error; } finally { c.release(); }
  }
  async close() { await this.pool.end(); }
}

export const createRepository = () => process.env[ENV.MCP_STATE_DATABASE] === DATABASE_BACKEND.POSTGRES ? new PostgresStateRepository() : new SqliteStateRepository();
