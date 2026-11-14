import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";

const DEFAULT_SYMLINK_MESSAGE = "State path crosses a symlink";
const EXCLUSIVE_CREATE = "wx";
const READ_ONLY = "r";
const PATH_SEPARATORS = /[\\/]/;
const ABSENT_CODES = new Set(["ENOENT", "ENOTDIR"]);

const isSymlink = (path) => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    if (ABSENT_CODES.has(error?.code)) return false;
    throw error;
  }
};

/**
 * Throw when any component of `relative` below `root` is an existing symlink.
 * `options.message` is a string (used verbatim) or `(cursor, relative) => string`; the default is
 * "State path crosses a symlink: <relative>". A dangling symlink counts as a symlink; missing components are fine.
 */
export const assertNoSymlinkPath = (root, relative, options = {}) => {
  let cursor = resolve(root);
  for (const part of normalize(relative).split(PATH_SEPARATORS).filter(Boolean)) {
    cursor = join(cursor, part);
    if (isSymlink(cursor)) {
      const { message } = options;
      if (typeof message === "function") throw new Error(message(cursor, relative));
      throw new Error(message ?? `${DEFAULT_SYMLINK_MESSAGE}: ${relative}`);
    }
  }
};

/** Resolve `relative` under `root` after refusing symlinked components. */
export const safeResolvedPath = (root, relative, options = {}) => {
  assertNoSymlinkPath(root, relative, options);
  return join(resolve(root), relative);
};

const syncDirectory = (directory) => {
  const fd = openSync(directory, READ_ONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
};

/**
 * Write `content` (string or Buffer) to `path` atomically: unique temp file next to it, fsync, rename, fsync the directory.
 * The temp file is removed when anything fails. `options.mode` is the file mode (default: the process umask);
 * `options.createDirectory` (default true) creates the parent directory first.
 */
export const writeAtomic = (path, content, options = {}) => {
  const directory = dirname(path);
  if (options.createDirectory ?? true) mkdirSync(directory, { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`;
  let fd;
  try {
    fd = options.mode === undefined ? openSync(temporary, EXCLUSIVE_CREATE) : openSync(temporary, EXCLUSIVE_CREATE, options.mode);
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temporary, path);
    syncDirectory(directory);
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
};
