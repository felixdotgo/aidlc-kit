import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
// @ts-ignore untyped mjs module
import { acquireStateLock, pidScope, takeOverStaleLock } from "../../assets/aidlc/scripts/lib/core/lock.mjs";

const LOCK_REL = ".agents/data/state/.aidlc-state.lock";
const DEAD_PID_SPAWN_CODE = "process.exit(0)";
const FAST_TAKEOVER_LIMIT_MS = 2_000;
const SHORT_TIMEOUT_MS = 300;
const OLD_AGE_MS = 60_000;
const RACER_COUNT = 6;
const RACER_TIMEOUT_MS = 15_000;
const RACER_HOLD_MS = 40;
const LOCK_MODULE = join(dirname(fileURLToPath(import.meta.url)), "../../assets/aidlc/scripts/lib/core/lock.mjs");

const withRoot = async (run: (root: string, lockPath: string) => unknown): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-lock-"));
  try {
    mkdirSync(join(root, dirname(LOCK_REL)), { recursive: true });
    await run(root, join(root, LOCK_REL));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const deadPid = (): Promise<number> => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ["-e", DEAD_PID_SPAWN_CODE]);
  child.on("error", reject);
  child.on("exit", () => resolve(child.pid as number));
});

const writeLock = (path: string, record: Record<string, unknown>): void => {
  writeFileSync(path, `${JSON.stringify(record)}\n`);
};

/** Immediate takeover needs a pid-namespace identity, which only some platforms expose. */
const NO_PID_SCOPE = pidScope() === undefined;

test("a lock held by a dead pid in this pid scope is taken over immediately", { skip: NO_PID_SCOPE }, async () => {
  await withRoot(async (root, lockPath) => {
    writeLock(lockPath, { token: "old", pid: await deadPid(), createdAt: Date.now(), host: hostname(), scope: pidScope() });
    const started = Date.now();
    const release = acquireStateLock(root);
    assert.ok(Date.now() - started < FAST_TAKEOVER_LIMIT_MS);
    assert.notEqual(JSON.parse(readFileSync(lockPath, "utf8")).token, "old");
    release();
    assert.equal(existsSync(lockPath), false);
  });
});

test("the same hostname alone does not prove a pid is dead: another pid namespace keeps the age rule", async () => {
  await withRoot(async (root, lockPath) => {
    // A WSL distribution and Windows, or a host-network container and its host, share a hostname but not pids.
    for (const scope of [undefined, `${pidScope() ?? "scope"}-other-namespace`]) {
      writeLock(lockPath, { token: "neighbour", pid: await deadPid(), createdAt: Date.now(), host: hostname(), ...(scope ? { scope } : {}) });
      assert.throws(() => acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS }), /Timed out waiting for AI-DLC state lock after 300ms/);
      assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "neighbour", "a possibly live lock is left alone");
    }
    writeLock(lockPath, { token: "neighbour", pid: await deadPid(), createdAt: Date.now() - OLD_AGE_MS, host: hostname() });
    acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS })();
  });
});

test("a lock record with an unexpected host or scope type still expires by age", async () => {
  await withRoot(async (root, lockPath) => {
    for (const extra of [{ host: null, scope: null }, { host: 5 }, { scope: {} }]) {
      writeLock(lockPath, { token: "odd", pid: await deadPid(), createdAt: Date.now(), ...extra });
      assert.throws(() => acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS }), /Timed out waiting for AI-DLC state lock after 300ms/);
      writeLock(lockPath, { token: "odd", pid: await deadPid(), createdAt: Date.now() - OLD_AGE_MS, ...extra });
      acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS })();
      assert.equal(existsSync(lockPath), false, JSON.stringify(extra));
    }
  });
});

test("a dead-looking pid from another host is not taken before the age limit", async () => {
  await withRoot(async (root, lockPath) => {
    writeLock(lockPath, { token: "far", pid: await deadPid(), createdAt: Date.now(), host: `${hostname()}-other` });
    assert.throws(() => acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS }), /Timed out waiting for AI-DLC state lock after 300ms/);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "far");
    writeLock(lockPath, { token: "far", pid: await deadPid(), createdAt: Date.now() - OLD_AGE_MS, host: `${hostname()}-other` });
    acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS })();
  });
});

test("an old-format lock without a host follows the age rule", async () => {
  await withRoot(async (root, lockPath) => {
    writeLock(lockPath, { token: "legacy", pid: await deadPid(), createdAt: Date.now() });
    assert.throws(() => acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS }), /Timed out waiting/);
    writeLock(lockPath, { token: "legacy", pid: await deadPid(), createdAt: Date.now() - OLD_AGE_MS });
    acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS })();
  });
});

test("a live holder is never stolen and the timeout text is unchanged", async () => {
  await withRoot(async (root, lockPath) => {
    writeLock(lockPath, { token: "live", pid: process.pid, createdAt: Date.now() - OLD_AGE_MS, host: hostname() });
    assert.throws(() => acquireStateLock(root, { timeoutMs: SHORT_TIMEOUT_MS }), { message: "Timed out waiting for AI-DLC state lock after 300ms" });
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "live");
  });
});

test("release only removes the caller's own lock", async () => {
  await withRoot(async (root, lockPath) => {
    const release = acquireStateLock(root);
    writeLock(lockPath, { token: "someone-else", pid: process.pid, createdAt: Date.now(), host: hostname() });
    release();
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "someone-else");
  });
});

test("a leftover moved-aside file does not block acquisition", async () => {
  await withRoot(async (root, lockPath) => {
    writeLock(`${lockPath}.stale.1.abc`, { token: "dead", pid: 1, createdAt: 0 });
    const release = acquireStateLock(root);
    release();
    assert.equal(existsSync(lockPath), false);
  });
});

test("takeover of a lock that was already replaced restores the fresh lock and loses", async () => {
  await withRoot(async (root, lockPath) => {
    writeLock(lockPath, { token: "fresh", pid: process.pid, createdAt: Date.now(), host: hostname() });
    assert.equal(takeOverStaleLock(lockPath, { token: "stale" }), false);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "fresh");
    assert.deepEqual(readdirSync(dirname(lockPath)).filter((name) => name.includes(".stale.")), []);
    assert.equal(takeOverStaleLock(join(root, "missing.lock"), { token: "stale" }), false);
    assert.equal(takeOverStaleLock(lockPath, { token: "fresh" }), true);
    assert.equal(existsSync(lockPath), false);
  });
});

test("processes racing for one stale lock never overlap in the critical section", async () => {
  await withRoot(async (root, lockPath) => {
    writeLock(lockPath, { token: "old", pid: await deadPid(), createdAt: Date.now() - OLD_AGE_MS, host: hostname(), scope: pidScope() });
    const marker = join(root, "marker");
    const script = `
      import { existsSync, writeFileSync, unlinkSync } from "node:fs";
      const { acquireStateLock } = await import(${JSON.stringify(LOCK_MODULE)});
      const release = acquireStateLock(${JSON.stringify(root)}, { timeoutMs: ${RACER_TIMEOUT_MS} });
      if (existsSync(${JSON.stringify(marker)})) process.stdout.write("OVERLAP");
      writeFileSync(${JSON.stringify(marker)}, "x");
      await new Promise((r) => setTimeout(r, ${RACER_HOLD_MS}));
      unlinkSync(${JSON.stringify(marker)});
      release();
      process.stdout.write("OK");
    `;
    const outputs = await Promise.all(Array.from({ length: RACER_COUNT }, () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.on("error", reject);
      child.on("exit", () => resolve(out));
    })));
    assert.deepEqual(outputs, Array.from({ length: RACER_COUNT }, () => "OK"));
    assert.equal(existsSync(lockPath), false);
  });
});
