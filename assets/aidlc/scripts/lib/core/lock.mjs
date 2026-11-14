/**
 * Responsibility: the cross-process state lock (guarded lock file with stale-owner takeover).
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { assertNoSymlinkPath } from "../fs-safe.mjs";
import { STATE_LOCK_GUARD_REL, STATE_LOCK_REL, stateLockGuardPath, stateLockPath } from "./paths.mjs";

const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 25;
const LOCK_STALE_MS = 30_000;

const sleep = (milliseconds) => {
  if (milliseconds > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

const lockRecord = (path) => {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return typeof value.token === "string"
      && Number.isInteger(value.pid)
      && value.pid > 0
      && Number.isFinite(value.createdAt)
      ? value
      : undefined;
  } catch {
    return undefined; /* intentional: unreadable record is treated as absent */
  }
};

const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
};

const tryCreateLock = (path, record) => {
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
    if (error?.code === "EEXIST") return false;
    throw error;
  }
};

const removeOwnedLock = (path, token) => {
  if (lockRecord(path)?.token === token) unlinkSync(path);
};

const lockExpired = (record, now, staleMs) => Boolean(record && now - record.createdAt >= staleMs && !processAlive(record.pid));

/** Build the release function of an acquired lock: it only removes the lock when this owner still holds it. */
const releaseLock = (lockPath, token) => () => {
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
export const acquireStateLock = (root, options = {}) => {
  const timeoutMs = options.timeoutMs ?? LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? LOCK_RETRY_MS;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  const lockPath = stateLockPath(root);
  const guardPath = stateLockGuardPath(root);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  assertNoSymlinkPath(root, STATE_LOCK_REL);
  assertNoSymlinkPath(root, STATE_LOCK_GUARD_REL);
  const acquireGuard = () => {
    const guardToken = randomUUID();
    const now = Date.now();
    const existing = lockRecord(guardPath);
    if (lockExpired(existing, now, staleMs)) removeOwnedLock(guardPath, existing.token);
    return tryCreateLock(guardPath, { token: guardToken, pid: process.pid, createdAt: now }) ? guardToken : undefined;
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
      if (lockExpired(existing, now, staleMs)) removeOwnedLock(lockPath, existing.token);
      if (tryCreateLock(lockPath, { token, pid: process.pid, createdAt: now })) return releaseLock(lockPath, token);
    } finally {
      removeOwnedLock(guardPath, guardToken);
    }
    sleep(retryMs);
  }
  throw new Error(`Timed out waiting for AI-DLC state lock after ${timeoutMs}ms`);
};
