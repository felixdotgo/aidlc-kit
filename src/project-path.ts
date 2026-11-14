import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";

export const resolveProjectPath = (root: string, path: string, escapeMessage: string): string => {
  const project = resolve(root); const target = resolve(project, path); const fromRoot = relative(project, target);
  if (!path || isAbsolute(path) || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) throw new Error(`${escapeMessage}: ${path}`);
  return target;
};

export const resolveProjectPathWithoutSymlinks = (root: string, path: string, escapeMessage: string, symlinkMessage: string): string => {
  const target = resolveProjectPath(root, path, escapeMessage);
  let cursor = resolve(root);
  for (const part of relative(cursor, target).split(sep).filter(Boolean)) {
    cursor = join(cursor, part);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) throw new Error(`${symlinkMessage}: ${path}`);
  }
  return target;
};

/**
 * Lexical check only (no filesystem access): normalizes a project-relative path and throws
 * `Error(message)` when it is absolute or climbs out through `..`. Returns the normalized relative path.
 */
export const normalizeProjectRelative = (path: string, message: string): string => {
  const cleaned = normalize(path);
  if (isAbsolute(cleaned) || cleaned === ".." || cleaned.startsWith(`..${sep}`)) {
    throw new Error(message);
  }
  return cleaned;
};

/**
 * Realpath containment (follows links, unlike the refuse-any-symlink helpers above): true when `path` itself
 * is not a symlink and its real location lies strictly inside `realRoot` (an already realpath-resolved directory).
 * `path` must exist.
 */
export const isRealPathInside = (realRoot: string, path: string): boolean => {
  if (lstatSync(path).isSymbolicLink()) {
    return false;
  }
  return realpathSync(path).startsWith(`${realRoot}${sep}`);
};
