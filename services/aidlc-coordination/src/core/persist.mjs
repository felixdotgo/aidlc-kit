/**
 * Responsibility: loading and saving the state catalog and task records (SQLite source of truth, JSON mirror, archive records).
 */
/** @typedef {import("./types.mjs").ArchiveSummary} ArchiveSummary */
/** @typedef {import("./types.mjs").Task} Task */
/** @typedef {import("./types.mjs").State} State */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ENV, STATE_SCHEMA_VERSION } from "../constants/index.mjs";
import { assertNoSymlinkPath, writeProjection } from "../fs-safe.mjs";
import {
  dbHasState, dbMetaValues, inDbTransaction, loadArchiveFromDb, loadStateFromDb, openStateDb, saveArchiveToDb, saveStateToDb, setDbMeta,
  sqliteDbPath
} from "../store-sqlite.mjs";
import { archivedSummary, taskRecordContent } from "./archive.mjs";
import { STATE_DB_REL, STATE_FILE_REL, statePath } from "./paths.mjs";
import { digest, ownEntry, parseJsonText, terminal } from "./shared.mjs";
import { validateState, validateTask } from "./validate.mjs";

/** Schema version from which terminal tasks move to the archive. */
const ARCHIVE_SCHEMA_VERSION = 3;
/** Meta key recording when the JSON state was imported into SQLite. */
const JSON_IMPORT_META_KEY = "json_import";
const STATE_FILE_LABEL = "AI-DLC state file";
const STATE_FILE_RECOVERY = "restore it from git history or the archive records";
/** Meta key: digest of the checkpoint file bytes the database is in sync with. */
const CHECKPOINT_DIGEST_META_KEY = "checkpoint_digest";
/** Meta key: digest of the checkpoint bytes being written by a save in flight ("" when none). */
const CHECKPOINT_PENDING_META_KEY = "checkpoint_pending_digest";
/** Value of `AIDLC_STATE_CHECKPOINT` that keeps the local database and lets the next save overwrite the checkpoint. */
const CHECKPOINT_LOCAL_VALUE = "local";
/** Consistent reads attempted before a concurrently changing checkpoint is treated as in sync (never a false alarm). */
const CHECKPOINT_STABLE_READ_ATTEMPTS = 5;
const NO_DIGEST = "";
const NOTHING_ARCHIVED = 0;
const serializeState = (/** @type {State} */ state) => `${JSON.stringify(state, null, 2)}\n`;
/** Digest of a pristine empty checkpoint (what `init` writes): it carries nothing that could be overwritten. */
const EMPTY_CHECKPOINT_DIGEST = digest(serializeState({ schemaVersion: STATE_SCHEMA_VERSION, tasks: {}, archive: {} }));

/** A fresh empty state at the current schema version. */
export const emptyState = () => ({ schemaVersion: STATE_SCHEMA_VERSION, tasks: {}, archive: {} });

/** Copy archive records that exist on disk into the database, verifying their digests. */
const importArchiveRecordsToDb = (/** @type {string} */ root, /** @type {any} */ db, /** @type {State} */ state) => {
  for (const summary of Object.values(state.archive ?? {})) {
    assertNoSymlinkPath(root, summary.record);
    const path = join(resolve(root), summary.record);
    if (!existsSync(path)) continue;
    const content = readFileSync(path, "utf8");
    if (digest(content) !== summary.digest) throw new Error(`Archived task digest mismatch: ${summary.id}`);
    saveArchiveToDb(db, summary.id, content, summary.digest);
  }
};

/** True when the operator chose to keep the local database over a changed checkpoint. The only place that reads this setting. */
const checkpointOverrideLocal = () => process.env[ENV.AIDLC_STATE_CHECKPOINT] === CHECKPOINT_LOCAL_VALUE;

/** The error raised when the committed checkpoint no longer matches the database. */
const checkpointMismatchError = () => new Error(
  `The committed checkpoint ${STATE_FILE_REL} changed outside the local state database (typical causes: git pull or a branch switch). `
  + "Continuing would overwrite it with the older local state. "
  + `To adopt the committed checkpoint, delete the local database files ${STATE_DB_REL}, ${STATE_DB_REL}-wal and ${STATE_DB_REL}-shm `
  + "(the checkpoint is re-imported on the next command). "
  + `To keep the local state and overwrite the checkpoint instead, rerun with ${ENV.AIDLC_STATE_CHECKPOINT}=${CHECKPOINT_LOCAL_VALUE}.`
);

/** The recorded checkpoint digests, read in one statement. */
const recordedCheckpoint = (/** @type {any} */ db) => {
  const meta = dbMetaValues(db, [CHECKPOINT_DIGEST_META_KEY, CHECKPOINT_PENDING_META_KEY]);
  return { digest: meta[CHECKPOINT_DIGEST_META_KEY], pending: meta[CHECKPOINT_PENDING_META_KEY] ?? NO_DIGEST };
};

/** True for checkpoint bytes that hold no state to protect: blank, truncated or not JSON. The next save restores them from the database. */
const isRestorableProjection = (/** @type {string} */ content) => {
  if (!content.trim()) return true;
  try {
    JSON.parse(content);
    return false;
  } catch {
    return true;
  }
};

/**
 * Digest of the checkpoint file as it is now; `undefined` when it cannot be read (absent or racing a rename) or is an
 * empty/truncated/unparseable projection (nothing to overwrite: the database restores it).
 */
const currentCheckpointDigest = (/** @type {string} */ root) => {
  try {
    const bytes = readFileSync(statePath(root));
    return isRestorableProjection(bytes.toString("utf8")) ? undefined : digest(bytes);
  } catch {
    return undefined;
  }
};

/**
 * True only when the checkpoint file provably differs from what the database is in sync with. Never true when no digest is
 * recorded (legacy database), the file is absent or empty-pristine, or the recorded digests changed while reading (a save is running).
 */
const checkpointChangedExternally = (/** @type {string} */ root, /** @type {any} */ db) => {
  for (let attempt = 0; attempt < CHECKPOINT_STABLE_READ_ATTEMPTS; attempt += 1) {
    const before = recordedCheckpoint(db);
    if (before.digest === undefined) return false;
    const current = currentCheckpointDigest(root);
    if (current === undefined) return false;
    const after = recordedCheckpoint(db);
    if (before.digest !== after.digest || before.pending !== after.pending) continue;
    const accepted = [before.digest, before.pending, EMPTY_CHECKPOINT_DIGEST];
    return !accepted.includes(current);
  }
  return false;
};

/** Load and validate the state catalog; imports the JSON state into SQLite on first use. */
export const loadState = (/** @type {string} */ root) => {
  assertNoSymlinkPath(root, STATE_DB_REL);
  assertNoSymlinkPath(root, STATE_FILE_REL);
  if (!existsSync(statePath(root)) && !existsSync(sqliteDbPath(root))) return emptyState();
  const db = openStateDb(root);
  const stored = dbHasState(db) ? loadStateFromDb(db) : undefined;
  if (stored !== undefined) {
    if (!checkpointOverrideLocal() && checkpointChangedExternally(root, db)) throw checkpointMismatchError();
    return validateState(stored);
  }
  if (!existsSync(statePath(root))) return emptyState();
  const content = readFileSync(statePath(root), "utf8");
  const imported = validateState(parseJsonText(content, STATE_FILE_LABEL, STATE_FILE_RECOVERY));
  saveStateToDb(db, imported);
  importArchiveRecordsToDb(root, db, imported);
  setDbMeta(db, JSON_IMPORT_META_KEY, new Date().toISOString());
  setDbMeta(db, CHECKPOINT_DIGEST_META_KEY, digest(content));
  return imported;
};

/** Read the digest-verified serialized record of an archived task, caching it in the database. */
const archivedRecordContent = (/** @type {string} */ root, /** @type {string} */ id, /** @type {ArchiveSummary} */ summary, /** @type {any} */ db) => {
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
export const loadTask = (/** @type {string} */ root, /** @type {string} */ id, state = loadState(root)) => {
  if (ownEntry(state.tasks, id)) return ownEntry(state.tasks, id);
  const summary = ownEntry(state.archive, id);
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
const writeArchiveRecord = (
  /** @type {string} */ root,
  /** @type {Task} */ task,
  /** @type {string} */ content,
  /** @type {ArchiveSummary} */ summary,
  /** @type {() => State | undefined} */ loadPersisted
) => {
  const path = join(resolve(root), summary.record);
  assertNoSymlinkPath(root, summary.record);
  if (!existsSync(path)) {
    writeProjection(path, content);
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
  const persisted = loadPersisted();
  const authority = ownEntry(persisted?.tasks, task.id);
  const conflicts = ownEntry(persisted?.archive, task.id)
    || !authority
    || authority.createdAt !== task.createdAt
    || !terminal(orphan)
    || orphan.id !== task.id
    || orphan.createdAt !== task.createdAt;
  if (conflicts) throw new Error(`Archived task record conflicts: ${task.id}`);
  writeProjection(path, content);
};

/** Move every terminal task of `normalized` into its archive record and catalog summary; returns the archived ids. */
const archiveTerminalTasks = (
  /** @type {string} */ root,
  /** @type {State} */ normalized,
  /** @type {() => State | undefined} */ loadPersisted,
  /** @type {any} */ db
) => {
  const archived = [];
  normalized.archive ??= {};
  for (const task of Object.values(normalized.tasks)) {
    if (!terminal(task)) continue;
    const content = taskRecordContent(task);
    const summary = archivedSummary(task, content);
    writeArchiveRecord(root, task, content, summary, loadPersisted);
    saveArchiveToDb(db, task.id, content, summary.digest);
    normalized.archive[task.id] = summary;
    delete normalized.tasks[task.id];
    archived.push(task.id);
  }
  // Nothing archived leaves `normalized` exactly as validated by the caller (the archive catalog is required at this schema version).
  if (archived.length > NOTHING_ARCHIVED) validateState(normalized);
  return archived;
};

/**
 * Refuse to save over a checkpoint changed outside the database. This is the cheap part of a full load (digest comparison
 * only); the persisted state itself is loaded lazily, only where an orphan archive record needs it.
 */
const assertCheckpointUnchanged = (/** @type {string} */ root, /** @type {any} */ db) => {
  assertNoSymlinkPath(root, STATE_DB_REL);
  assertNoSymlinkPath(root, STATE_FILE_REL);
  if (!checkpointOverrideLocal() && checkpointChangedExternally(root, db)) throw checkpointMismatchError();
};

/** A thunk loading the persisted state at most once, and only when `hasState`; otherwise it yields undefined. */
const lazyPersisted = (/** @type {boolean} */ hasState, /** @type {() => State | undefined} */ load) => {
  let loaded = false;
  /** @type {State | undefined} */
  let value;
  return () => {
    if (!loaded) {
      loaded = true;
      value = hasState ? load() : undefined;
    }
    return value;
  };
};

/**
 * Validate and persist `state` (archiving terminal tasks); returns the ids archived by this save.
 * `loadPersisted` loads the persisted state for the orphan-record check (injectable for tests).
 */
export const saveState = (/** @type {string} */ root, /** @type {State} */ state, loadPersisted = loadState) => {
  const normalized = validateState(structuredClone(state));
  const db = openStateDb(root);
  const hasState = dbHasState(db);
  if (hasState) assertCheckpointUnchanged(root, db);
  const persisted = lazyPersisted(hasState, () => loadPersisted(root));
  const archived = normalized.schemaVersion >= ARCHIVE_SCHEMA_VERSION ? archiveTerminalTasks(root, normalized, persisted, db) : [];
  const content = serializeState(normalized);
  const checkpointDigest = digest(content);
  // Order: (1) state + pending digest commit together, (2) the checkpoint file is replaced atomically, (3) the digest is
  // promoted. A lock-free reader sees the file as either the old or the new bytes, and both digests are accepted throughout.
  inDbTransaction(db, () => {
    saveStateToDb(db, normalized);
    setDbMeta(db, CHECKPOINT_PENDING_META_KEY, checkpointDigest);
  });
  assertNoSymlinkPath(root, STATE_FILE_REL);
  writeProjection(statePath(root), content);
  inDbTransaction(db, () => {
    setDbMeta(db, CHECKPOINT_DIGEST_META_KEY, checkpointDigest);
    setDbMeta(db, CHECKPOINT_PENDING_META_KEY, NO_DIGEST);
  });
  state.tasks = normalized.tasks;
  state.archive = normalized.archive;
  state.schemaVersion = normalized.schemaVersion;
  return archived;
};
