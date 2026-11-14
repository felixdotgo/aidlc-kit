/**
 * Responsibility: loading and saving the state catalog and task records (SQLite source of truth, JSON mirror, archive records).
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { STATE_SCHEMA_VERSION } from "../constants/index.mjs";
import { assertNoSymlinkPath, writeAtomic } from "../fs-safe.mjs";
import {
  dbHasState, loadArchiveFromDb, loadStateFromDb, openStateDb, saveArchiveToDb, saveStateToDb, setDbMeta, sqliteDbPath
} from "../store-sqlite.mjs";
import { archivedSummary, taskRecordContent } from "./archive.mjs";
import { STATE_DB_REL, STATE_FILE_REL, statePath } from "./paths.mjs";
import { digest, parseJsonFile, parseJsonText, terminal } from "./shared.mjs";
import { validateState, validateTask } from "./validate.mjs";

/** Schema version from which terminal tasks move to the archive. */
const ARCHIVE_SCHEMA_VERSION = 3;
/** Meta key recording when the JSON state was imported into SQLite. */
const JSON_IMPORT_META_KEY = "json_import";
const STATE_FILE_LABEL = "AI-DLC state file";
const STATE_FILE_RECOVERY = "restore it from git history or the archive records";

/** A fresh empty state at the current schema version. */
export const emptyState = () => ({ schemaVersion: STATE_SCHEMA_VERSION, tasks: {}, archive: {} });

/** Copy archive records that exist on disk into the database, verifying their digests. */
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

/** Load and validate the state catalog; imports the JSON state into SQLite on first use. */
export const loadState = (root) => {
  assertNoSymlinkPath(root, STATE_DB_REL);
  assertNoSymlinkPath(root, STATE_FILE_REL);
  if (!existsSync(statePath(root)) && !existsSync(sqliteDbPath(root))) return emptyState();
  const db = openStateDb(root);
  const stored = dbHasState(db) ? loadStateFromDb(db) : undefined;
  if (stored !== undefined) return validateState(stored);
  if (!existsSync(statePath(root))) return emptyState();
  const imported = validateState(parseJsonFile(statePath(root), STATE_FILE_LABEL, STATE_FILE_RECOVERY));
  saveStateToDb(db, imported);
  importArchiveRecordsToDb(root, db, imported);
  setDbMeta(db, JSON_IMPORT_META_KEY, new Date().toISOString());
  return imported;
};

/** Read the digest-verified serialized record of an archived task, caching it in the database. */
const archivedRecordContent = (root, id, summary, db) => {
  const stored = loadArchiveFromDb(db, id, summary.digest);
  if (stored !== undefined) {
    if (digest(stored) !== summary.digest) throw new Error(`Archived task digest mismatch: ${id}`);
    return stored;
  }
  const path = join(resolve(root), summary.record);
  assertNoSymlinkPath(root, summary.record);
  if (!existsSync(path)) throw new Error(`Archived task record is missing: ${summary.record}`);
  const content = readFileSync(path, "utf8");
  if (digest(content) !== summary.digest) throw new Error(`Archived task digest mismatch: ${id}`);
  saveArchiveToDb(db, id, content, summary.digest);
  return content;
};

/** Load an active task or an archived task record (digest- and summary-verified). */
export const loadTask = (root, id, state = loadState(root)) => {
  if (state.tasks[id]) return state.tasks[id];
  const summary = state.archive?.[id];
  if (!summary) return undefined;
  const db = openStateDb(root);
  const content = archivedRecordContent(root, id, summary, db);
  const task = parseJsonText(content, `Archived task record ${id}`);
  validateTask(id, task);
  const mismatch = !terminal(task)
    || task.status !== summary.status
    || task.updatedAt !== summary.updatedAt
    || (task.lessons?.length ?? 0) !== summary.lessonCount;
  if (mismatch) throw new Error(`Archived task summary mismatch: ${id}`);
  return task;
};

/** Write the archive record file of a terminal task, replacing a conflicting file only when it is a recoverable orphan. */
const writeArchiveRecord = (root, task, content, summary, persisted) => {
  const path = join(resolve(root), summary.record);
  assertNoSymlinkPath(root, summary.record);
  if (!existsSync(path)) {
    writeAtomic(path, content);
    return;
  }
  const current = readFileSync(path, "utf8");
  if (digest(current) === summary.digest) return;
  let orphan;
  try {
    orphan = JSON.parse(current);
    validateTask(task.id, orphan);
  } catch {
    throw new Error(`Archived task record conflicts: ${task.id}`);
  }
  const authority = persisted?.tasks[task.id];
  const conflicts = persisted?.archive?.[task.id]
    || !authority
    || authority.createdAt !== task.createdAt
    || !terminal(orphan)
    || orphan.id !== task.id
    || orphan.createdAt !== task.createdAt;
  if (conflicts) throw new Error(`Archived task record conflicts: ${task.id}`);
  writeAtomic(path, content);
};

/** Move every terminal task of `normalized` into its archive record and catalog summary; returns the archived ids. */
const archiveTerminalTasks = (root, normalized, persisted, db) => {
  const archived = [];
  normalized.archive ??= {};
  for (const task of Object.values(normalized.tasks)) {
    if (!terminal(task)) continue;
    const content = taskRecordContent(task);
    const summary = archivedSummary(task, content);
    writeArchiveRecord(root, task, content, summary, persisted);
    saveArchiveToDb(db, task.id, content, summary.digest);
    normalized.archive[task.id] = summary;
    delete normalized.tasks[task.id];
    archived.push(task.id);
  }
  validateState(normalized);
  return archived;
};

/** Validate and persist `state` (archiving terminal tasks); returns the ids archived by this save. */
export const saveState = (root, state) => {
  const normalized = validateState(structuredClone(state));
  const persisted = dbHasState(openStateDb(root)) ? loadState(root) : undefined;
  const db = openStateDb(root);
  const archived = normalized.schemaVersion >= ARCHIVE_SCHEMA_VERSION ? archiveTerminalTasks(root, normalized, persisted, db) : [];
  saveStateToDb(db, normalized);
  assertNoSymlinkPath(root, STATE_FILE_REL);
  writeAtomic(statePath(root), `${JSON.stringify(normalized, null, 2)}\n`);
  state.tasks = normalized.tasks;
  state.archive = normalized.archive;
  state.schemaVersion = normalized.schemaVersion;
  return archived;
};
