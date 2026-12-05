/**
 * Responsibility: recording lessons and lesson dispositions on a task, and the lesson index (rebuild and search).
 */
/** @typedef {import("./types.mjs").Lesson} Lesson */
/** @typedef {import("./types.mjs").Task} Task */
/** @typedef {import("./types.mjs").State} State */
import { existsSync } from "node:fs";
import { LESSON_DISPOSITION, PHASE, TASK_STATUS } from "../constants/index.mjs";
import { assertNoSymlinkPath, writeProjection } from "../fs-safe.mjs";
import { LESSON_INDEX_REL, lessonIndexPath } from "./paths.mjs";
import { loadState, loadTask } from "./persist.mjs";
import { audited, digest, parseJsonFile, tokens } from "./shared.mjs";
import { validateLesson } from "./validate.mjs";

const LESSON_SEARCH_DEFAULT_LIMIT = 5;
const LESSON_SEARCH_MAX_LIMIT = 20;
/** Score added to a lesson that shares an area with the search. */
const AREA_MATCH_SCORE = 100;
/** Lesson index schema version. */
const LESSON_INDEX_SCHEMA_VERSION = 1;
const LESSON_INDEX_LABEL = "Lesson index";
const LESSON_INDEX_RECOVERY = "run state.mjs lesson rebuild";

const withoutRecordedAt = (/** @type {Lesson} */ item) => {
  const { recordedAt, ...rest } = item;
  return rest;
};

/** Record a lesson on an active wrap-phase task; an identical repeat returns the existing lesson. */
export const recordLesson = (/** @type {Task} */ task, /** @type {Lesson} */ lesson, recordedAt = new Date().toISOString()) => {
  if (task.phase !== PHASE.WRAP || task.status !== TASK_STATUS.ACTIVE) {
    throw new Error(`Lessons can only be recorded during active wrap: ${task.id}`);
  }
  const current = task.lessons?.find((item) => item.id === lesson.id);
  const next = { ...lesson, taskId: task.id, recordedAt };
  validateLesson(task.id, next);
  if (current) {
    if (JSON.stringify(withoutRecordedAt(current)) === JSON.stringify(withoutRecordedAt(next))) return current;
    throw new Error(`Lesson already exists with different content: ${task.id}/${lesson.id}`);
  }
  task.lessons ??= [];
  task.lessons.push(next);
  task.lessonDisposition = { status: LESSON_DISPOSITION.CAPTURED, source: lesson.source, recordedAt };
  task.updatedAt = recordedAt;
  return next;
};

/** Record an explicit "no lessons" disposition on an active wrap-phase task. */
export const recordNoLessons = (
  /** @type {Task} */ task,
  /** @type {string} */ reason,
  /** @type {string} */ source,
  recordedAt = new Date().toISOString()
) => {
  if (task.phase !== PHASE.WRAP || task.status !== TASK_STATUS.ACTIVE) {
    throw new Error(`Lesson disposition can only be recorded during active wrap: ${task.id}`);
  }
  audited(reason, source);
  if (task.lessons?.length) throw new Error(`Task already has captured lessons: ${task.id}`);
  task.lessonDisposition = { status: LESSON_DISPOSITION.NONE, reason, source, recordedAt };
  task.updatedAt = recordedAt;
};

const lessonEntry = (/** @type {Lesson} */ lesson) => ({
  id: lesson.id,
  taskId: lesson.taskId,
  areas: lesson.areas,
  summary: lesson.summary,
  prevention: lesson.prevention,
  source: lesson.source,
  recordedAt: lesson.recordedAt
});

/** Freshness digest of the lessons held by a state (active lessons plus archive summaries). */
export const lessonStateDigest = (/** @type {State} */ state) => {
  const active = Object.values(state.tasks)
    .flatMap((task) => task.lessons ?? [])
    .sort((a, b) => `${a.taskId}:${a.id}`.localeCompare(`${b.taskId}:${b.id}`));
  const archive = Object.values(state.archive ?? {})
    .map((item) => ({ id: item.id, digest: item.digest, lessonCount: item.lessonCount }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return digest(JSON.stringify({ active, archive }));
};

/** Build a lesson index document from lesson records. */
export const createLessonIndex = (/** @type {Lesson[]} */ lessons, /** @type {string} */ sourceDigest) => ({
  schemaVersion: LESSON_INDEX_SCHEMA_VERSION,
  sourceDigest: sourceDigest ?? digest(JSON.stringify(lessons)),
  lessons: lessons
    .map(lessonEntry)
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || a.taskId.localeCompare(b.taskId) || a.id.localeCompare(b.id))
});

const allLessons = (/** @type {string} */ root, /** @type {State} */ state) => [
  ...Object.values(state.tasks).flatMap((task) => task.lessons ?? []),
  ...Object.keys(state.archive ?? {}).flatMap((id) => loadTask(root, id, state)?.lessons ?? [])
];

/** Rebuild and write the lesson index from every active and archived task; returns the index. */
export const rebuildLessonIndex = (/** @type {string} */ root, state = loadState(root)) => {
  const index = createLessonIndex(allLessons(root, state), lessonStateDigest(state));
  assertNoSymlinkPath(root, LESSON_INDEX_REL);
  writeProjection(lessonIndexPath(root), `${JSON.stringify(index, null, 2)}\n`);
  return index;
};

const stateHasLessons = (/** @type {State} */ state) => {
  return Object.values(state.tasks).some((task) => Boolean(task.lessons?.length))
    || Object.values(state.archive ?? {}).some((task) => task.lessonCount > 0);
};

/** Read the lesson index and verify it is current; returns undefined when no index exists and no lessons are recorded. */
const readFreshLessonIndex = (/** @type {string} */ root, /** @type {State} */ state) => {
  const path = lessonIndexPath(root);
  assertNoSymlinkPath(root, LESSON_INDEX_REL);
  if (!existsSync(path)) {
    if (!stateHasLessons(state)) return undefined;
    throw new Error("Lesson index is missing; run state.mjs lesson rebuild");
  }
  const index = parseJsonFile(path, LESSON_INDEX_LABEL, LESSON_INDEX_RECOVERY);
  const stale = index.schemaVersion !== LESSON_INDEX_SCHEMA_VERSION
    || !Array.isArray(index.lessons)
    || index.sourceDigest !== lessonStateDigest(state);
  if (stale) throw new Error("Lesson index is stale; run state.mjs lesson rebuild");
  return index;
};

/** Rank index lessons by query-token and area matches; pure. Lessons with no match are dropped unless nothing was asked. */
export const rankLessons = (/** @type {Lesson[]} */ lessons, /** @type {string} */ query, /** @type {string[]} */ areas, /** @type {number} */ limit) => {
  const queryTokens = tokens(query);
  const areaSet = new Set(areas.map((area) => area.toLocaleLowerCase()));
  return lessons
    .map((/** @type {Lesson} */ item) => {
      const haystack = new Set(tokens(`${item.summary} ${item.prevention} ${item.taskId} ${item.areas.join(" ")}`));
      const areaScore = item.areas.some((area) => areaSet.has(area.toLocaleLowerCase())) ? AREA_MATCH_SCORE : 0;
      const tokenScore = queryTokens.filter((token) => haystack.has(token)).length;
      return { item, score: tokenScore + areaScore };
    })
    .filter(({ score }) => score > 0 || (!queryTokens.length && !areaSet.size))
    .sort((a, b) => b.score - a.score || b.item.recordedAt.localeCompare(a.item.recordedAt))
    .slice(0, Math.max(1, Math.min(limit, LESSON_SEARCH_MAX_LIMIT)))
    .map(({ item }) => item);
};

/** Search the lesson index; throws when the index is missing or stale while lessons exist. */
export const searchLessons = (
  /** @type {string} */ root,
  /** @type {State} */ state,
  /** @type {string} */ query,
  /** @type {string[]} */ areas = [],
  limit = LESSON_SEARCH_DEFAULT_LIMIT
) => {
  const index = readFreshLessonIndex(root, state);
  return index === undefined ? [] : rankLessons(index.lessons, query, areas, limit);
};
