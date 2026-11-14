import { closeSync, constants, lstatSync, openSync, readSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { TASK_ID_PATTERN, taskRuntimeDir } from "./options.js";

/** Reads bytes `[start, end)` of a file (shorter if the file shrank meanwhile). With `noFollow`
 * the open refuses a symlink where the platform supports `O_NOFOLLOW`. */
export const readRange = (path: string, start: number, end: number, noFollow = false): Buffer => {
  const fd = openSync(path, noFollow ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) : "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    let read = 0;
    while (read < buffer.length) {
      const count = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (!count) break;
      read += count;
    }
    return buffer.subarray(0, read);
  } finally { closeSync(fd); }
};

/** Outcome of walking a path without following symlinks. */
export const SAFE_PATH_STATUS = Object.freeze({
  OK: "ok",
  MISSING: "missing",
  SYMLINK: "symlink",
  UNREADABLE: "unreadable",
  INVALID_ID: "invalid-id"
} as const);
export type SafePathStatus = (typeof SAFE_PATH_STATUS)[keyof typeof SAFE_PATH_STATUS];
/**
 * `path` is the full target for OK and MISSING, the offending symlink component for SYMLINK, and the
 * unreadable component for UNREADABLE (with the raw `error`). INVALID_ID carries the unchanged root.
 */
export interface SafePathResult { status: SafePathStatus; path: string; error?: unknown }

/** Walks `parts` below `root` with `lstat`, refusing any symlinked component (the root itself is not checked). */
export const walkNoSymlinks = (root: string, parts: string[]): SafePathResult => {
  const target = join(resolve(root), ...parts);
  let path = resolve(root);
  for (const part of parts) {
    path = join(path, part);
    try {
      if (lstatSync(path).isSymbolicLink()) {
        return { status: SAFE_PATH_STATUS.SYMLINK, path };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: SAFE_PATH_STATUS.MISSING, path: target };
      }
      return { status: SAFE_PATH_STATUS.UNREADABLE, path, error };
    }
  }
  return { status: SAFE_PATH_STATUS.OK, path: target };
};

/**
 * `.agents/data/tasks/<taskId>/runtime/<...segments>` below `root`, with the task id validated against the
 * canonical pattern and every component (including `.agents`, `data`, the task directory) refused when it is a symlink.
 */
export const safeTaskPath = (root: string, taskId: string, ...segments: string[]): SafePathResult => {
  if (!TASK_ID_PATTERN.test(taskId)) {
    return { status: SAFE_PATH_STATUS.INVALID_ID, path: resolve(root) };
  }
  const base = resolve(root);
  const runtime = taskRuntimeDir(base, taskId);
  return walkNoSymlinks(base, [...relative(base, runtime).split(sep), ...segments]);
};
