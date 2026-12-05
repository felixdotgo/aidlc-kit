/**
 * Responsibility: the cross-process state lock (guarded lock file with stale-owner takeover).
 */
/** @typedef {import("./types.mjs").LockRecord} LockRecord */
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, openSync,
  readdirSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { assertNoSymlinkPath } from "../fs-safe.mjs";
import { STATE_LOCK_GUARD_REL, STATE_LOCK_REL, stateLockGuardPath, stateLockPath } from "./paths.mjs";

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 25;
const LOCK_STALE_MS = 30_000;
const MOVED_ASIDE_INFIX = ".stale.";
const RANDOM_SUFFIX_RADIX = 36;
const RANDOM_SUFFIX_FROM = 2;
const NO_LOCK_HOST = undefined;
/** Kernel boot id and this process's pid namespace: together with the hostname they say whether a recorded pid can be checked here. */
const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";
const PID_NAMESPACE_LINK = "/proc/self/ns/pid";
const SCOPE_SEPARATOR = "|";

/**
 * Where a pid recorded by this process is meaningful: hostname, boot id and pid namespace. Two processes that share a
 * hostname do not always share pids (a WSL distribution and Windows on one checkout, a host-network container and its
 * host), so the hostname alone must not decide that a recorded pid is dead. `undefined` where the platform exposes no
 * such identity; a lock then expires by age only, as it always did.
 */
export const pidScope = () => {
  try {
    return [hostname(), readFileSync(BOOT_ID_PATH, "utf8").trim(), readlinkSync(PID_NAMESPACE_LINK)].join(SCOPE_SEPARATOR);
  } catch {
    return undefined; /* intentional: no pid-namespace identity on this platform */
  }
};

const stringOrAbsent = (/** @type {unknown} */ value) => typeof value === "string" ? value : NO_LOCK_HOST;

const sleep = (/** @type {number} */ milliseconds) => {
  if (milliseconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

const lockRecord = (/** @type {string} */ path) => {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    const readable = typeof value.token === "string" && Number.isInteger(value.pid) && value.pid > 0 && Number.isFinite(value.createdAt);
    if (!readable) return undefined;
    // `host` and `scope` only ever shorten the wait: a value of another type counts as absent, so the age rule still applies.
    return { ...value, host: stringOrAbsent(value.host), scope: stringOrAbsent(value.scope) };
  } catch {
    return undefined; /* intentional: unreadable record is treated as absent */
  }
};

const processAlive = (/** @type {number} */ pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error)?.code === "EPERM";
  }
};

const tryCreateLock = (/** @type {string} */ path, /** @type {LockRecord} */ record) => {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const descriptor = openSync(path, "wx", 0o600);
    try {
      writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8");
    } finally {
      closeSync(descriptor);
    }
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === "EEXIST") return false;
    throw error;
  }
};

const movedAsideName = (
  /** @type {string} */ path
) => `${path}${MOVED_ASIDE_INFIX}${process.pid}.${Math.random().toString(RANDOM_SUFFIX_RADIX).slice(RANDOM_SUFFIX_FROM)}`;

/**
 * Take over a lock judged stale (`stale` is the record that was read). Returns true when this caller removed that exact lock.
 *
 * The lock is moved aside with an atomic rename to a unique name and only then inspected, so there is no read-then-unlink
 * gap on the lock path. Interleavings considered:
 *  1. Two takers judge the same lock stale: the first rename wins; the second gets ENOENT and loses.
 *  2. A slow taker renames after the fast one already removed the stale lock and created a fresh one: the slow taker moved
 *     the fresh lock, sees a different token, and restores it with link (refuses with EEXIST rather than clobber), then
 *     unlinks the moved name. Residual window: if a third process created a lock between that rename and the restore, the
 *     restore is refused and the moved lock is dropped; the guard lock that serializes acquirers makes this unreachable
 *     in practice.
 *  3. The creator of a lock is between open(wx) and write (empty file): the record is unreadable, so it is not the stale
 *     token and is restored like case 2.
 *  4. The process dies between rename and unlink: the moved file is named `<lock>.stale.<pid>.<random>`, never equals the
 *     lock path (so it blocks nobody) and `sweepMovedAside` removes it once it is older than the stale age.
 */
export const takeOverStaleLock = (/** @type {string} */ path, /** @type {{ token?: string }} */ stale) => {
  const aside = movedAsideName(path);
  try {
    renameSync(path, aside);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === "ENOENT") return false;
    throw error;
  }
  const won = lockRecord(aside)?.token === stale.token;
  if (!won) {
    try {
      linkSync(aside, path);
    } catch (error) {
      // EEXIST: a newer lock already exists and must not be clobbered. Anything else means this filesystem has no
      // hard links: put the lock back with an exclusive copy, which also refuses to overwrite.
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== "EEXIST") {
        try {
          copyFileSync(aside, path, constants.COPYFILE_EXCL);
        } catch {
          /* intentional: a newer lock exists, or the copy is impossible; the moved file is removed below */
        }
      }
    }
  }
  try {
    unlinkSync(aside);
  } catch {
    /* intentional: a leftover moved-aside file is swept later */
  }
  return won;
};

/** Remove moved-aside leftovers of dead takeovers once they are older than the stale age. */
const sweepMovedAside = (/** @type {string} */ path, /** @type {number} */ now, /** @type {number} */ staleMs) => {
  try {
    const prefix = `${basename(path)}${MOVED_ASIDE_INFIX}`;
    for (const name of readdirSync(dirname(path))) {
      if (!name.startsWith(prefix)) continue;
      const file = join(dirname(path), name);
      try {
        if (now - statSync(file).mtimeMs >= staleMs) unlinkSync(file);
      } catch {
        /* intentional: another process swept it first */
      }
    }
  } catch {
    /* intentional: sweeping is best effort */
  }
};

const removeOwnedLock = (/** @type {string} */ path, /** @type {string} */ token) => {
  if (lockRecord(path)?.token === token) unlinkSync(path);
};

/**
 * Stale when the holder pid is dead and either it was recorded in this pid scope (so "dead" is certain now) or the age
 * limit passed (another machine or namespace, or a record without a scope).
 */
const lockExpired = (/** @type {LockRecord} */ record, /** @type {number} */ now, /** @type {number} */ staleMs) => {
  if (!record || processAlive(/** @type {number} */ (record.pid))) return false;
  const scope = pidScope();
  return (scope !== undefined && record.scope === scope) || now - /** @type {number} */ (record.createdAt) >= staleMs;
};

/** Build the release function of an acquired lock: it only removes the lock when this owner still holds it. */
const releaseLock = (/** @type {string} */ lockPath, /** @type {string} */ token) => () => {
  const existing = lockRecord(lockPath);
  if (!existing) {
    if (existsSync(lockPath)) throw new Error("Cannot release AI-DLC state lock because its owner record is unreadable");
    return;
  }
  if (existing.token !== token) return;
  try {
    unlinkSync(lockPath);
  } catch (error) {
    throw new Error(`Failed to release owned AI-DLC state lock: ${error instanceof Error ? error.message : String(error)}`);
  }
};

/** Acquire the project state lock (returns a release function); throws after `timeoutMs`. */
export const acquireStateLock = (/** @type {string} */ root, options = /** @type {{ timeoutMs?: number, retryMs?: number, staleMs?: number }} */ ({})) => {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? LOCK_RETRY_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const lockPath = stateLockPath(root);
  const guardPath = stateLockGuardPath(root);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  assertNoSymlinkPath(root, STATE_LOCK_REL);
  assertNoSymlinkPath(root, STATE_LOCK_GUARD_REL);
  sweepMovedAside(lockPath, Date.now(), staleMs);
  sweepMovedAside(guardPath, Date.now(), staleMs);
  const acquireGuard = () => {
    const guardToken = randomUUID();
    const now = Date.now();
    const existing = lockRecord(guardPath);
    if (lockExpired(existing, now, staleMs)) takeOverStaleLock(guardPath, existing);
    return tryCreateLock(guardPath, { token: guardToken, pid: process.pid, createdAt: now, host: hostname(), scope: pidScope() }) ? guardToken : undefined;
  };
  while (Date.now() <= deadline) {
    const guardToken = acquireGuard();
    if (!guardToken) {
      sleep(retryMs);
      continue;
    }
    try {
      const now = Date.now();
      const existing = lockRecord(lockPath);
      if (lockExpired(existing, now, staleMs)) takeOverStaleLock(lockPath, existing);
      if (tryCreateLock(lockPath, { token, pid: process.pid, createdAt: now, host: hostname(), scope: pidScope() })) return releaseLock(lockPath, token);
    } finally {
      removeOwnedLock(guardPath, guardToken);
    }
    sleep(retryMs);
  }
  throw new Error(`Timed out waiting for AI-DLC state lock after ${timeoutMs}ms`);
};
