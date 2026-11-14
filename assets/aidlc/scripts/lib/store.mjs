import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { assertNoSymlinkPath, safeResolvedPath, writeAtomic } from "./fs-safe.mjs";
import { sha256 } from "./util.mjs";
import { dbHasState, loadArchiveFromDb, loadStateFromDb, openStateDb, saveArchiveToDb, saveStateToDb, setDbMeta, sqliteDbPath } from "./store-sqlite.mjs";
import {
  ARTIFACT, ARTIFACTS, CLOSED_TASK_STATUSES, DECISION_STATUS, DECISION_STATUSES, DIAGNOSTIC_CODE, DIAGNOSTIC_LEVEL, ENV, EVIDENCE_KIND, EVIDENCE_KINDS, EVIDENCE_RESULT, EVIDENCE_RESULTS,
  GATE, GATES, HANDOFF_KIND, HANDOFF_KINDS, ID_PATTERN, ITEM_STATUS, ITEM_STATUSES, LANGUAGE, LANGUAGES, LESSON_DISPOSITION, LESSON_DISPOSITIONS, LOOP_MODE, NEXT_ACTION,
  OPEN_ITEM_STATUSES, OUTPUT_FORMAT, PHASE, PHASES, PHASE_GATE, RISK_LEVEL, RISK_LEVELS, SETTLED_ITEM_STATUSES, STATE_SCHEMA_VERSION, SUMMARY_SOURCE, SUPPORTED_STATE_SCHEMA_VERSIONS,
  TASK_COMMIT_FIELD, TASK_COMMIT_FIELDS, TASK_STATUS, TASK_STATUSES, TASK_TYPE, TASK_TYPES, TERMINAL_TASK_STATUSES, TRANSITION_MODE, VERIFICATION_EVIDENCE_KINDS,
} from "./constants/index.mjs";

/** Area bucket for verification failures that name no area. */
const UNSCOPED_AREA = "unscoped";
/** Wildcard accepted in agentic memory phases and areas. */
const MEMORY_WILDCARD = "*";
const MEMORY_PRIORITY_MAX = 100;
const VERIFY_FAILURE_LIMIT = 3;
const REVIEW_FAILURE_LIMIT = 2;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 25;
const LOCK_STALE_MS = 30_000;
const LESSON_SEARCH_DEFAULT_LIMIT = 5;
const LESSON_SEARCH_MAX_LIMIT = 20;
const TASK_LIST_DEFAULT_LIMIT = 20;
const TASK_LIST_MAX_LIMIT = 100;

export const terminal = (task) => TERMINAL_TASK_STATUSES.includes(task.status);
const separator = process.platform === "win32" ? "\\" : "/";
const phaseGate = (phase) => PHASE_GATE[phase] ?? GATE.NONE;
const iso = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const text = (value) => typeof value === "string" && Boolean(value.trim());
const commitPattern = /^[0-9a-f]{7,64}$/;
export const digest = sha256;
/** Normalize a requirement's first non-empty line into a single-line task title:
 * strips a leading markdown marker (heading/list/quote) and bold/code markers, then
 * cuts at the last word boundary at or below `limit` characters. Never throws and
 * never rejects: empty input, or text reduced to marker residue (only whitespace,
 * `*`, `-`, `_` — e.g. a horizontal rule like `***`), falls back to "Loop task". */
export const normalizeTitle = (text, limit = 100) => {
  const line = typeof text === "string"
    ? text.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry.length > 0) ?? ""
    : "";
  const cleaned = line.replace(/^(?:#{1,6}(?:\s+|$)|[-*+]\s+|\d+[.)]\s+|>\s*)/, "").replace(/(\*\*|`)/g, "").trim();
  if (!cleaned || /^[\s*_-]+$/.test(cleaned)) return "Loop task";
  if (cleaned.length <= limit) return cleaned;
  const cut = cleaned.slice(0, limit);
  const boundary = cut.lastIndexOf(" ");
  return boundary > 0 ? cut.slice(0, boundary) : cut;
};
const archiveRecordPath = (id) => `.agents/data/state/archive/${id}.json`;
export const taskRecordContent = (task) => `${JSON.stringify(task, null, 2)}\n`;
export { assertNoSymlinkPath, safeResolvedPath, writeAtomic };

const sleep = (milliseconds) => { if (milliseconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds); };
const lockRecord = (path) => {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return typeof value.token === "string" && Number.isInteger(value.pid) && value.pid > 0 && Number.isFinite(value.createdAt) ? value : undefined;
  } catch { return undefined; } /* intentional: unreadable record is treated as absent */
};
const processAlive = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === "EPERM"; }
};
const tryCreateLock = (path, record) => {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const descriptor = openSync(path, "wx", 0o600);
    try { writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8"); }
    finally { closeSync(descriptor); }
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  }
};
const removeOwnedLock = (path, token) => { if (lockRecord(path)?.token === token) unlinkSync(path); };
const lockExpired = (record, now, staleMs) => Boolean(record && now - record.createdAt >= staleMs && !processAlive(record.pid));

const validateLesson = (taskId, lesson) => {
  if (!lesson || !ID_PATTERN.test(lesson.id) || lesson.taskId !== taskId || !Array.isArray(lesson.areas) || !lesson.areas.length || lesson.areas.some((area) => !text(area)) || !text(lesson.summary) || !text(lesson.prevention) || !text(lesson.example) || !text(lesson.promotion) || !text(lesson.source) || !iso(lesson.recordedAt)) throw new Error(`Invalid lesson: ${taskId}`);
};

const validateTask = (id, task) => {
  if (!ID_PATTERN.test(id)) throw new Error(`Invalid task id: ${id}`);
  if (!task || task.id !== id || !PHASES.includes(task.phase) || !GATES.includes(task.gate) || task.gate !== phaseGate(task.phase)) throw new Error(`Invalid task state: ${id}`);
  if (!Array.isArray(task.decisions) || !Array.isArray(task.tasks) || !Array.isArray(task.evidence) || (task.lessons !== undefined && !Array.isArray(task.lessons))) throw new Error(`Invalid task collections: ${id}`);
  if (!task.title || !TASK_TYPES.includes(task.type) || !TASK_STATUSES.includes(task.status) || (task.phase === PHASE.DONE) !== (task.status === TASK_STATUS.DONE)) throw new Error(`Invalid task fields: ${id}`);
  if (!LANGUAGES.includes(task.language) || !RISK_LEVELS.includes(task.risk) || !Array.isArray(task.areas) || !task.areas.length || task.areas.some((area) => !text(area))) throw new Error(`Invalid task language, risk, or areas: ${id}`);
  if (task.decisions.some((item) => !item.id || !item.label || !DECISION_STATUSES.includes(item.status) || (item.status === DECISION_STATUS.CHANGED && !item.resolution))) throw new Error(`Invalid decisions: ${id}`);
  if (task.featureId !== undefined && !ID_PATTERN.test(task.featureId)) throw new Error(`Invalid feature id: ${id}`);
  if (task.tasks.some((item) => !item.id || !item.label || !ITEM_STATUSES.includes(item.status))) throw new Error(`Invalid execution tasks: ${id}`);
  readyTaskItems(task);
  if (task.evidence.some((item) => !EVIDENCE_KINDS.includes(item.kind) || !EVIDENCE_RESULTS.includes(item.result) || !item.source || !iso(item.recordedAt) || (item.area !== undefined && !text(item.area)) || (item.gate !== undefined && !GATES.includes(item.gate)) || (item.kind === EVIDENCE_KIND.APPROVAL && (!item.gate || item.gate === GATE.NONE)))) throw new Error(`Invalid evidence: ${id}`);
  const lessonIds = new Set();
  for (const lesson of task.lessons ?? []) { validateLesson(id, lesson); if (lessonIds.has(lesson.id)) throw new Error(`Duplicate lesson id: ${id}/${lesson.id}`); lessonIds.add(lesson.id); }
  if (task.lessonDisposition && (!LESSON_DISPOSITIONS.includes(task.lessonDisposition.status) || !text(task.lessonDisposition.source) || !iso(task.lessonDisposition.recordedAt) || (task.lessonDisposition.status === LESSON_DISPOSITION.CAPTURED && !(task.lessons?.length)) || (task.lessonDisposition.status === LESSON_DISPOSITION.NONE && (Boolean(task.lessons?.length) || !text(task.lessonDisposition.reason))))) throw new Error(`Invalid lesson disposition: ${id}`);
  if (task.handoff && (!HANDOFF_KINDS.includes(task.handoff.kind) || !text(task.handoff.reason) || !text(task.handoff.source) || !iso(task.handoff.recordedAt) || task.status !== TASK_STATUS.PAUSED)) throw new Error(`Invalid task handoff: ${id}`);
  if (task.legacyG2Wait !== undefined && (typeof task.legacyG2Wait !== "object" || Array.isArray(task.legacyG2Wait) || !iso(task.legacyG2Wait.migratedAt) || !text(task.legacyG2Wait.source) || task.phase !== PHASE.BUILD || task.gate !== GATE.G2_CODEREVIEW || task.status !== TASK_STATUS.BLOCKED_ON_USER)) throw new Error(`Invalid legacy G2 wait marker: ${id}`);
  if ((CLOSED_TASK_STATUSES.includes(task.status)) !== Boolean(task.closure)) throw new Error(`Invalid task closure: ${id}`);
  if (task.closure && (!text(task.closure.reason) || !text(task.closure.source) || !iso(task.closure.recordedAt))) throw new Error(`Invalid task closure: ${id}`);
  if ((task.status === TASK_STATUS.SUPERSEDED) !== Boolean(task.successorTaskId) || (task.status === TASK_STATUS.CLOSED && task.successorTaskId)) throw new Error(`Invalid task successor: ${id}`);
  if (task.predecessorTaskId !== undefined && !text(task.predecessorTaskId)) throw new Error(`Invalid task predecessor: ${id}`);
  for (const field of TASK_COMMIT_FIELDS) if (task[field] !== undefined && !(typeof task[field] === "string" && commitPattern.test(task[field]))) throw new Error(`Invalid task ${field}: ${id}`);
  for (const path of Object.values(task.artifacts ?? {})) if (path) {
    const cleaned = normalize(path);
    if (isAbsolute(cleaned) || cleaned === ".." || cleaned.startsWith(`..${separator}`) || !cleaned.startsWith(`.agents${separator}data${separator}tasks${separator}`)) throw new Error(`Invalid artifact path for ${id}: ${path}`);
  }
};

const validateArchiveSummary = (id, item) => {
  if (!ID_PATTERN.test(id) || !item || item.id !== id || !text(item.title) || !TASK_TYPES.includes(item.type) || !PHASES.includes(item.phase) || !GATES.includes(item.gate) || item.gate !== phaseGate(item.phase) || !TERMINAL_TASK_STATUSES.includes(item.status) || !RISK_LEVELS.includes(item.risk) || !Array.isArray(item.areas) || !item.areas.length || item.areas.some((area) => !text(area)) || item.record !== archiveRecordPath(id) || !/^[a-f0-9]{64}$/.test(item.digest) || !Number.isInteger(item.lessonCount) || item.lessonCount < 0 || !iso(item.createdAt) || !iso(item.updatedAt)) throw new Error(`Invalid archived task summary: ${id}`);
  if ((item.status === TASK_STATUS.SUPERSEDED) !== Boolean(item.successorTaskId) || (item.status === TASK_STATUS.CLOSED && item.successorTaskId) || (item.predecessorTaskId !== undefined && !text(item.predecessorTaskId))) throw new Error(`Invalid archived task links: ${id}`);
};

export const validateState = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Workflow state must be an object");
  if (!SUPPORTED_STATE_SCHEMA_VERSIONS.includes(Number(value.schemaVersion)) || !value.tasks || typeof value.tasks !== "object" || Array.isArray(value.tasks)) throw new Error("Unsupported workflow state schema");
  if (Number(value.schemaVersion) >= 3 && (!value.archive || typeof value.archive !== "object" || Array.isArray(value.archive))) throw new Error("Schema v3+ requires an archive catalog");
  if (Number(value.schemaVersion) < 3 && value.archive !== undefined) throw new Error("Legacy workflow state cannot contain an archive catalog");
  if (Number(value.schemaVersion) < 4 && Object.values(value.tasks).some((task) => task?.legacyG2Wait !== undefined)) throw new Error("Legacy G2 wait markers require schema v4");
  for (const [id, task] of Object.entries(value.tasks)) validateTask(id, task);
  for (const [id, item] of Object.entries(value.archive ?? {})) { if (value.tasks[id]) throw new Error(`Task exists in active and archive state: ${id}`); validateArchiveSummary(id, item); }
  const references = { ...(value.archive ?? {}), ...value.tasks };
  for (const [id, item] of Object.entries(references)) {
    if (item.successorTaskId) { const successor = references[item.successorTaskId]; if (!successor || successor.id === id || successor.predecessorTaskId !== id) throw new Error(`Invalid successor link: ${id}`); }
    if (item.predecessorTaskId) { const predecessor = references[item.predecessorTaskId]; if (!predecessor || predecessor.id === id || predecessor.status !== TASK_STATUS.SUPERSEDED || predecessor.successorTaskId !== id) throw new Error(`Invalid predecessor link: ${id}`); }
    const seen = new Set([id]); let cursor = item;
    while (cursor.successorTaskId) { if (seen.has(cursor.successorTaskId)) throw new Error(`Cyclic successor link: ${id}`); seen.add(cursor.successorTaskId); cursor = references[cursor.successorTaskId]; }
  }
  return value;
};

export const archivedSummary = (task, content = taskRecordContent(task)) => ({ id: task.id, title: task.title, type: task.type, phase: task.phase, gate: task.gate, status: task.status, risk: task.risk, areas: task.areas, record: archiveRecordPath(task.id), digest: digest(content), lessonCount: task.lessons?.length ?? 0, predecessorTaskId: task.predecessorTaskId, successorTaskId: task.successorTaskId, createdAt: task.createdAt, updatedAt: task.updatedAt });

export const statePath = (root) => join(resolve(root), ".agents/data/state/aidlc-state.json");
export const lessonIndexPath = (root) => join(resolve(root), ".agents/data/lessons/index.json");
export const memoryRegistryPath = (root) => join(resolve(root), ".agents/data/memory/agentic-memory.json");
export const stateLockPath = (root) => join(resolve(root), ".agents/data/state/.aidlc-state.lock");
const stateLockGuardPath = (root) => join(resolve(root), ".agents/data/state/.aidlc-state.lock.guard");
export const emptyState = () => ({ schemaVersion: STATE_SCHEMA_VERSION, tasks: {}, archive: {} });
export const legacyG2WaitSource = "schema-v4-migration";
export const emptyMemoryRegistry = () => ({ schemaVersion: 1, entries: [], retired: [] });

export const acquireStateLock = (root, options = {}) => {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? LOCK_RETRY_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const lockPath = stateLockPath(root); const guardPath = stateLockGuardPath(root); const token = randomUUID(); const deadline = Date.now() + timeoutMs;
  assertNoSymlinkPath(root, ".agents/data/state/.aidlc-state.lock"); assertNoSymlinkPath(root, ".agents/data/state/.aidlc-state.lock.guard");
  const acquireGuard = () => {
    const guardToken = randomUUID(); const now = Date.now(); const existing = lockRecord(guardPath);
    if (lockExpired(existing, now, staleMs)) removeOwnedLock(guardPath, existing.token);
    return tryCreateLock(guardPath, { token: guardToken, pid: process.pid, createdAt: now }) ? guardToken : undefined;
  };
  while (Date.now() <= deadline) {
    const guardToken = acquireGuard();
    if (!guardToken) { sleep(retryMs); continue; }
    try {
      const now = Date.now(); const existing = lockRecord(lockPath);
      if (lockExpired(existing, now, staleMs)) removeOwnedLock(lockPath, existing.token);
      if (tryCreateLock(lockPath, { token, pid: process.pid, createdAt: now })) return () => {
        const existing = lockRecord(lockPath);
        if (!existing) {
          if (existsSync(lockPath)) throw new Error("Cannot release AI-DLC state lock because its owner record is unreadable");
          return;
        }
        if (existing.token !== token) return;
        try { unlinkSync(lockPath); }
        catch (error) { throw new Error(`Failed to release owned AI-DLC state lock: ${error instanceof Error ? error.message : String(error)}`); }
      };
    } finally { removeOwnedLock(guardPath, guardToken); }
    sleep(retryMs);
  }
  throw new Error(`Timed out waiting for AI-DLC state lock after ${timeoutMs}ms`);
};
const memoryPhases = [PHASE.CLARIFY, PHASE.PLAN, PHASE.BUILD, PHASE.WRAP, MEMORY_WILDCARD];
const validateMemoryEntry = (entry) => {
  if (!entry || !ID_PATTERN.test(entry.id) || !text(entry.summary) || !text(entry.guidance) || !Array.isArray(entry.areas) || !entry.areas.length || entry.areas.some((area) => !text(area)) || !Array.isArray(entry.phases) || !entry.phases.length || entry.phases.some((phase) => !memoryPhases.includes(phase)) || !Number.isInteger(entry.priority) || entry.priority < 0 || entry.priority > MEMORY_PRIORITY_MAX || !ID_PATTERN.test(entry.sourceTaskId) || !ID_PATTERN.test(entry.sourceLessonId) || !text(entry.approvedBy) || !iso(entry.approvedAt)) throw new Error(`Invalid agentic memory entry: ${entry?.id ?? "unknown"}`);
};
export const validateMemoryRegistry = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schemaVersion !== 1 || !Array.isArray(value.entries) || !Array.isArray(value.retired)) throw new Error("Unsupported agentic memory registry schema");
  const ids = new Set();
  for (const entry of value.entries) { validateMemoryEntry(entry); if (ids.has(entry.id)) throw new Error(`Duplicate agentic memory entry: ${entry.id}`); ids.add(entry.id); }
  for (const entry of value.retired) { validateMemoryEntry(entry); if (!text(entry.retiredBy) || !text(entry.reason) || !iso(entry.retiredAt) || ids.has(entry.id)) throw new Error(`Invalid retired agentic memory entry: ${entry.id}`); ids.add(entry.id); }
  return value;
};
export const loadMemoryRegistry = (root) => { assertNoSymlinkPath(root, ".agents/data/memory/agentic-memory.json"); const path = memoryRegistryPath(root); return existsSync(path) ? validateMemoryRegistry(parseJsonFile(path, "Agentic memory registry")) : emptyMemoryRegistry(); };
export const saveMemoryRegistry = (root, registry) => { const normalized = validateMemoryRegistry(registry); assertNoSymlinkPath(root, ".agents/data/memory/agentic-memory.json"); writeAtomic(memoryRegistryPath(root), `${JSON.stringify(normalized, null, 2)}\n`); };
export const selectAgenticMemory = (registry, areas, phase, maxChars) => {
  const scoped = new Set(areas.map((area) => area.toLocaleLowerCase())); let used = 0;
  return registry.entries.filter((entry) => entry.phases.includes(MEMORY_WILDCARD) || entry.phases.includes(phase)).filter((entry) => entry.areas.includes(MEMORY_WILDCARD) || entry.areas.some((area) => scoped.has(area.toLocaleLowerCase()))).sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id)).filter((entry) => { const size = `- ${entry.id} — ${entry.summary} — guidance: ${entry.guidance} — source: ${entry.sourceTaskId}/${entry.sourceLessonId}\n`.length; if (used + size > maxChars) return false; used += size; return true; });
};
export const promoteAgenticMemory = (root, entry) => {
  validateMemoryEntry(entry); const source = loadTask(root, entry.sourceTaskId, loadState(root));
  if (!source?.lessons?.some((lesson) => lesson.id === entry.sourceLessonId)) throw new Error(`Agentic memory source lesson is missing: ${entry.sourceTaskId}/${entry.sourceLessonId}`);
  const registry = loadMemoryRegistry(root); const current = registry.entries.find((item) => item.id === entry.id);
  if (current) { if (JSON.stringify(current) === JSON.stringify(entry)) return current; throw new Error(`Agentic memory entry already exists with different content: ${entry.id}`); }
  if (registry.retired.some((item) => item.id === entry.id)) throw new Error(`Retired agentic memory id cannot be reused: ${entry.id}`);
  registry.entries.push(entry); registry.entries.sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id)); saveMemoryRegistry(root, registry); return entry;
};
export const retireAgenticMemory = (root, id, reason, retiredBy, retiredAt = new Date().toISOString()) => {
  if (!text(reason) || !text(retiredBy) || !iso(retiredAt)) throw new Error("Retiring agentic memory requires a reason, approver, and valid timestamp");
  const registry = loadMemoryRegistry(root); const index = registry.entries.findIndex((entry) => entry.id === id); if (index < 0) throw new Error(`Unknown active agentic memory entry: ${id}`);
  const [entry] = registry.entries.splice(index, 1); registry.retired.push({ ...entry, retiredBy, retiredAt, reason }); registry.retired.sort((left, right) => right.retiredAt.localeCompare(left.retiredAt) || left.id.localeCompare(right.id)); saveMemoryRegistry(root, registry); return entry;
};
const parseJsonText = (content, label, recovery = "") => { try { return JSON.parse(content); } catch (error) { throw new Error(`${label} is corrupted or unreadable: ${error instanceof Error ? error.message : String(error)}${recovery ? `; ${recovery}` : ""}`); } };
const parseJsonFile = (path, label, recovery = "") => parseJsonText(readFileSync(path, "utf8"), label, recovery);
export const loadState = (root) => {
  assertNoSymlinkPath(root, ".agents/data/state/aidlc.db");
  assertNoSymlinkPath(root, ".agents/data/state/aidlc-state.json");
  if (!existsSync(statePath(root)) && !existsSync(sqliteDbPath(root))) return emptyState();
  const db = openStateDb(root);
  const stored = dbHasState(db) ? loadStateFromDb(db) : undefined;
  if (stored !== undefined) return validateState(stored);
  if (!existsSync(statePath(root))) return emptyState();
  const imported = validateState(parseJsonFile(statePath(root), "AI-DLC state file", "restore it from git history or the archive records"));
  saveStateToDb(db, imported);
  importArchiveRecordsToDb(root, db, imported);
  setDbMeta(db, "json_import", new Date().toISOString());
  return imported;
};

const importArchiveRecordsToDb = (root, db, state) => {
  for (const summary of Object.values(state.archive ?? {})) {
    assertNoSymlinkPath(root, summary.record);
    const path = join(resolve(root), summary.record);
    if (!existsSync(path)) continue;
    const content = readFileSync(path, "utf8");
    if (digest(content) !== summary.digest) throw new Error(`Archived task digest mismatch: ${summary.id}`);
    saveArchiveToDb(db, summary.id, content, summary.digest);
  }
};

export const loadTask = (root, id, state = loadState(root)) => {
  if (state.tasks[id]) return state.tasks[id];
  const summary = state.archive?.[id];
  if (!summary) return undefined;
  let content;
  const db = openStateDb(root);
  const stored = loadArchiveFromDb(db, id, summary.digest);
  if (stored !== undefined) {
    if (digest(stored) !== summary.digest) throw new Error(`Archived task digest mismatch: ${id}`);
    content = stored;
  } else {
    const path = join(resolve(root), summary.record);
    assertNoSymlinkPath(root, summary.record);
    if (!existsSync(path)) throw new Error(`Archived task record is missing: ${summary.record}`);
    content = readFileSync(path, "utf8");
    if (digest(content) !== summary.digest) throw new Error(`Archived task digest mismatch: ${id}`);
    saveArchiveToDb(db, id, content, summary.digest);
  }
  const task = parseJsonText(content, `Archived task record ${id}`);
  validateTask(id, task);
  if (!terminal(task) || task.status !== summary.status || task.updatedAt !== summary.updatedAt || (task.lessons?.length ?? 0) !== summary.lessonCount) throw new Error(`Archived task summary mismatch: ${id}`);
  return task;
};

export const saveState = (root, state) => {
  const normalized = validateState(structuredClone(state));
  const persisted = dbHasState(openStateDb(root)) ? loadState(root) : undefined;
  const db = openStateDb(root);
  const archived = [];
  if (normalized.schemaVersion >= 3) {
    normalized.archive ??= {};
    for (const task of Object.values(normalized.tasks)) if (terminal(task)) {
      const content = taskRecordContent(task); const summary = archivedSummary(task, content); const path = join(resolve(root), summary.record);
      assertNoSymlinkPath(root, summary.record);
      if (existsSync(path)) {
        const current = readFileSync(path, "utf8");
        if (digest(current) !== summary.digest) {
          let orphan;
          try { orphan = JSON.parse(current); validateTask(task.id, orphan); }
          catch { throw new Error(`Archived task record conflicts: ${task.id}`); }
          const authority = persisted?.tasks[task.id];
          if (persisted?.archive?.[task.id] || !authority || authority.createdAt !== task.createdAt || !terminal(orphan) || orphan.id !== task.id || orphan.createdAt !== task.createdAt) throw new Error(`Archived task record conflicts: ${task.id}`);
          writeAtomic(path, content);
        }
      } else writeAtomic(path, content);
      saveArchiveToDb(db, task.id, content, summary.digest);
      normalized.archive[task.id] = summary; delete normalized.tasks[task.id]; archived.push(task.id);
    }
    validateState(normalized);
  }
  saveStateToDb(db, normalized);
  assertNoSymlinkPath(root, ".agents/data/state/aidlc-state.json"); writeAtomic(statePath(root), `${JSON.stringify(normalized, null, 2)}\n`);
  state.tasks = normalized.tasks; state.archive = normalized.archive; state.schemaVersion = normalized.schemaVersion;
  return archived;
};

export const stampLegacyG2Waits = (state) => {
  const stamped = [];
  for (const task of Object.values(state.tasks)) {
    if (task.legacyG2Wait !== undefined) continue;
    if (task.phase !== PHASE.BUILD || task.gate !== GATE.G2_CODEREVIEW || task.status !== TASK_STATUS.BLOCKED_ON_USER) continue;
    if (!task.tasks.every((item) => SETTLED_ITEM_STATUSES.includes(item.status)) || !hasVerification(task) || !hasReview(task)) continue;
    task.legacyG2Wait = { migratedAt: task.updatedAt, source: legacyG2WaitSource };
    stamped.push(task.id);
  }
  return stamped;
};

export const migrateState = (root, state = loadState(root)) => {
  if (state.schemaVersion === STATE_SCHEMA_VERSION) return { migrated: false, archived: [], stamped: [] };
  const next = { schemaVersion: STATE_SCHEMA_VERSION, tasks: {}, archive: {} }; const records = [];
  for (const task of Object.values(state.tasks)) {
    if (!terminal(task)) next.tasks[task.id] = task;
    else { const content = taskRecordContent(task); const summary = archivedSummary(task, content); next.archive[task.id] = summary; records.push({ path: summary.record, content }); }
  }
  for (const item of Object.values(state.archive ?? {})) next.archive[item.id] = item;
  const stamped = stampLegacyG2Waits(next);
  validateState(next);
  for (const record of records) { assertNoSymlinkPath(root, record.path); const path = join(resolve(root), record.path); if (existsSync(path)) { if (readFileSync(path, "utf8") !== record.content) throw new Error(`Archived task record conflicts: ${record.path}`); } else writeAtomic(path, record.content); }
  saveState(root, next); rebuildLessonIndex(root, next); return { migrated: true, archived: Object.keys(next.archive), stamped };
};

export const latestApproval = (task, gate) => { for (let index = task.evidence.length - 1; index >= 0; index -= 1) { const item = task.evidence[index]; if (item.kind === EVIDENCE_KIND.APPROVAL && item.gate === gate) return item; } return undefined; };
export const buildBoundary = (task) => { let boundary; for (let index = 0; index < task.evidence.length; index += 1) { const item = task.evidence[index]; if (item.kind === EVIDENCE_KIND.APPROVAL && item.gate === GATE.G1_REVIEW && item.result === EVIDENCE_RESULT.PASS) boundary = index; } return boundary; };
export const hasApproval = (task, gate) => latestApproval(task, gate)?.result === EVIDENCE_RESULT.PASS;
const currentBuildEvidence = (task) => { const boundary = buildBoundary(task); return boundary === undefined ? [] : task.evidence.slice(boundary + 1); };
const latestInOrder = (items, predicate) => { for (let index = items.length - 1; index >= 0; index -= 1) if (predicate(items[index])) return items[index]; return undefined; };
export const hasCurrentBuildApproval = (task, gate) => latestInOrder(currentBuildEvidence(task), (item) => item.kind === EVIDENCE_KIND.APPROVAL && item.gate === gate)?.result === EVIDENCE_RESULT.PASS;
export const hasAreaVerification = (task, area) => { const evidence = currentBuildEvidence(task).filter((item) => VERIFICATION_EVIDENCE_KINDS.includes(item.kind) && (item.area === area || (!item.area && task.areas.length === 1))); const kinds = [...new Set(evidence.map((item) => item.kind))]; return kinds.length > 0 && kinds.every((kind) => latestInOrder(evidence, (item) => item.kind === kind)?.result === EVIDENCE_RESULT.PASS); };
export const hasVerification = (task) => task.areas.every((area) => hasAreaVerification(task, area));
export const hasReview = (task) => latestInOrder(currentBuildEvidence(task), (item) => item.kind === EVIDENCE_KIND.REVIEW)?.result === EVIDENCE_RESULT.PASS;
export const repairBounds = (task) => { const evidence = currentBuildEvidence(task); const verifyFailures = {}; for (const item of evidence) if (VERIFICATION_EVIDENCE_KINDS.includes(item.kind) && item.result === EVIDENCE_RESULT.FAIL) { const area = item.area ?? (task.areas.length === 1 ? task.areas[0] : UNSCOPED_AREA); verifyFailures[area] = (verifyFailures[area] ?? 0) + 1; } const reviewFailures = evidence.filter((item) => item.kind === EVIDENCE_KIND.REVIEW && item.result === EVIDENCE_RESULT.FAIL).length; const exhaustedAreas = Object.keys(verifyFailures).filter((area) => verifyFailures[area] >= VERIFY_FAILURE_LIMIT).sort(); return { verifyFailures, reviewFailures, exhaustedAreas, verifyExhausted: exhaustedAreas.length > 0, reviewExhausted: reviewFailures >= REVIEW_FAILURE_LIMIT }; };
export const isLegacyG2Wait = (task) => task.legacyG2Wait !== undefined && task.phase === PHASE.BUILD && task.gate === GATE.G2_CODEREVIEW && task.status === TASK_STATUS.BLOCKED_ON_USER && task.tasks.every((item) => SETTLED_ITEM_STATUSES.includes(item.status)) && hasVerification(task) && hasReview(task);

export const transitionDiagnostics = (task, target) => {
  const diagnostics = []; const expected = PHASES.indexOf(task.phase) + 1;
  if (target === task.phase || PHASES.indexOf(target) !== expected) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.STATE_TRANSITION, message: `Cannot transition ${task.phase} → ${target}` });
  if (target === PHASE.PLAN && !hasApproval(task, GATE.G0_CONFIRM)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.G0_APPROVAL, message: "G0 approval evidence is required" });
  if (target === PHASE.BUILD) { if (!hasApproval(task, GATE.G1_REVIEW)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.G1_APPROVAL, message: "G1 approval evidence is required" }); for (const decision of task.decisions) if (decision.status === DECISION_STATUS.UNRESOLVED) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.UNRESOLVED_DECISION, message: `Decision ${decision.id} is unresolved` }); }
  if (target === PHASE.WRAP) { if (!hasVerification(task)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.VERIFY_EVIDENCE, message: "Latest current-build verification evidence must pass for every affected area" }); if (!hasReview(task)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.REVIEW_EVIDENCE, message: "Latest current-build code-review evidence must pass" }); if (!hasCurrentBuildApproval(task, GATE.G2_CODEREVIEW)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.G2_APPROVAL, message: "Current-build G2 approval evidence is required" }); }
  if (target === PHASE.DONE && !task.lessonDisposition) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.LESSON_DISPOSITION, message: "Wrap must record lessons or an explicit no-lesson disposition" });
  return diagnostics;
};

export const transitionTask = (state, id, target) => {
  const task = state.tasks[id]; if (!task) throw new Error(`Unknown active task: ${id}`); if (terminal(task)) throw new Error(`Terminal task cannot transition: ${id}`);
  const errors = transitionDiagnostics(task, target).filter((item) => item.level === DIAGNOSTIC_LEVEL.ERROR); if (errors.length) throw new Error(errors.map((item) => item.message).join("; "));
  task.phase = target; task.gate = phaseGate(target); task.status = target === PHASE.DONE ? TASK_STATUS.DONE : TASK_STATUS.ACTIVE; delete task.legacyG2Wait; task.updatedAt = new Date().toISOString(); return task;
};

/** Record a git SHA on a task. Wrappers resolve the SHA (lib/repo-head.mjs); the core never runs git. */
export const recordTaskCommit = (task, field, sha) => {
  if (!task || typeof task !== "object") throw new Error("recordTaskCommit requires a task");
  if (!TASK_COMMIT_FIELDS.includes(field)) throw new Error(`Unknown task commit field: ${field}`);
  if (typeof sha !== "string" || !commitPattern.test(sha)) throw new Error(`Invalid ${field}: expected a lowercase hex git SHA (7-64 chars)`);
  task[field] = sha; task.updatedAt = new Date().toISOString(); return task;
};

export const readyTaskItems = (task) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item]));
  if (byId.size !== task.tasks.length) throw new Error(`Duplicate execution item: ${task.id}`);
  const visiting = new Set(); const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) throw new Error(`Cyclic execution dependency: ${task.id}/${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (dep === id || !byId.has(dep)) throw new Error(`Unknown execution dependency: ${task.id}/${id}/${dep}`);
      visit(dep);
    }
    visiting.delete(id); visited.add(id);
  };
  for (const item of task.tasks) {
    if (item.dependsOn !== undefined && (!Array.isArray(item.dependsOn) || new Set(item.dependsOn).size !== item.dependsOn.length || item.dependsOn.some((dep) => typeof dep !== "string" || !dep))) throw new Error(`Invalid execution dependencies: ${task.id}/${item.id}`);
    if (item.ownedPaths !== undefined && (!Array.isArray(item.ownedPaths) || new Set(item.ownedPaths).size !== item.ownedPaths.length || item.ownedPaths.some((path) => typeof path !== "string" || !path || isAbsolute(path) || path === ".." || path.startsWith("../") || path.includes("\\") || path.split("/").includes("..")))) throw new Error(`Invalid owned paths: ${task.id}/${item.id}`);
    visit(item.id);
  }
  const ready = []; const blocked = [];
  for (const item of task.tasks) {
    const waitingOn = (item.dependsOn ?? []).filter((dep) => byId.get(dep)?.status !== ITEM_STATUS.DONE);
    if (item.status === ITEM_STATUS.DONE && waitingOn.length) throw new Error(`Completed item has incomplete prerequisites: ${task.id}/${item.id}`);
    if (!OPEN_ITEM_STATUSES.includes(item.status)) continue;
    if (waitingOn.length) blocked.push({ id: item.id, waitingOn }); else ready.push(item.id);
  }
  return { ready, blocked };
};

/* Parallel work partition: owned paths overlap by path segment (`a` overlaps `a/b`, not `ab`).
 * Two open items can run concurrently unless one is a direct or transitive dependency of the other. */
const ownedPathKey = (path) => String(path).replace(/\/+$/, "");
export const pathOverlaps = (left, right) => { const a = ownedPathKey(left), b = ownedPathKey(right); return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`); };
export const pathsOverlap = (left = [], right = []) => left.some((a) => right.some((b) => pathOverlaps(a, b)));
const itemAncestors = (task) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item])); const memo = new Map();
  const walk = (id, trail = new Set()) => { if (memo.has(id)) return memo.get(id); const found = new Set(); if (trail.has(id)) return found; trail.add(id); for (const dep of byId.get(id)?.dependsOn ?? []) { if (!byId.has(dep)) continue; found.add(dep); for (const deeper of walk(dep, trail)) found.add(deeper); } trail.delete(id); memo.set(id, found); return found; };
  return (id) => walk(id);
};
export const concurrentItemPairs = (task) => {
  const open = task.tasks.filter((item) => !SETTLED_ITEM_STATUSES.includes(item.status)); const ancestors = itemAncestors(task); const pairs = [];
  for (let i = 0; i < open.length; i += 1) for (let j = i + 1; j < open.length; j += 1) { const a = open[i], b = open[j]; if (!ancestors(a.id).has(b.id) && !ancestors(b.id).has(a.id)) pairs.push([a, b]); }
  return pairs;
};
/** Approve-plan partition check. `strict` (enabled loop) makes findings ERRORs; otherwise WARNs. */
export const partitionDiagnostics = (task, { strict = true } = {}) => {
  const level = strict ? DIAGNOSTIC_LEVEL.ERROR : DIAGNOSTIC_LEVEL.WARN; const diagnostics = [];
  const unscoped = task.tasks.filter((item) => !SETTLED_ITEM_STATUSES.includes(item.status) && !(Array.isArray(item.ownedPaths) && item.ownedPaths.length));
  if (unscoped.length) diagnostics.push({ level, code: DIAGNOSTIC_CODE.PARTITION_SCOPE, message: `Build items need owned paths (--owns) for parallel workers: ${unscoped.map((item) => item.id).join(", ")}` });
  for (const [a, b] of concurrentItemPairs(task)) {
    const shared = (a.ownedPaths ?? []).filter((path) => (b.ownedPaths ?? []).some((other) => pathOverlaps(path, other)));
    if (shared.length) diagnostics.push({ level, code: DIAGNOSTIC_CODE.PARTITION_OVERLAP, message: `Items ${a.id} and ${b.id} can run concurrently but both own ${shared.join(", ")}; split the paths or add --depends-on` });
  }
  return diagnostics;
};
/** The partition check is strict when the loop is enabled: `loop.mode` local/fleet in the project config, or
 * running inside a fleet-enabled coordination service. A missing config means the default `off`; an
 * unreadable or corrupt config fails closed (strict). */
export const loopPartitionStrict = (root) => {
  if (process.env[ENV.MCP_FLEET_ENABLED] === "1") return true;
  if (root === undefined) return false;
  const path = join(resolve(root), ".agents", "config.json");
  if (!existsSync(path)) return false;
  try { const mode = JSON.parse(readFileSync(path, "utf8"))?.loop?.mode; return mode === LOOP_MODE.LOCAL || mode === LOOP_MODE.FLEET; }
  catch { return true; }
};
/** Pick the next dispatchable batch: dependency-ready items in plan order, at most `capacity`,
 * skipping items that overlap each other, `busyPaths`, or are listed in `exclude`. Never throws for overlap. */
export const selectBuildBatch = (task, { capacity = Infinity, busyPaths = [], exclude = [] } = {}) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item])); const selected = []; const deferred = []; const taken = [];
  for (const id of readyTaskItems(task).ready) {
    const owned = byId.get(id)?.ownedPaths ?? [];
    if (exclude.includes(id)) { deferred.push({ id, reason: "unresolved assignment" }); continue; }
    if (!owned.length) { deferred.push({ id, reason: "no owned paths" }); continue; }
    if (pathsOverlap(owned, busyPaths)) { deferred.push({ id, reason: "busy path held by an active assignment" }); continue; }
    const clash = taken.find((entry) => pathsOverlap(owned, entry.owned));
    if (clash) { deferred.push({ id, reason: `overlaps ${clash.id}` }); continue; }
    if (selected.length >= capacity) { deferred.push({ id, reason: "capacity" }); continue; }
    selected.push(id); taken.push({ id, owned });
  }
  return { selected, deferred };
};

export const nextAction = (task, root) => {
  const rootSuffix = root === undefined ? "" : ` --root ${JSON.stringify(resolve(root))}`;
  const script = (name) => root === undefined ? `node .agents/aidlc/scripts/${name}` : `node ${JSON.stringify(join(resolve(root), ".agents/aidlc/scripts", name))}`;
  const stateCommand = script("state.mjs"); const contextCommand = script("context.mjs");
  if (task.phase === PHASE.DONE) return { classification: NEXT_ACTION.COMPLETE, phase: task.phase, gate: task.gate, reason: "Task is complete" };
  if (CLOSED_TASK_STATUSES.includes(task.status)) return { classification: NEXT_ACTION.TERMINAL, phase: task.phase, gate: task.gate, outcome: task.status, successorTaskId: task.successorTaskId, reason: task.closure?.reason ?? "Task ended without successful completion" };
  if (task.handoff) return { classification: NEXT_ACTION.BLOCKED, phase: task.phase, gate: task.gate, reason: task.handoff.reason, actions: [...(task.phase === PHASE.BUILD ? [{ id: "reopen_g1", command: `${stateCommand} task reopen ${task.id} --to plan --reason <reason> --source <explicit-user-request>${rootSuffix}` }] : []), { id: "create_successor", command: `${stateCommand} task create <new-task-id> --title <title>${rootSuffix}` }, { id: "supersede", command: `${stateCommand} task supersede ${task.id} --successor <new-task-id> --reason <reason> --source <explicit-user-request>${rootSuffix}` }, { id: "close", command: `${stateCommand} task close ${task.id} --reason <reason> --source <explicit-user-request>${rootSuffix}` }] };
  if (task.status === TASK_STATUS.PAUSED) return { classification: NEXT_ACTION.BLOCKED, phase: task.phase, gate: task.gate, reason: "Task is paused", actions: [{ id: "resume", command: `${stateCommand} task status ${task.id} --status active${rootSuffix}` }, { id: "record_handoff", command: `${stateCommand} task handoff ${task.id} --kind <kind> --reason <reason> --source <source>${rootSuffix}` }] };
  if (task.phase === PHASE.BUILD && !isLegacyG2Wait(task)) { const bounds = repairBounds(task); if (bounds.verifyExhausted || bounds.reviewExhausted) { const kind = bounds.reviewExhausted ? HANDOFF_KIND.REVIEW_EXHAUSTED : HANDOFF_KIND.REPAIR_EXHAUSTED; return { classification: NEXT_ACTION.BLOCKED, phase: task.phase, gate: task.gate, reason: `Repair bound exhausted (${bounds.verifyExhausted ? `3+ failed verify cycles in: ${bounds.exhaustedAreas.join(", ")}` : `${bounds.reviewFailures} failed review passes`}); record a durable handoff`, actions: [{ id: "record_handoff", command: `${stateCommand} task handoff ${task.id} --kind ${kind} --reason <summary-of-exhausted-repairs> --source <agent>${rootSuffix}` }] }; } }
  if (task.status === TASK_STATUS.BLOCKED_ON_USER && task.gate === GATE.G1_REVIEW && task.decisions.some((decision) => decision.status === DECISION_STATUS.UNRESOLVED)) return { classification: NEXT_ACTION.RUN_PHASE, phase: task.phase, gate: task.gate, command: `${contextCommand} ${task.id} --phase plan${rootSuffix}`, reason: "Invalid premature G1 wait; resolve every decision before presenting G1" };
  if (task.status === TASK_STATUS.BLOCKED_ON_USER && task.gate === GATE.G2_CODEREVIEW && (task.tasks.some((item) => !SETTLED_ITEM_STATUSES.includes(item.status)) || !hasVerification(task) || !hasReview(task))) {
    const open = task.tasks.filter((item) => OPEN_ITEM_STATUSES.includes(item.status));
    const ready = new Set(readyTaskItems(task).ready);
    const item = open.find((entry) => entry.status === ITEM_STATUS.IN_PROGRESS && ready.has(entry.id)) ?? open.find((entry) => ready.has(entry.id));
    if (item) return { classification: NEXT_ACTION.RUN_PHASE, phase: task.phase, gate: task.gate, itemId: item.id, remainingItems: open.length, command: `${contextCommand} ${task.id} --phase build --item ${item.id}${rootSuffix}`, reason: `Invalid premature G2 wait; continue build item ${item.id}` };
    if (open.length) return { classification: NEXT_ACTION.BLOCKED, phase: task.phase, gate: task.gate, reason: `No dependency-ready build item: ${readyTaskItems(task).blocked.map((entry) => `${entry.id} waits for ${entry.waitingOn.join(",")}`).join("; ")}` };
    return { classification: NEXT_ACTION.RUN_PHASE, phase: task.phase, gate: task.gate, remainingItems: 0, command: `${contextCommand} ${task.id} --phase build${rootSuffix}`, reason: "Invalid premature G2 wait; continue verification and adversarial review before presenting G2" };
  }
  if (task.status === TASK_STATUS.BLOCKED_ON_USER && task.gate === GATE.NONE) return { classification: NEXT_ACTION.RUN_PHASE, phase: task.phase, gate: task.gate, command: `${stateCommand} task status ${task.id} --status active${rootSuffix}`, reason: "Recover invalid wait at a gateless wrap phase before continuing wrap" };
  if (task.status === TASK_STATUS.BLOCKED_ON_USER) return { classification: NEXT_ACTION.AWAIT_USER, phase: task.phase, gate: task.gate, command: `${stateCommand} gate approve ${task.id} --gate ${task.gate} --source <explicit-user-approval>${rootSuffix}`, reason: `Explicit human approval is required at ${task.gate}` };
  if (task.phase === PHASE.BUILD) {
    const open = task.tasks.filter((item) => OPEN_ITEM_STATUSES.includes(item.status));
    const ready = new Set(readyTaskItems(task).ready);
    const item = open.find((entry) => entry.status === ITEM_STATUS.IN_PROGRESS && ready.has(entry.id)) ?? open.find((entry) => ready.has(entry.id));
    if (item) return { classification: NEXT_ACTION.RUN_PHASE, phase: task.phase, gate: task.gate, itemId: item.id, remainingItems: open.length, command: `${contextCommand} ${task.id} --phase build --item ${item.id}${rootSuffix}`, reason: `Continue build item ${item.id}; ${open.length} actionable item(s) remain before verification, review, and G2` };
    if (open.length) return { classification: NEXT_ACTION.BLOCKED, phase: task.phase, gate: task.gate, reason: `No dependency-ready build item: ${readyTaskItems(task).blocked.map((entry) => `${entry.id} waits for ${entry.waitingOn.join(",")}`).join("; ")}` };
    return { classification: NEXT_ACTION.RUN_PHASE, phase: task.phase, gate: task.gate, remainingItems: 0, command: `${contextCommand} ${task.id} --phase build${rootSuffix}`, reason: "All build items are terminal; continue verification, adversarial review, and G2 preparation" };
  }
  return { classification: NEXT_ACTION.RUN_PHASE, phase: task.phase, gate: task.gate, command: `${contextCommand} ${task.id} --phase ${task.phase}${rootSuffix}`, reason: `Continue ${task.phase} until the next human gate, real blocker, or completion` };
};

const audited = (reason, source) => { if (!text(reason) || !text(source)) throw new Error("Lifecycle mutation requires non-empty --reason and --source"); };
export const handoffTask = (state, id, kind, reason, source, recordedAt = new Date().toISOString()) => { const task = state.tasks[id]; if (!task || terminal(task) || !HANDOFF_KINDS.includes(kind)) throw new Error(`Task cannot enter handoff: ${id}`); audited(reason, source); if (task.handoff) { if (task.handoff.kind === kind && task.handoff.reason === reason && task.handoff.source === source) return task; throw new Error(`Task already has a different handoff: ${id}`); } task.status = TASK_STATUS.PAUSED; task.handoff = { kind, reason, source, recordedAt }; delete task.legacyG2Wait; task.updatedAt = recordedAt; return task; };
export const closeTask = (state, id, reason, source, recordedAt = new Date().toISOString()) => { const task = state.tasks[id]; if (!task || task.status === TASK_STATUS.DONE || task.status === TASK_STATUS.SUPERSEDED) throw new Error(`Task cannot be closed: ${id}`); audited(reason, source); if (task.status === TASK_STATUS.CLOSED) { if (task.closure?.reason === reason && task.closure.source === source) return task; throw new Error(`Task is already closed with different metadata: ${id}`); } task.status = TASK_STATUS.CLOSED; task.closure = { reason, source, recordedAt }; delete task.handoff; delete task.successorTaskId; delete task.legacyG2Wait; task.updatedAt = recordedAt; return task; };
export const supersedeTask = (state, id, successorId, reason, source, recordedAt = new Date().toISOString()) => { const task = state.tasks[id]; const successor = state.tasks[successorId]; audited(reason, source); if (!task || task.status === TASK_STATUS.DONE || task.status === TASK_STATUS.CLOSED || !successor || id === successorId) throw new Error(`Task cannot be superseded: ${id}`); if (task.status === TASK_STATUS.SUPERSEDED) { if (task.successorTaskId === successorId && task.closure?.reason === reason && task.closure.source === source) return task; throw new Error(`Task is already superseded with different metadata: ${id}`); } if (successor.phase !== PHASE.CLARIFY || successor.gate !== GATE.G0_CONFIRM || terminal(successor) || hasApproval(successor, GATE.G0_CONFIRM) || (successor.predecessorTaskId && successor.predecessorTaskId !== id)) throw new Error(`Successor must be a fresh pre-G0 task: ${successorId}`); task.status = TASK_STATUS.SUPERSEDED; task.closure = { reason, source, recordedAt }; task.successorTaskId = successorId; delete task.handoff; delete task.legacyG2Wait; task.updatedAt = recordedAt; successor.predecessorTaskId = id; successor.updatedAt = recordedAt; validateState(state); return task; };
export const reopenTask = (state, id, target, reason, source, recordedAt = new Date().toISOString()) => { const task = state.tasks[id]; audited(reason, source); if (!task || target !== PHASE.PLAN || task.phase !== PHASE.BUILD || task.status !== TASK_STATUS.PAUSED || !task.handoff) throw new Error(`Task cannot reopen G1: ${id}`); task.evidence.push({ kind: EVIDENCE_KIND.APPROVAL, gate: GATE.G1_REVIEW, result: EVIDENCE_RESULT.FAIL, source, detail: `Reopened G1: ${reason}`, recordedAt }); for (const item of task.tasks) if (item.status !== ITEM_STATUS.DEFERRED) item.status = ITEM_STATUS.TODO; task.phase = PHASE.PLAN; task.gate = GATE.G1_REVIEW; task.status = TASK_STATUS.ACTIVE; delete task.handoff; task.updatedAt = recordedAt; return task; };

/* Task mutations: pure business rules shared by the local CLI, the fleet CLI and the fleet runner.
 * They take in-memory state/tasks and plain input objects, mutate in place, and throw Error with the CLI message texts.
 * Persistence, argument parsing and git lookups stay in the wrappers; the clock is the `recordedAt` parameter. */
const DEFAULT_TASK_AREA = "root";
const DEFAULT_TASK_BRANCH = "—";
const SETTABLE_TASK_STATUSES = Object.freeze([TASK_STATUS.ACTIVE, TASK_STATUS.BLOCKED_ON_USER, TASK_STATUS.PAUSED]);
const ADDABLE_EVIDENCE_KINDS = Object.freeze(EVIDENCE_KINDS.filter((kind) => kind !== EVIDENCE_KIND.APPROVAL));
const taskArtifactPath = (id, name) => `.agents/data/tasks/${id}/${name}.md`;
const auditedInput = (input) => input.mode === TRANSITION_MODE.AUDITED && text(input.reason?.trim()) && text(input.source?.trim());
const diagnosticEvidence = (source, detail, recordedAt) => ({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source, detail, recordedAt });

/** Split a comma-separated option into trimmed non-empty entries; `undefined` stays `undefined`. */
export const splitCsv = (value) => value === undefined ? undefined : value.split(",").map((entry) => entry.trim()).filter(Boolean);

/** Validate `--switch-from` tokens (case-insensitive) against the actionable tasks; returns the canonical ids, de-duplicated. */
export const acknowledgeSwitch = (state, tokens = []) => {
  const actionable = Object.values(state.tasks)
    .filter((existing) => nextAction(existing).classification === NEXT_ACTION.RUN_PHASE)
    .map((existing) => existing.id)
    .sort();
  const actionableByLowercase = new Map(actionable.map((existing) => [existing.toLowerCase(), existing]));
  const acknowledgedTokens = [...new Set(tokens.map((item) => item.trim()).filter(Boolean))];
  const unknown = acknowledgedTokens.filter((token) => !actionableByLowercase.has(token.toLowerCase()));
  if (unknown.length) throw new Error(`--switch-from must name only actionable task(s); not actionable: ${unknown.join(", ")}`);
  return [...new Set(acknowledgedTokens.map((token) => actionableByLowercase.get(token.toLowerCase())))];
};

/** Create a task in `state`: normalises the title, rejects duplicate and case-colliding ids, validates the switch acknowledgement.
 * input: id, title, type, language, risk, areas[], featureId, featureExists (false rejects), baseCommit, switchFrom[].
 * Returns { task, acknowledged } where `acknowledged` are the prior tasks that received the resume diagnostic. */
export const createTask = (state, input, recordedAt = new Date().toISOString()) => {
  const { id, featureId } = input;
  if (!id || !input.title) throw new Error("task create requires <task-id> and --title");
  const title = normalizeTitle(input.title);
  if (state.tasks[id] || state.archive?.[id]) throw new Error(`Task already exists: ${id}; use task next ${id} to resume it`);
  const collision = [...Object.keys(state.tasks), ...Object.keys(state.archive ?? {})].find((existing) => existing.toLowerCase() === id.toLowerCase());
  if (collision) throw new Error(`Task id collides case-insensitively with existing task: ${collision}`);
  const acknowledgedIds = acknowledgeSwitch(state, input.switchFrom);
  if (featureId && input.featureExists === false) throw new Error(`Unknown feature: ${featureId}`);
  const task = {
    id,
    title,
    ...(featureId ? { featureId } : {}),
    type: input.type ?? TASK_TYPE.INFRA,
    phase: PHASE.CLARIFY,
    gate: GATE.G0_CONFIRM,
    status: TASK_STATUS.ACTIVE,
    language: input.language === LANGUAGE.EN ? LANGUAGE.EN : LANGUAGE.VI,
    risk: input.risk ?? RISK_LEVEL.NORMAL,
    areas: input.areas ?? [DEFAULT_TASK_AREA],
    branch: DEFAULT_TASK_BRANCH,
    artifacts: Object.fromEntries(ARTIFACTS.map((name) => [name, taskArtifactPath(id, name)])),
    decisions: [],
    tasks: [],
    evidence: [],
    createdAt: recordedAt,
    updatedAt: recordedAt
  };
  if (input.baseCommit !== undefined) recordTaskCommit(task, TASK_COMMIT_FIELD.BASECOMMIT, input.baseCommit);
  const acknowledged = acknowledgedIds.map((ack) => state.tasks[ack]);
  for (const prior of acknowledged) {
    const detail = `Switch acknowledged: created ${id} while ${prior.id} was actionable; ${prior.id} keeps its state — resume with task next ${prior.id}`;
    prior.evidence.push(diagnosticEvidence(`task create ${id}`, detail, recordedAt));
    prior.updatedAt = recordedAt;
  }
  state.tasks[id] = task;
  return { task, acknowledged };
};

/** Set an active task's status (active | blocked_on_user | paused) with the audit, gate and pause rules.
 * input: status, mode, reason, source, root (project root for the gate check). Returns the task. */
export const setTaskStatus = (state, id, input, recordedAt = new Date().toISOString()) => {
  const task = state.tasks[id];
  const { status } = input;
  if (!task || !SETTABLE_TASK_STATUSES.includes(status)) {
    throw new Error(
      "task status requires an active task id and --status active|blocked_on_user|paused; "
      + "finishing a task uses task transition --to done or task archive"
    );
  }
  const leavingGateWait = task.status === TASK_STATUS.BLOCKED_ON_USER && status !== TASK_STATUS.BLOCKED_ON_USER;
  const recoveringGatelessWrap = leavingGateWait && task.phase === PHASE.WRAP && task.gate === GATE.NONE && status === TASK_STATUS.ACTIVE;
  if (leavingGateWait && !recoveringGatelessWrap) {
    if (!auditedInput(input)) {
      throw new Error("Cancelling a human-gate wait requires --mode audited, --reason, and --source (e.g. the user's rejection message)");
    }
    task.evidence.push(diagnosticEvidence(input.source, `Cancelled gate wait at ${task.gate}: ${input.reason}`, recordedAt));
  }
  if (status === TASK_STATUS.PAUSED && task.status === TASK_STATUS.ACTIVE) {
    if (!auditedInput(input)) throw new Error("Pausing an active task requires --mode audited, --reason, and --source");
    task.evidence.push(diagnosticEvidence(input.source, `Paused while active: ${input.reason}`, recordedAt));
  }
  if (status === TASK_STATUS.BLOCKED_ON_USER) {
    if (task.gate === GATE.NONE) throw new Error("Phase wrap has no human gate; continue wrap and finish with task transition --to done or task archive");
    const errors = checkGate(input.root, state, id, task.gate).filter((item) => item.level === DIAGNOSTIC_LEVEL.ERROR);
    if (errors.length) throw new Error(`Gate is not ready: ${errors.map((item) => `${item.code}: ${item.message}`).join("; ")}`);
  }
  if (leavingGateWait) delete task.legacyG2Wait;
  task.status = status;
  task.updatedAt = recordedAt;
  return task;
};

/** Create or update an execution item. input: status, label, dependsOn[], ownedPaths[] (undefined leaves an existing field unchanged). */
export const setItem = (task, itemId, input, recordedAt = new Date().toISOString()) => {
  const { status, label, dependsOn, ownedPaths } = input;
  if (!task || !itemId || !ITEM_STATUSES.includes(status)) throw new Error("task item requires active task id, item id, and valid --status");
  const item = task.tasks.find((entry) => entry.id === itemId);
  if (item) {
    item.status = status;
    if (label !== undefined) item.label = label;
    if (dependsOn) item.dependsOn = dependsOn;
    if (ownedPaths) item.ownedPaths = ownedPaths;
  } else task.tasks.push({ id: itemId, label: label ?? itemId, status, ...(dependsOn ? { dependsOn } : {}), ...(ownedPaths ? { ownedPaths } : {}) });
  readyTaskItems(task);
  task.updatedAt = recordedAt;
  return task;
};

/** Mark an execution item done with its integration evidence. input: integrationCommit, commitSha, assignmentId.
 * Returns { task, alreadyDone } and leaves the task untouched when the item was already done. */
export const completeItem = (task, itemId, input, recordedAt = new Date().toISOString()) => {
  const item = task.tasks?.find((entry) => entry.id === itemId);
  if (!item) throw new Error(`Unknown canonical item ${itemId}`);
  if (item.status === ITEM_STATUS.DONE) return { task, alreadyDone: true };
  if (!input?.integrationCommit || !input?.commitSha) throw new Error("Missing verified integration commit");
  item.status = ITEM_STATUS.DONE;
  const source = `Git integration ${input.integrationCommit} for ${input.assignmentId}; worker commit ${input.commitSha}`;
  task.evidence.push({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source, recordedAt });
  task.updatedAt = recordedAt;
  return { task, alreadyDone: false };
};

/** Create or update a decision. input: status, label, resolution (undefined leaves an existing field unchanged). */
export const setDecision = (task, decisionId, input, recordedAt = new Date().toISOString()) => {
  const { status, label, resolution } = input;
  if (!task || !decisionId || !DECISION_STATUSES.includes(status)) throw new Error("decision set requires active task id, decision id, and valid --status");
  const current = task.decisions.find((entry) => entry.id === decisionId);
  if (current) {
    current.status = status;
    if (label !== undefined) current.label = label;
    if (resolution !== undefined) current.resolution = resolution;
  } else task.decisions.push({ id: decisionId, label: label ?? decisionId, status, resolution });
  task.updatedAt = recordedAt;
  return task;
};

/** Append non-approval evidence. input: kind, result, gate, area, source, detail (the wrapper supplies the default source). */
export const addEvidence = (task, input, recordedAt = new Date().toISOString()) => {
  const { kind, result, gate, area, source, detail } = input;
  if (!task || !ADDABLE_EVIDENCE_KINDS.includes(kind) || !EVIDENCE_RESULTS.includes(result)) {
    throw new Error("evidence add requires active task id, non-approval --kind, and valid --result; approvals use gate approve");
  }
  if (area && !task.areas.includes(area)) throw new Error(`Evidence area must belong to task.areas: ${area}`);
  if (VERIFICATION_EVIDENCE_KINDS.includes(kind) && task.areas.length > 1 && !area) {
    throw new Error("Test and lint evidence for multi-area tasks requires --area");
  }
  task.evidence.push({ kind, gate, area, result, source, detail, recordedAt });
  task.updatedAt = recordedAt;
  return task;
};

/** Add or update a task's entry (and its prerequisites) in a feature manifest. */
export const upsertFeatureMember = (feature, taskId, dependsOn) => {
  const entry = feature.tasks.find((item) => item.id === taskId);
  if (entry) entry.dependsOn = dependsOn; else feature.tasks.push({ id: taskId, dependsOn });
  return feature;
};

/** Link an active task to a feature. `listFeatures` lazily returns every feature manifest (for the one-feature-per-task rule).
 * input: featureId, taskId (for the error text), dependsOn[]. Mutates the manifest and the task; returns the task. */
export const linkFeatureTask = (feature, task, listFeatures, input, recordedAt = new Date().toISOString()) => {
  if (!feature || !task) throw new Error(`Unknown feature or active task: ${input.featureId}/${input.taskId}`);
  if (task.featureId && task.featureId !== feature.id) throw new Error(`Task belongs to another feature: ${task.id}`);
  const claimedElsewhere = listFeatures().some((other) => other.id !== feature.id && other.tasks.some((entry) => entry.id === task.id));
  if (claimedElsewhere) throw new Error(`Task belongs to another feature: ${task.id}`);
  upsertFeatureMember(feature, task.id, input.dependsOn ?? []);
  task.featureId = feature.id;
  task.updatedAt = recordedAt;
  return task;
};

/** Reject finishing a task whose feature manifest entry is missing or whose prerequisite tasks are not done. */
export const assertFeaturePrerequisites = (state, task, feature) => {
  if (!task) throw new Error("Unknown active task");
  if (!task.featureId) return;
  const member = feature?.tasks.find((entry) => entry.id === task.id);
  if (!member) throw new Error(`Task is missing from feature manifest: ${task.id}`);
  const waitingOn = member.dependsOn.filter((dependency) => (state.tasks[dependency] ?? state.archive?.[dependency])?.status !== TASK_STATUS.DONE);
  if (waitingOn.length) throw new Error(`Feature prerequisites incomplete for ${task.id}: ${waitingOn.join(", ")}`);
};

export const recordLesson = (task, lesson, recordedAt = new Date().toISOString()) => { if (task.phase !== PHASE.WRAP || task.status !== TASK_STATUS.ACTIVE) throw new Error(`Lessons can only be recorded during active wrap: ${task.id}`); const current = task.lessons?.find((item) => item.id === lesson.id); const next = { ...lesson, taskId: task.id, recordedAt }; validateLesson(task.id, next); if (current) { const strip = (item) => { const { recordedAt, ...rest } = item; return rest; }; if (JSON.stringify(strip(current)) === JSON.stringify(strip(next))) return current; throw new Error(`Lesson already exists with different content: ${task.id}/${lesson.id}`); } task.lessons ??= []; task.lessons.push(next); task.lessonDisposition = { status: LESSON_DISPOSITION.CAPTURED, source: lesson.source, recordedAt }; task.updatedAt = recordedAt; return next; };
export const recordNoLessons = (task, reason, source, recordedAt = new Date().toISOString()) => { if (task.phase !== PHASE.WRAP || task.status !== TASK_STATUS.ACTIVE) throw new Error(`Lesson disposition can only be recorded during active wrap: ${task.id}`); audited(reason, source); if (task.lessons?.length) throw new Error(`Task already has captured lessons: ${task.id}`); task.lessonDisposition = { status: LESSON_DISPOSITION.NONE, reason, source, recordedAt }; task.updatedAt = recordedAt; };

const lessonEntry = (lesson) => ({ id: lesson.id, taskId: lesson.taskId, areas: lesson.areas, summary: lesson.summary, prevention: lesson.prevention, source: lesson.source, recordedAt: lesson.recordedAt });
export const lessonStateDigest = (state) => digest(JSON.stringify({ active: Object.values(state.tasks).flatMap((task) => task.lessons ?? []).sort((a, b) => `${a.taskId}:${a.id}`.localeCompare(`${b.taskId}:${b.id}`)), archive: Object.values(state.archive ?? {}).map((item) => ({ id: item.id, digest: item.digest, lessonCount: item.lessonCount })).sort((a, b) => a.id.localeCompare(b.id)) }));
export const createLessonIndex = (lessons, sourceDigest) => ({ schemaVersion: 1, sourceDigest: sourceDigest ?? digest(JSON.stringify(lessons)), lessons: lessons.map(lessonEntry).sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || a.taskId.localeCompare(b.taskId) || a.id.localeCompare(b.id)) });
const allLessons = (root, state) => [...Object.values(state.tasks).flatMap((task) => task.lessons ?? []), ...Object.keys(state.archive ?? {}).flatMap((id) => loadTask(root, id, state)?.lessons ?? [])];
export const rebuildLessonIndex = (root, state = loadState(root)) => { const index = createLessonIndex(allLessons(root, state), lessonStateDigest(state)); assertNoSymlinkPath(root, ".agents/data/lessons/index.json"); writeAtomic(lessonIndexPath(root), `${JSON.stringify(index, null, 2)}\n`); return index; };
const tokens = (value) => [...new Set(value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((item) => item.length > 1))];
export const searchLessons = (root, state, query, areas = [], limit = LESSON_SEARCH_DEFAULT_LIMIT) => { const path = lessonIndexPath(root); assertNoSymlinkPath(root, ".agents/data/lessons/index.json"); if (!existsSync(path)) { const hasLessons = Object.values(state.tasks).some((task) => Boolean(task.lessons?.length)) || Object.values(state.archive ?? {}).some((task) => task.lessonCount > 0); if (!hasLessons) return []; throw new Error("Lesson index is missing; run state.mjs lesson rebuild"); } const index = parseJsonFile(path, "Lesson index", "run state.mjs lesson rebuild"); if (index.schemaVersion !== 1 || !Array.isArray(index.lessons) || index.sourceDigest !== lessonStateDigest(state)) throw new Error("Lesson index is stale; run state.mjs lesson rebuild"); const queryTokens = tokens(query); const areaSet = new Set(areas.map((area) => area.toLocaleLowerCase())); return index.lessons.map((item) => { const haystack = new Set(tokens(`${item.summary} ${item.prevention} ${item.taskId} ${item.areas.join(" ")}`)); const areaScore = item.areas.some((area) => areaSet.has(area.toLocaleLowerCase())) ? 100 : 0; const tokenScore = queryTokens.filter((token) => haystack.has(token)).length; return { item, score: tokenScore + areaScore }; }).filter(({ score }) => score > 0 || (!queryTokens.length && !areaSet.size)).sort((a, b) => b.score - a.score || b.item.recordedAt.localeCompare(a.item.recordedAt)).slice(0, Math.max(1, Math.min(limit, LESSON_SEARCH_MAX_LIMIT))).map(({ item }) => item); };

export const listTaskSummaries = (state, options = {}) => { const active = Object.values(state.tasks).map((task) => ({ id: task.id, title: task.title, phase: task.phase, gate: task.gate, status: task.status, risk: task.risk, areas: task.areas, updatedAt: task.updatedAt, source: SUMMARY_SOURCE.ACTIVE })); const archived = options.includeArchive ? Object.values(state.archive ?? {}).map((task) => ({ id: task.id, title: task.title, phase: task.phase, gate: task.gate, status: task.status, risk: task.risk, areas: task.areas, updatedAt: task.updatedAt, source: SUMMARY_SOURCE.ARCHIVE })) : []; const queryTokens = tokens(options.query ?? ""); const statusSet = new Set(options.statuses ?? []); const filtered = [...active, ...archived].filter((item) => (!statusSet.size || statusSet.has(item.status)) && (!queryTokens.length || queryTokens.every((token) => tokens(`${item.id} ${item.title} ${item.areas.join(" ")}`).includes(token)))).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)); const cursor = Math.max(0, options.cursor ?? 0); const limit = Math.max(1, Math.min(options.limit ?? TASK_LIST_DEFAULT_LIMIT, TASK_LIST_MAX_LIMIT)); const items = filtered.slice(cursor, cursor + limit); return { items, nextCursor: cursor + items.length < filtered.length ? String(cursor + items.length) : null, total: filtered.length }; };

export const workplanScope = (item) => { const parts = [item.ownedPaths?.length ? `owns: ${item.ownedPaths.join(", ")}` : "", item.dependsOn?.length ? `after: ${item.dependsOn.join(", ")}` : ""].filter(Boolean); return parts.length ? ` — ${parts.join(" · ")}` : ""; };
export const renderWorkplan = (task) => { const decisions = task.decisions.length ? task.decisions.map((item) => `- [${item.status === DECISION_STATUS.APPROVED ? "x" : " "}] ${item.id} — ${item.label}${item.resolution ? ` — ${item.resolution}` : ""}`).join("\n") : "- None"; const tasks = task.tasks.length ? task.tasks.map((item) => `- [${item.status === ITEM_STATUS.DONE ? "x" : item.status === ITEM_STATUS.IN_PROGRESS ? "~" : " "}] ${item.id} — ${item.label}${workplanScope(item)}`).join("\n") : "- None"; const lifecycle = [`- Status: \`${task.status}\``, task.handoff ? `- Handoff: \`${task.handoff.kind}\` — ${task.handoff.reason}` : "", task.closure ? `- Closure: ${task.closure.reason}` : "", task.predecessorTaskId ? `- Predecessor: \`${task.predecessorTaskId}\`` : "", task.successorTaskId ? `- Successor: \`${task.successorTaskId}\`` : "", task.lessonDisposition ? `- Lessons: \`${task.lessonDisposition.status}\`` : ""].filter(Boolean).join("\n"); return `# Workplan — ${task.title} (\`${task.id}\`)\n\n> Generated from canonical JSON state.\n\n## Lifecycle\n${lifecycle}\n\n## 🧩 Decisions (Approve plan — before implementation)\n${decisions}\n\n## 🧩 Tasks (Review implementation — work items)\n${tasks}\n`; };
export const renderViews = (root, state = loadState(root), selected = Object.values(state.tasks)) => { for (const task of selected) { if (!task.artifacts.workplan) continue; assertNoSymlinkPath(root, task.artifacts.workplan); writeAtomic(join(resolve(root), task.artifacts.workplan), renderWorkplan(task)); } };

const safeArtifactTarget = (root, path) => { assertNoSymlinkPath(root, path); return join(resolve(root), path); };
const artifactContent = (root, path) => { if (!path) return undefined; try { const target = safeArtifactTarget(root, path); return existsSync(target) ? readFileSync(target, "utf8") : undefined; } catch { return undefined; } /* intentional: unreadable/unsafe artifact is treated as absent */ };
const artifactDiagnostics = (root, task, names) => names.flatMap((name) => { const path = task.artifacts[name]; if (!path) return [{ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.ARTIFACT_REFERENCE, message: `${name} artifact is not referenced` }]; try { return existsSync(safeArtifactTarget(root, path)) ? [] : [{ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.ARTIFACT_MISSING, message: `${path} does not exist` }]; } catch (error) { return [{ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.ARTIFACT_UNSAFE, message: error instanceof Error ? error.message : String(error) }]; } });
export const checkGate = (root, state, taskId, gate) => { const task = state.tasks[taskId]; if (!task) return [{ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.TASK_UNKNOWN, message: `Unknown active task: ${taskId}` }]; const diagnostics = []; if (task.gate !== gate) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.GATE_STATE, message: `Task is at ${task.gate}, not ${gate}` }); if (CLOSED_TASK_STATUSES.includes(task.status)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.TASK_TERMINAL, message: `Terminal task cannot approve ${gate}` }); if (task.handoff) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.TASK_HANDOFF, message: `Task has unresolved handoff: ${task.handoff.reason}` }); if (task.id !== taskId) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.TASK_ID, message: "Task key and id differ" }); if (!task.title.trim() || !task.areas.length) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.TASK_FIELDS, message: "Task title and affected areas are required" }); if (gate === GATE.G0_CONFIRM) { diagnostics.push(...artifactDiagnostics(root, task, [ARTIFACT.INTENT])); const content = artifactContent(root, task.artifacts.intent); if (content !== undefined) for (const heading of ["## 📋 Problem", "## 🗺️ Affected areas", "## 💭 Assumptions", "## ❓ Open questions", "## 🎯 Scope"]) if (!content.includes(heading)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.INTENT_HEADING, message: `Intent is missing ${heading}` }); } if (gate === GATE.G1_REVIEW) { diagnostics.push(...artifactDiagnostics(root, task, ARTIFACTS)); diagnostics.push(...transitionDiagnostics(task, PHASE.BUILD).filter((item) => item.code === DIAGNOSTIC_CODE.UNRESOLVED_DECISION)); const content = artifactContent(root, task.artifacts.design); if (content !== undefined) for (const heading of ["## 🧩 Solution per affected area", "## 📌 Spec traceability", "## 🔗 Cross-service contracts", "## ⚠️ Risks / edge cases"]) if (!content.includes(heading)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.DESIGN_HEADING, message: `Design is missing ${heading}` }); diagnostics.push(...partitionDiagnostics(task, { strict: loopPartitionStrict(root) })); } if (gate === GATE.G2_CODEREVIEW) { diagnostics.push(...artifactDiagnostics(root, task, ARTIFACTS)); if (task.tasks.some((item) => !SETTLED_ITEM_STATUSES.includes(item.status))) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.TASKS_OPEN, message: "Build tasks remain open" }); for (const area of task.areas) if (!hasAreaVerification(task, area)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.VERIFY_EVIDENCE, message: `Latest post-G1 verification evidence must pass for affected area: ${area}` }); if (!hasReview(task)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.REVIEW_EVIDENCE, message: "Latest post-G1 code-review evidence must pass" }); const bounds = repairBounds(task); if (!isLegacyG2Wait(task) && (bounds.verifyExhausted || bounds.reviewExhausted)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.ERROR, code: DIAGNOSTIC_CODE.REPAIR_BOUND, message: "Repair bound exhausted; record a durable handoff instead of presenting G2" }); } if (!diagnostics.some((item) => item.level === DIAGNOSTIC_LEVEL.ERROR)) diagnostics.push({ level: DIAGNOSTIC_LEVEL.INFO, code: DIAGNOSTIC_CODE.GATE_OK, message: `${gate} checks passed for ${taskId}` }); return diagnostics; };
const gateTarget = { [GATE.G0_CONFIRM]: PHASE.PLAN, [GATE.G1_REVIEW]: PHASE.BUILD, [GATE.G2_CODEREVIEW]: PHASE.WRAP };
export const approveAndAdvance = (root, state, taskId, gate, source, recordedAt = new Date().toISOString()) => { const task = state.tasks[taskId]; if (!task) throw new Error(`Unknown active task: ${taskId}`); if (CLOSED_TASK_STATUSES.includes(task.status) || task.handoff) throw new Error(`Terminal or handed-off task cannot approve ${gate}`); const target = gateTarget[gate]; if (!target) throw new Error(`Gate ${gate} cannot be approved`); if (task.phase === target) return { task, nextAction: nextAction(task, root), idempotent: true }; if (task.gate !== gate || task.status !== TASK_STATUS.BLOCKED_ON_USER) throw new Error(`Task must be blocked_on_user at ${gate}`); const errors = checkGate(root, state, taskId, gate).filter((item) => item.level === DIAGNOSTIC_LEVEL.ERROR); if (errors.length) throw new Error(errors.map((item) => item.message).join("; ")); task.evidence.push({ kind: EVIDENCE_KIND.APPROVAL, gate, result: EVIDENCE_RESULT.PASS, source, recordedAt }); transitionTask(state, taskId, target); return { task, nextAction: nextAction(task, root), idempotent: false }; };
export const formatDiagnostics = (diagnostics) => diagnostics.map((item) => `${item.level} ${item.code}: ${item.message}`).join("\n");

const oneLine = (value) => value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").replace(/ACTION\s+REQUIRED/gi, "ACTION-REQUIRED").trim();
const markdownText = (value) => oneLine(value).replace(/([\\`*_{}\[\]()<>#+.!|>~])/g, "\\$1");
const gateMeta = { [GATE.G0_CONFIRM]: { icon: "🟢", title: "Review step · Confirm requirements", action: "Reply `ok` to confirm requirements, or state changes." }, [GATE.G1_REVIEW]: { icon: "🔵", title: "Review step · Approve plan", action: "Reply `approve` to approve the plan and start implementation, or state decision changes." }, [GATE.G2_CODEREVIEW]: { icon: "🟣", title: "Review step · Review implementation", action: "Approve the implementation to complete the task, or point out what to fix." } };
export const gateView = (task, diagnostics) => { if (task.gate === GATE.NONE) throw new Error(`Task has no human gate: ${task.id}`); const errors = diagnostics.filter((item) => item.level === DIAGNOSTIC_LEVEL.ERROR); if (errors.length) throw new Error(errors.map((item) => item.message).join("; ")); const meta = gateMeta[task.gate]; const counts = (items) => items.reduce((result, item) => ({ ...result, [item.status]: (result[item.status] ?? 0) + 1 }), {}); return { schemaVersion: 1, gate: task.gate, icon: meta.icon, title: meta.title, action: meta.action, task: { id: task.id, title: oneLine(task.title), status: task.status, risk: task.risk, areas: task.areas }, artifacts: Object.entries(task.artifacts).flatMap(([name, path]) => path ? [{ name: oneLine(name), path: oneLine(path) }] : []), decisions: counts(task.decisions), execution: counts(task.tasks), evidence: task.evidence.filter((item) => [EVIDENCE_KIND.TEST, EVIDENCE_KIND.LINT, EVIDENCE_KIND.REVIEW].includes(item.kind)).slice(-5).map((item) => ({ kind: item.kind, result: item.result, source: oneLine(item.source) })), diagnostics: diagnostics.filter((item) => item.level !== DIAGNOSTIC_LEVEL.INFO).map((item) => ({ level: item.level, code: item.code, message: oneLine(item.message) })) }; };
const markdownLinkTarget = (value) => encodeURI(value).replace(/[()#?]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
export const formatGateView = (task, diagnostics, format = /** @type {string} */ (OUTPUT_FORMAT.MARKDOWN)) => { const view = gateView(task, diagnostics); if (format === OUTPUT_FORMAT.JSON) return `${JSON.stringify(view, null, 2)}\n`; const artifacts = view.artifacts.length ? view.artifacts.map((item) => format === OUTPUT_FORMAT.MARKDOWN ? `- **${markdownText(item.name)}:** [${markdownText(item.path)}](${markdownLinkTarget(item.path)})` : `- ${item.name}: ${item.path}`).join("\n") : "- none"; const decisions = Object.entries(view.decisions).map(([status, count]) => `${count} ${status}`).join(" · ") || "none"; const execution = Object.entries(view.execution).map(([status, count]) => `${count} ${status}`).join(" · ") || "none"; const evidence = view.evidence.length ? view.evidence.map((item) => `- ${item.kind}: ${item.result} — ${format === OUTPUT_FORMAT.MARKDOWN ? markdownText(item.source) : item.source}`).join("\n") : "- none yet"; const warnings = view.diagnostics.length ? `\n\n${view.diagnostics.map((item) => `- ${item.level} ${item.code}: ${format === OUTPUT_FORMAT.MARKDOWN ? markdownText(item.message) : item.message}`).join("\n")}` : ""; if (format === OUTPUT_FORMAT.PLAIN) return [`[IMPORTANT] ${view.icon} ${view.title}`, `Task: ${view.task.id} — ${view.task.title}`, `Status: ${view.task.status} · Risk: ${view.task.risk} · Areas: ${view.task.areas.join(", ")}`, "", "Review artifacts", artifacts, "", `Decisions: ${decisions}`, `Execution: ${execution}`, "Evidence", evidence, warnings, "", `ACTION REQUIRED -> ${oneLine(view.action)}`].join("\n").replace(/\n{3,}/g, "\n\n") + "\n"; return ["> [!IMPORTANT]", `> ${view.icon} **${view.title}**`, `> **Task:** \`${view.task.id}\` — ${markdownText(view.task.title)}`, `> **Status:** \`${view.task.status}\` · **Risk:** \`${view.task.risk}\` · **Areas:** ${view.task.areas.map((area) => `\`${markdownText(area)}\``).join(", ")}`, "", "### Review artifacts", artifacts, "", `**Decisions:** ${decisions}  `, `**Execution:** ${execution}`, "", "### Verification evidence", evidence, warnings, "", `> **ACTION REQUIRED →** ${view.action}`].join("\n").replace(/\n{3,}/g, "\n\n") + "\n"; };
