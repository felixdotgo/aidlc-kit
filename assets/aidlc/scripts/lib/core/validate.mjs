/**
 * Responsibility: schema validation of tasks, lessons, archive summaries and the whole workflow state.
 * Every validator throws an Error with a stable message and returns nothing (validateState returns its input).
 */
/** @typedef {import("./types.mjs").LessonDisposition} LessonDisposition */
/** @typedef {import("./types.mjs").Handoff} Handoff */
/** @typedef {import("./types.mjs").Decision} Decision */
/** @typedef {import("./types.mjs").Evidence} Evidence */
/** @typedef {import("./types.mjs").ArchiveSummary} ArchiveSummary */
/** @typedef {import("./types.mjs").Task} Task */
import { isAbsolute, normalize } from "node:path";
import {
  CLOSED_TASK_STATUSES, DECISION_STATUS, DECISION_STATUSES, EVIDENCE_KIND, EVIDENCE_KINDS, EVIDENCE_RESULTS, GATE, GATES, ID_PATTERN,
  ITEM_STATUSES, LANGUAGES, LESSON_DISPOSITION, LESSON_DISPOSITIONS, HANDOFF_KINDS, PHASE, PHASES, RISK_LEVELS,
  SUPPORTED_STATE_SCHEMA_VERSIONS, TASK_COMMIT_FIELDS, TASK_STATUS, TASK_STATUSES, TASK_TRACKS, TASK_TYPES, TERMINAL_TASK_STATUSES
} from "../constants/index.mjs";
import { archiveRecordPath } from "./archive.mjs";
import { readyTaskItems } from "./items.mjs";
import { COMMIT_PATTERN, invalidAreas, iso, ownEntry, phaseGate, text } from "./shared.mjs";

/** Schema version from which the archive catalog is required. */
const ARCHIVE_SCHEMA_VERSION = 3;
/** Schema version from which legacy G2 wait markers are allowed. */
const LEGACY_WAIT_SCHEMA_VERSION = 4;
const ARCHIVE_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const PATH_SEPARATOR = process.platform === "win32" ? "\\" : "/";
const TASK_ARTIFACT_ROOT_SEGMENTS = [".agents", "data", "tasks"];

const isPlainObject = (/** @type {any} */ value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Validate one lesson record of task `taskId`. */
export const validateLesson = (/** @type {string} */ taskId, /** @type {any} */ lesson) => {
  const invalid = !lesson
    || !ID_PATTERN.test(lesson.id)
    || lesson.taskId !== taskId
    || invalidAreas(lesson.areas)
    || !text(lesson.summary)
    || !text(lesson.prevention)
    || !text(lesson.example)
    || !text(lesson.promotion)
    || !text(lesson.source)
    || !iso(lesson.recordedAt);
  if (invalid) throw new Error(`Invalid lesson: ${taskId}`);
};

const assertTaskIdentity = (/** @type {string} */ id, /** @type {Task} */ task) => {
  if (!ID_PATTERN.test(id)) throw new Error(`Invalid task id: ${id}`);
  const invalidState = !task
    || task.id !== id
    || !PHASES.includes(task.phase)
    || !GATES.includes(task.gate)
    || task.gate !== phaseGate(task.phase);
  if (invalidState) throw new Error(`Invalid task state: ${id}`);
  const invalidCollections = !Array.isArray(task.decisions)
    || !Array.isArray(task.tasks)
    || !Array.isArray(task.evidence)
    || (task.lessons !== undefined && !Array.isArray(task.lessons));
  if (invalidCollections) throw new Error(`Invalid task collections: ${id}`);
  const invalidFields = !task.title
    || !TASK_TYPES.includes(task.type)
    || !TASK_STATUSES.includes(task.status)
    || (task.phase === PHASE.DONE) !== (task.status === TASK_STATUS.DONE);
  if (invalidFields) throw new Error(`Invalid task fields: ${id}`);
  if (!LANGUAGES.includes(task.language) || !RISK_LEVELS.includes(task.risk) || invalidAreas(task.areas)) {
    throw new Error(`Invalid task language, risk, or areas: ${id}`);
  }
  if (task.track !== undefined && !TASK_TRACKS.includes(task.track)) throw new Error(`Invalid task track: ${id}`);
};

const invalidDecision = (/** @type {Decision} */ item) => {
  return !item.id
    || !item.label
    || !DECISION_STATUSES.includes(item.status)
    || (item.status === DECISION_STATUS.CHANGED && !item.resolution);
};

const invalidEvidence = (/** @type {Evidence} */ item) => {
  return !EVIDENCE_KINDS.includes(item.kind)
    || !EVIDENCE_RESULTS.includes(item.result)
    || !item.source
    || !iso(item.recordedAt)
    || (item.area !== undefined && !text(item.area))
    || (item.gate !== undefined && !GATES.includes(item.gate))
    || (item.kind === EVIDENCE_KIND.APPROVAL && (!item.gate || item.gate === GATE.NONE));
};

const assertTaskWork = (/** @type {string} */ id, /** @type {Task} */ task) => {
  if (task.decisions.some(invalidDecision)) throw new Error(`Invalid decisions: ${id}`);
  if (task.featureId !== undefined && !ID_PATTERN.test(task.featureId)) throw new Error(`Invalid feature id: ${id}`);
  if (task.tasks.some((item) => !item.id || !item.label || !ITEM_STATUSES.includes(item.status))) {
    throw new Error(`Invalid execution tasks: ${id}`);
  }
  readyTaskItems(task);
  if (task.evidence.some(invalidEvidence)) throw new Error(`Invalid evidence: ${id}`);
};

const invalidLessonDisposition = (/** @type {Task & { lessonDisposition: LessonDisposition }} */ task) => {
  const disposition = task.lessonDisposition;
  return !LESSON_DISPOSITIONS.includes(disposition.status)
    || !text(disposition.source)
    || !iso(disposition.recordedAt)
    || (disposition.status === LESSON_DISPOSITION.CAPTURED && !(task.lessons?.length))
    || (disposition.status === LESSON_DISPOSITION.NONE && (Boolean(task.lessons?.length) || !text(disposition.reason)));
};

const assertTaskLessons = (/** @type {string} */ id, /** @type {Task} */ task) => {
  const lessonIds = new Set();
  for (const lesson of task.lessons ?? []) {
    validateLesson(id, lesson);
    if (lessonIds.has(lesson.id)) throw new Error(`Duplicate lesson id: ${id}/${lesson.id}`);
    lessonIds.add(lesson.id);
  }
  if (task.lessonDisposition && invalidLessonDisposition(/** @type {Task & { lessonDisposition: LessonDisposition }} */ (task)))
    throw new Error(`Invalid lesson disposition: ${id}`);
};

const invalidHandoff = (/** @type {Task & { handoff: Handoff }} */ task) => {
  return !HANDOFF_KINDS.includes(task.handoff.kind)
    || !text(task.handoff.reason)
    || !text(task.handoff.source)
    || !iso(task.handoff.recordedAt)
    || task.status !== TASK_STATUS.PAUSED;
};

const invalidLegacyG2Wait = (/** @type {Task} */ task) => {
  const marker = task.legacyG2Wait;
  return typeof marker !== "object"
    || Array.isArray(marker)
    || !iso(marker.migratedAt)
    || !text(marker.source)
    || task.phase !== PHASE.BUILD
    || task.gate !== GATE.G2_CODEREVIEW
    || task.status !== TASK_STATUS.BLOCKED_ON_USER;
};

const assertTaskLifecycle = (/** @type {string} */ id, /** @type {Task} */ task) => {
  if (task.handoff && invalidHandoff(/** @type {Task & { handoff: Handoff }} */ (task))) throw new Error(`Invalid task handoff: ${id}`);
  if (task.legacyG2Wait !== undefined && invalidLegacyG2Wait(task)) throw new Error(`Invalid legacy G2 wait marker: ${id}`);
  if ((CLOSED_TASK_STATUSES.includes(task.status)) !== Boolean(task.closure)) throw new Error(`Invalid task closure: ${id}`);
  if (task.closure && (!text(task.closure.reason) || !text(task.closure.source) || !iso(task.closure.recordedAt))) {
    throw new Error(`Invalid task closure: ${id}`);
  }
  if ((task.status === TASK_STATUS.SUPERSEDED) !== Boolean(task.successorTaskId)
    || (task.status === TASK_STATUS.CLOSED && task.successorTaskId)) {
    throw new Error(`Invalid task successor: ${id}`);
  }
  if (task.predecessorTaskId !== undefined && !text(task.predecessorTaskId)) throw new Error(`Invalid task predecessor: ${id}`);
  for (const field of TASK_COMMIT_FIELDS) {
    if (/** @type {Record<string, any>} */ (task)[field] !== undefined
      && !(typeof /** @type {Record<string, any>} */ (task)[field] === "string"
        && COMMIT_PATTERN.test(/** @type {Record<string, any>} */ (task)[field]))) {
      throw new Error(`Invalid task ${field}: ${id}`);
    }
  }
};

const unsafeArtifactPath = (/** @type {string} */ path) => {
  const cleaned = normalize(path);
  const required = `${TASK_ARTIFACT_ROOT_SEGMENTS.join(PATH_SEPARATOR)}${PATH_SEPARATOR}`;
  return isAbsolute(cleaned)
    || cleaned === ".."
    || cleaned.startsWith(`..${PATH_SEPARATOR}`)
    || !cleaned.startsWith(required);
};

const assertTaskArtifacts = (/** @type {string} */ id, /** @type {Task} */ task) => {
  for (const path of Object.values(task.artifacts ?? {})) {
    if (path && unsafeArtifactPath(path)) throw new Error(`Invalid artifact path for ${id}: ${path}`);
  }
};

/** Validate one active task record stored under key `id`. */
export const validateTask = (/** @type {string} */ id, /** @type {Task} */ task) => {
  assertTaskIdentity(id, task);
  assertTaskWork(id, task);
  assertTaskLessons(id, task);
  assertTaskLifecycle(id, task);
  assertTaskArtifacts(id, task);
};

const validateArchiveSummary = (/** @type {string} */ id, /** @type {ArchiveSummary} */ item) => {
  const invalid = !ID_PATTERN.test(id)
    || !item
    || item.id !== id
    || !text(item.title)
    || !TASK_TYPES.includes(item.type)
    || !PHASES.includes(item.phase)
    || !GATES.includes(item.gate)
    || item.gate !== phaseGate(item.phase)
    || !TERMINAL_TASK_STATUSES.includes(item.status)
    || !RISK_LEVELS.includes(item.risk)
    || invalidAreas(item.areas)
    || item.record !== archiveRecordPath(id)
    || !ARCHIVE_DIGEST_PATTERN.test(item.digest)
    || !Number.isInteger(item.lessonCount)
    || item.lessonCount < 0
    || !iso(item.createdAt)
    || !iso(item.updatedAt);
  if (invalid) throw new Error(`Invalid archived task summary: ${id}`);
  const invalidLinks = (item.status === TASK_STATUS.SUPERSEDED) !== Boolean(item.successorTaskId)
    || (item.status === TASK_STATUS.CLOSED && item.successorTaskId)
    || (item.predecessorTaskId !== undefined && !text(item.predecessorTaskId));
  if (invalidLinks) throw new Error(`Invalid archived task links: ${id}`);
};

const assertStateShape = (/** @type {any} */ value) => {
  if (!isPlainObject(value)) throw new Error("Workflow state must be an object");
  const version = Number(value.schemaVersion);
  if (!SUPPORTED_STATE_SCHEMA_VERSIONS.includes(version) || !isPlainObject(value.tasks)) {
    throw new Error("Unsupported workflow state schema");
  }
  if (version >= ARCHIVE_SCHEMA_VERSION && !isPlainObject(value.archive)) throw new Error("Schema v3+ requires an archive catalog");
  if (version < ARCHIVE_SCHEMA_VERSION && value.archive !== undefined) {
    throw new Error("Legacy workflow state cannot contain an archive catalog");
  }
  if (version < LEGACY_WAIT_SCHEMA_VERSION && Object.values(value.tasks).some((task) => task?.legacyG2Wait !== undefined)) {
    throw new Error("Legacy G2 wait markers require schema v4");
  }
};

/** Reject broken successor/predecessor links and successor cycles across active and archived tasks. */
const assertSuccessorLinks = (/** @type {Record<string, any>} */ references) => {
  for (const [id, item] of Object.entries(references)) {
    if (item.successorTaskId) {
      const successor = ownEntry(references, item.successorTaskId);
      if (!successor || successor.id === id || successor.predecessorTaskId !== id) throw new Error(`Invalid successor link: ${id}`);
    }
    if (item.predecessorTaskId) {
      const predecessor = ownEntry(references, item.predecessorTaskId);
      const brokenPredecessor = !predecessor
        || predecessor.id === id
        || predecessor.status !== TASK_STATUS.SUPERSEDED
        || predecessor.successorTaskId !== id;
      if (brokenPredecessor) throw new Error(`Invalid predecessor link: ${id}`);
    }
    const seen = new Set([id]);
    let cursor = item;
    while (cursor.successorTaskId) {
      if (seen.has(cursor.successorTaskId)) throw new Error(`Cyclic successor link: ${id}`);
      seen.add(cursor.successorTaskId);
      cursor = ownEntry(references, cursor.successorTaskId);
    }
  }
};

/** Validate a whole workflow state (active tasks, archive catalog, links); returns `value`. */
export const validateState = (/** @type {any} */ value) => {
  assertStateShape(value);
  for (const [id, task] of Object.entries(value.tasks)) validateTask(id, task);
  for (const [id, item] of Object.entries(value.archive ?? {})) {
    if (ownEntry(value.tasks, id)) throw new Error(`Task exists in active and archive state: ${id}`);
    validateArchiveSummary(id, item);
  }
  assertSuccessorLinks({ ...(value.archive ?? {}), ...value.tasks });
  return value;
};
