/** Worker snapshot results: fingerprint the changed files, apply them onto a checkout, and commit them as the worker. */
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { digestJson, sha256 } from "./util.mjs";

/** Git identity of the worker commits. */
const WORKER_GIT_IDENTITY = Object.freeze(["-c", "user.name=AI-DLC worker", "-c", "user.email=aidlc-worker@localhost"]);
/** Permission bits kept when a snapshot file is copied back. */
const FILE_MODE_MASK = 0o777;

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

/** Create the missing directories of `path` below `checkoutRoot`, refusing symlinked or non-directory segments. */
function ensureSafeDirectories(checkoutRoot, path) {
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
}

/** Refuse an existing target that is not a plain single-link file. */
function assertSafeTarget(destination) {
  try {
    const info = lstatSync(destination);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error("Unsafe integration target");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

/**
 * Copy the changed snapshot files into the checkout (removing the ones the worker deleted).
 * Refuses unsafe directories (symlinks) and unsafe targets (symlinks or hard links).
 */
export function applySnapshotChanges(snapshotRoot, checkoutRoot, changedPaths) {
  for (const path of changedPaths) {
    const destination = join(checkoutRoot, path);
    const from = join(snapshotRoot, path);
    ensureSafeDirectories(checkoutRoot, path);
    assertSafeTarget(destination);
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
  run(cwd, ...WORKER_GIT_IDENTITY, "commit", "--no-verify", "-m", message());
  return true;
}
