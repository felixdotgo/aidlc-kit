import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const runtime = await import(pathToFileURL(join(scripts, "lib/loop-runtime.mjs")).href);
const lease = await import(pathToFileURL(join(scripts, "lib/loop-lease.mjs")).href);

// A manual loop runner: holds the task lease in the "turn" activity and returns its release function.
const acquireTurnLease = (root: string, taskId: string, runId: string) => {
  const handle = lease.acquireTaskLease(root, taskId, { activity: "turn", label: "loop runner", purpose: `loop run ${runId}` });
  return () => handle.release();
};

function fixture(status = "active") {
  const root = mkdtempSync(join(tmpdir(), "aidlc-loop-"));
  cpSync(resolve("dist/assets/.agents/aidlc"), join(root, ".agents/aidlc"), { recursive: true });
  mkdirSync(join(root, ".agents/data/state"), { recursive: true });
  const taskId = "loop-test";
  const task = { id: taskId, title: "Loop fixture", type: "infra", phase: "clarify", gate: "G0_confirm", status, language: "en", risk: "normal", areas: ["root"], branch: "—", artifacts: { intent: `.agents/data/tasks/${taskId}/intent.md`, design: `.agents/data/tasks/${taskId}/design.md`, workplan: `.agents/data/tasks/${taskId}/workplan.md` }, decisions: [], tasks: [], evidence: [], createdAt: "2026-10-22T00:00:00.000Z", updatedAt: "2026-10-22T00:00:00.000Z" };
  writeFileSync(join(root, ".agents/data/state/aidlc-state.json"), JSON.stringify({ schemaVersion: 4, tasks: { [taskId]: task }, archive: {} }));
  mkdirSync(join(root, ".agents/data/tasks", taskId), { recursive: true });
  writeFileSync(join(root, task.artifacts.intent), "## 📋 Problem\nA\n## 🗺️ Affected areas\nroot\n## 💭 Assumptions\nA\n## ❓ Open questions\nNone\n## 🎯 Scope\nA\n");
  return { root, taskId };
}

test("loop stops at a gate without approving it", async () => {
  const { root, taskId } = fixture();
  try {
    let turns = 0;
    const result = await runtime.runLoop({ root, taskId, agent: "codex", driver: async ({ onSessionId, sessionId }: { onSessionId: (id: string) => void, sessionId?: string }) => {
      turns++;
      assert.equal(sessionId, undefined);
      onSessionId("thread-123");
      execFileSync(process.execPath, [join(root, ".agents/aidlc/scripts/state.mjs"), "task", "status", taskId, "--status", "blocked_on_user", "--root", root]);
      return { sessionId: "thread-123", resultText: "ready", diagnostics: [] };
    } });
    assert.equal(turns, 1);
    assert.equal(result.status, "gate");
    assert.match(result.gateView, /Confirm requirements/);
    const state = JSON.parse(readFileSync(join(root, ".agents/data/state/aidlc-state.json"), "utf8"));
    assert.equal(state.tasks[taskId].evidence.filter((e: { kind: string }) => e.kind === "approval").length, 0);
    assert.equal(lease.readLiveLease(root, taskId), null);
    assert.equal(runtime.readLoopRecord(root, taskId).sessionId, "thread-123");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("two no-progress turns create an audited resumable pause", async () => {
  const { root, taskId } = fixture();
  try {
    let turns = 0;
    const result = await runtime.runLoop({ root, taskId, agent: "claude", driver: async ({ onSessionId }: { onSessionId: (id: string) => void }) => { turns++; onSessionId("session-123"); return { sessionId: "session-123", resultText: "", diagnostics: [] }; } });
    assert.equal(turns, 2);
    assert.equal(result.status, "paused");
    assert.match(result.stopReason, /without observable progress/);
    assert.equal(runtime.readLoopRecord(root, taskId).pausedByLoop, true);
    const state = JSON.parse(readFileSync(join(root, ".agents/data/state/aidlc-state.json"), "utf8"));
    assert.equal(state.tasks[taskId].status, "paused");
    assert.ok(state.tasks[taskId].evidence.some((e: { kind: string, detail?: string }) => e.kind === "diagnostic" && e.detail?.includes("Paused while active")));
    assert.equal(lease.readLiveLease(root, taskId), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("lead turns accumulate usage into the run record and cached tokens drive the token budget pause", async () => {
  const { root, taskId } = fixture();
  try {
    let turns = 0;
    const driver = async ({ onSessionId }: { onSessionId: (id: string) => void }) => {
      turns++; onSessionId("session-usage");
      return { sessionId: "session-usage", resultText: "", diagnostics: [], usage: { inputTokens: 10, cachedInputTokens: 500, outputTokens: 5, costUsd: turns === 1 ? null : 0.02 } };
    };
    const result = await runtime.runLoop({ root, taskId, agent: "claude", driver, limits: { maxTotalTokens: 1000, maxStallTurns: 5 } });
    // Uncached input + output alone (30) stays far below the budget; the cached input reaches it on the second turn.
    assert.equal(turns, 2, "the second turn reaches the budget, so no third turn starts");
    assert.equal(result.status, "paused");
    assert.equal(result.stopReason, "token budget reached");
    assert.deepEqual(result.usage, { inputTokens: 20, cachedInputTokens: 1000, outputTokens: 10, costUsd: 0.02, turns: 2 });
    const record = runtime.readLoopRecord(root, taskId);
    assert.deepEqual(record.usage, result.usage);
    assert.equal(record.pausedByLoop, true);
    const status = runtime.loopStatus(root, taskId);
    assert.deepEqual(status.record.usage, result.usage);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a run without a token budget is unlimited, and a turn without reported usage still counts as a turn", async () => {
  const { root, taskId } = fixture();
  try {
    const result = await runtime.runLoop({ root, taskId, agent: "codex", driver: async ({ onSessionId }: { onSessionId: (id: string) => void }) => { onSessionId("thread-u"); return { sessionId: "thread-u", resultText: "", diagnostics: [] }; } });
    assert.match(result.stopReason, /without observable progress/);
    assert.deepEqual(result.usage, { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null, turns: 2 });
    assert.equal(runtime.readLoopRecord(root, taskId).limits.maxTotalTokens, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a run record without usage stays valid and reads as zero; malformed usage fails closed", () => {
  const { root, taskId } = fixture();
  try {
    const path = runtime.loopRecordPath(root, taskId);
    mkdirSync(join(root, ".agents/data/tasks", taskId, "runtime"), { recursive: true });
    const legacy = { schemaVersion: 1, taskId, runId: "run-legacy", agent: "codex", status: "stopped", sessionId: null, iteration: 3, stallTurns: 0, limits: { maxTurns: 12, turnTimeoutMs: 600000, maxStallTurns: 2 }, lastFingerprint: null, checkpoint: null, stopReason: "daemon shutdown", pausedByLoop: false, updatedAt: new Date().toISOString() };
    writeFileSync(path, JSON.stringify(legacy));
    const record = runtime.readLoopRecord(root, taskId);
    assert.equal(record.usage, undefined);
    assert.deepEqual(runtime.runUsage(record), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null, turns: 0 });
    assert.equal(runtime.tokenBudgetReached(record, { maxTotalTokens: 1 }), false);
    // A record written before cached-token accounting has usage without cachedInputTokens: valid, read as zero cached.
    writeFileSync(path, JSON.stringify({ ...legacy, usage: { inputTokens: 40, outputTokens: 10, costUsd: null, turns: 1 } }));
    const preCache = runtime.readLoopRecord(root, taskId);
    assert.deepEqual(runtime.runUsage(preCache), { inputTokens: 40, cachedInputTokens: 0, outputTokens: 10, costUsd: null, turns: 1 });
    assert.equal(runtime.tokenBudgetReached(preCache, { maxTotalTokens: 50 }), true);
    assert.equal(runtime.tokenBudgetReached(preCache, { maxTotalTokens: 51 }), false);
    writeFileSync(path, JSON.stringify({ ...legacy, usage: { inputTokens: 0, cachedInputTokens: 1.5, outputTokens: 0, costUsd: null, turns: 0 } }));
    assert.throws(() => runtime.readLoopRecord(root, taskId), /Corrupt loop usage/);
    writeFileSync(path, JSON.stringify({ ...legacy, usage: { inputTokens: -1, outputTokens: 0, costUsd: null, turns: 0 } }));
    assert.throws(() => runtime.readLoopRecord(root, taskId), /Corrupt loop usage/);
    writeFileSync(path, JSON.stringify({ ...legacy, limits: { ...legacy.limits, maxTotalTokens: 0 } }));
    assert.throws(() => runtime.readLoopRecord(root, taskId), /maxTotalTokens must be an integer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("live lease blocks a duplicate runner and dead owner can be reclaimed", () => {
  const { root, taskId } = fixture();
  try {
    const release = acquireTurnLease(root, taskId, "run-a");
    assert.equal(lease.readLiveLease(root, taskId).purpose, "loop run run-a");
    assert.equal(lease.readLiveLease(root, taskId).activity, "turn");
    assert.throws(() => acquireTurnLease(root, taskId, "run-b"), /live loop runner/);
    release();
    const path = lease.loopLeasePath(root, taskId);
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, taskId, runId: "dead", pid: 2147483647, token: "dead", createdAt: new Date().toISOString() }));
    const releaseReclaimed = acquireTurnLease(root, taskId, "run-c");
    assert.equal(lease.readLiveLease(root, taskId).purpose, "loop run run-c");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).schemaVersion, 2);
    releaseReclaimed();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("task lease activity gates approval: waiting allows it, turn (supervised or manual) refuses it", () => {
  const { root, taskId } = fixture("blocked_on_user");
  const approve = () => spawnSync(process.execPath, [join(root, ".agents/aidlc/scripts/state.mjs"), "gate", "approve", taskId, "--gate", "G0_confirm", "--source", "yes", "--root", root], { encoding: "utf8" });
  try {
    const supervisor = lease.acquireTaskLease(root, taskId, { activity: "waiting", label: "supervisor" });
    assert.equal(lease.readLiveLease(root, taskId), null);
    supervisor.setActivity("turn");
    assert.equal(lease.readLiveLease(root, taskId).activity, "turn");
    let result = approve();
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /Gate approval is unavailable while loop runner owns loop-test; .*task lease held by pid \d+ on .*activity turn.*loop-entry\.mjs leases loop-test/);
    supervisor.release();
    const manual = acquireTurnLease(root, taskId, "manual");
    result = approve();
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /loop runner owns/);
    manual();
    const waiting = lease.acquireTaskLease(root, taskId, { activity: "waiting", label: "supervisor" });
    result = approve();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    waiting.release();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a supervised runLoop shares the supervisor's task lease and returns it to waiting", async () => {
  const { root, taskId } = fixture();
  try {
    const supervisor = lease.acquireTaskLease(root, taskId, { activity: "waiting", label: "supervisor" });
    const seen: any[] = [];
    const result = await runtime.runLoop({ root, taskId, agent: "codex", driver: async ({ onSessionId }: { onSessionId: (id: string) => void }) => {
      seen.push(lease.readLiveLease(root, taskId));
      onSessionId("thread-1");
      execFileSync(process.execPath, [join(root, ".agents/aidlc/scripts/state.mjs"), "task", "status", taskId, "--status", "blocked_on_user", "--root", root]);
      return { sessionId: "thread-1", resultText: "", diagnostics: [] };
    } });
    assert.equal(result.status, "gate");
    assert.equal(seen[0]?.token, supervisor.token);
    assert.equal(seen[0]?.activity, "turn");
    const onDisk = JSON.parse(readFileSync(lease.loopLeasePath(root, taskId), "utf8"));
    assert.equal(onDisk.token, supervisor.token);
    assert.equal(onDisk.activity, "waiting");
    assert.equal(lease.readLiveLease(root, taskId), null);
    const status = runtime.loopStatus(root, taskId);
    assert.equal(status.liveLease, null);
    assert.equal(status.lease.state, "live");
    assert.equal(status.lease.holder.activity, "waiting");
    supervisor.release();
    assert.equal(runtime.loopStatus(root, taskId).lease.state, "absent");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a legacy supervisor lease: a live one refuses with an upgrade hint, a dead one is cleaned up", () => {
  const { root, taskId } = fixture();
  try {
    const legacy = join(root, ".agents/data/loop", `${taskId}.supervisor.lease`);
    mkdirSync(join(root, ".agents/data/loop"), { recursive: true });
    writeFileSync(legacy, JSON.stringify({ taskId, pid: process.pid, token: "old" }));
    assert.throws(() => lease.acquireTaskLease(root, taskId, { label: "supervisor" }), /previous aidlc-kit version is still running .*stop the loop daemon/);
    writeFileSync(legacy, JSON.stringify({ taskId, pid: 2147483647, token: "old" }));
    writeFileSync(join(root, ".agents/data/loop", `${taskId}.supervisor.guard`), JSON.stringify({ taskId, pid: 2147483647, token: "g" }));
    const old = (Date.now() - 60000) / 1000;
    utimesSync(join(root, ".agents/data/loop", `${taskId}.supervisor.guard`), old, old);
    const handle = lease.acquireTaskLease(root, taskId, { label: "supervisor" });
    assert.equal(existsSync(legacy), false);
    assert.equal(existsSync(join(root, ".agents/data/loop", `${taskId}.supervisor.guard`)), false);
    handle.release();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("corrupt record and dangling symlink fail closed", () => {
  const { root, taskId } = fixture();
  try {
    const path = runtime.loopRecordPath(root, taskId);
    assert.equal(path, join(root, ".agents/data/tasks", taskId, "runtime", "run.json"));
    mkdirSync(join(root, ".agents/data/tasks", taskId, "runtime"), { recursive: true });
    writeFileSync(path, "{");
    assert.throws(() => runtime.readLoopRecord(root, taskId), /Corrupt loop run record/);
    rmSync(path);
    symlinkSync(join(root, "missing-target"), path);
    assert.throws(() => runtime.readLoopRecord(root, taskId), /symlink/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI validates the configurable stall threshold before starting an agent", () => {
  const { root, taskId } = fixture();
  try {
    const result = spawnSync(process.execPath, [join(root, ".agents/aidlc/scripts/loop.mjs"), "run", taskId, "--agent", "codex", "--max-stall-turns", "0", "--root", root], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /maxStallTurns must be an integer/);
    assert.equal(runtime.readLoopRecord(root, taskId), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI validates the optional token budget before starting an agent", () => {
  const { root, taskId } = fixture();
  try {
    for (const value of ["0", "1.5", "lots"]) {
      const result = spawnSync(process.execPath, [join(root, ".agents/aidlc/scripts/loop.mjs"), "run", taskId, "--agent", "codex", "--max-total-tokens", value, "--root", root], { encoding: "utf8" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /maxTotalTokens must be an integer/);
    }
    assert.equal(runtime.readLoopRecord(root, taskId), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("validateLimits keeps maxTotalTokens optional: absent stays unlimited, set values are bounded", () => {
  assert.deepEqual(runtime.validateLimits({}), { maxTurns: 12, turnTimeoutMs: 600000, maxStallTurns: 2 });
  assert.equal(runtime.validateLimits({ maxTotalTokens: "5000" }).maxTotalTokens, 5000);
  assert.equal(runtime.validateLimits({ maxTotalTokens: null }).maxTotalTokens, undefined);
  assert.throws(() => runtime.validateLimits({ maxTotalTokens: 0 }), /maxTotalTokens must be an integer from 1 to 1000000000000/);
  assert.throws(() => runtime.validateLimits({ maxTotalTokens: 1e13 }), /maxTotalTokens must be an integer/);
});
