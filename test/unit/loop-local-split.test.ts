import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const lib = (name: string): string => resolve(`dist/assets/.agents/aidlc/scripts/lib/${name}.mjs`);
const loadOutcome = async (): Promise<any> => import(lib("loop-local-outcome"));
const loadBatch = async (): Promise<any> => import(lib("loop-local-batch"));
const loadRuntime = async (): Promise<any> => import(lib("loop-runtime"));

const fulfilled = { status: "fulfilled", value: {} };
const rejected = (reason: unknown) => ({ status: "rejected", reason });

test("reasonOf flattens whitespace and appends stderr only when the message lacks it", async () => {
  const { reasonOf } = await loadOutcome();
  assert.equal(reasonOf(new Error("a\n  b")), "a b");
  assert.equal(reasonOf("plain"), "plain");
  assert.equal(reasonOf(Object.assign(new Error("failed"), { stderr: "conflict\n in x" })), "failed: conflict in x");
  assert.equal(reasonOf(Object.assign(new Error("failed: conflict"), { stderr: "conflict" })), "failed: conflict");
});

test("holdReason holds reported and cleanup-uncertain claims and releases the rest", async () => {
  const { holdReason, releaseFailureHold } = await loadOutcome();
  assert.equal(holdReason({ reported: false, settled: fulfilled }), "reported, not integrated");
  assert.equal(holdReason({ reported: true, settled: rejected(new Error("x")) }), "reported, not integrated");
  assert.equal(holdReason({ reported: false, settled: rejected(Object.assign(new Error("x"), { cleanupUncertain: true })) }), "container cleanup uncertain");
  assert.equal(holdReason({ reported: false, settled: rejected(new Error("x")) }), null);
  assert.deepEqual(releaseFailureHold("i1", new Error("boom")), { itemId: "i1", reason: "release failed: boom" });
});

test("batch failure text names causes, released and held claims", async () => {
  const { batchCauses, batchFailureMessage } = await loadOutcome();
  const causes = batchCauses([rejected(new Error("stalled"))], [{ itemId: "i2", message: "dirty" }]);
  assert.deepEqual(causes, ["stalled", "integration blocked for i2: dirty"]);
  assert.equal(
    batchFailureMessage({ causes, released: ["i1"], held: [] }),
    "Local worker batch failed: stalled; integration blocked for i2: dirty; released assignment(s) for retry: i1",
  );
  assert.equal(
    batchFailureMessage({ causes: ["c"], released: [], held: [{ itemId: "i3", reason: "r" }] }),
    "Local worker batch requires reconciliation: c; released: none; still held: i3 (r)",
  );
});

test("partialSummaryMessage lists rejected and blocked items", async () => {
  const { partialSummaryMessage } = await loadOutcome();
  const prepared = [{ job: { itemId: "a" } }, { job: { itemId: "b" } }, { job: { itemId: "c" } }];
  const message = partialSummaryMessage({
    integratedCount: 1, totalCount: 3, prepared, results: [fulfilled, rejected(new Error("bad")), fulfilled], blocked: [{ itemId: "c", message: "dirty" }],
  });
  assert.equal(message, "Local worker batch partially integrated: 1 of 3 job(s) integrated; not integrated: b (bad); c (dirty)");
});

test("stall counting and turn limits", async () => {
  const { nextStallCount, turnLimitFailure } = await loadOutcome();
  assert.equal(nextStallCount({ fingerprint: "f", previousFingerprint: "f", stalls: 1 }), 2);
  assert.equal(nextStallCount({ fingerprint: "g", previousFingerprint: "f", stalls: 1 }), 0);
  assert.equal(turnLimitFailure({ workerId: "w", stalls: 2, maxStallTurns: 2, turn: 0, maxTurns: 5 }), "Worker w stalled");
  assert.equal(turnLimitFailure({ workerId: "w", stalls: 0, maxStallTurns: 2, turn: 4, maxTurns: 5 }), "Worker w exceeded turn limit");
  assert.equal(turnLimitFailure({ workerId: "w", stalls: 0, maxStallTurns: 2, turn: 1, maxTurns: 5 }), null);
});

test("path scope checks accept scoped relative paths and refuse unsafe ones", async () => {
  const { safePath, scoped, identifier } = await loadBatch();
  assert.equal(safePath("src/a.ts"), true);
  for (const bad of ["", "/abs", "a\\b", "a//b", "../x", "a/./b", ".git/x", ".agents/x", "a\u0001b", 7]) assert.equal(safePath(bad), false, String(bad));
  assert.equal(scoped(["src/a.ts", "src"], ["src"]), true);
  assert.equal(scoped(["srcx/a.ts"], ["src"]), false);
  assert.equal(identifier("item-1"), true);
  assert.equal(identifier("-bad"), false);
});

test("validateJobs normalizes owned paths and rejects duplicates and overlaps", async () => {
  const { validateJobs } = await loadBatch();
  const job = (itemId: string, workerId: string, ownedPaths: string[]) => ({ itemId, workerId, agent: "codex", prompt: "go", ownedPaths });
  const jobs = [job("i1", "w1", ["a/", "a", "b"]), job("i2", "w2", ["c"])];
  validateJobs(jobs);
  assert.deepEqual(jobs[0]?.ownedPaths, ["a", "b"]);
  assert.throws(() => validateJobs([job("i1", "w1", ["a"]), job("i1", "w2", ["b"])]), /Items and workers must be distinct/);
  assert.throws(() => validateJobs([job("i1", "w1", ["a"]), job("i2", "w2", ["a/x"])]), /Overlapping assignment scope: a\/x/);
  assert.throws(() => validateJobs([{ ...job("i1", "w1", ["a"]), prompt: " " }]), /Invalid local job/);
  assert.throws(() => validateJobs([job("i1", "w1", [".git"])]), /Invalid local job/);
});

test("validateBatchParameters reports the first failing check", async () => {
  const { validateBatchParameters } = await loadBatch();
  const valid = { root: "/r", worktreesRoot: "/w", taskId: "t1", jobs: [{}], timeoutMs: 1000, leaseMs: 60000, maxTurns: 2, maxStallTurns: 2 };
  validateBatchParameters(valid);
  assert.throws(() => validateBatchParameters({ ...valid, taskId: "" }), /Valid task and non-empty jobs/);
  assert.throws(() => validateBatchParameters({ ...valid, worktreesRoot: "/r/inside" }), /outside the integration checkout/);
  assert.throws(() => validateBatchParameters({ ...valid, timeoutMs: 0 }), /Invalid timeout or lease/);
  assert.throws(() => validateBatchParameters({ ...valid, leaseMs: 1 }), /Invalid timeout or lease/);
  assert.throws(() => validateBatchParameters({ ...valid, maxTurns: 0 }), /Invalid worker turn or stall limit/);
});

test("resolveWorkerDocker resolves per-provider images and credentials and refuses bad hosts", async () => {
  const { resolveWorkerDocker } = await loadBatch();
  const host = { platform: "linux", uid: 1000, gid: 1000 };
  const jobs = [{ agent: "codex", workerId: "w1" }, { agent: "claude", workerId: "w2" }];
  const docker = { image: "default:1", images: { codex: "codex:1" }, credentials: { w1: { K: "1" }, claude: { K: "2" } } };
  const resolved = resolveWorkerDocker({ docker, jobs, host });
  assert.deepEqual(resolved.images, { codex: "codex:1", claude: "default:1" });
  assert.deepEqual(resolved.credentialsFor(jobs[0]), { K: "1" });
  assert.deepEqual(resolved.credentialsFor(jobs[1]), { K: "2" });
  assert.throws(() => resolveWorkerDocker({ docker, jobs, host: { ...host, platform: "darwin" } }), /Linux Docker worker isolation/);
  assert.throws(() => resolveWorkerDocker({ docker, jobs, host: { ...host, uid: 0 } }), /non-root host user/);
  assert.throws(() => resolveWorkerDocker({ docker: { images: {}, credentials: {} }, jobs, host }), /Worker Docker image is required for provider codex/);
  assert.throws(() => resolveWorkerDocker({ docker, jobs: [{ agent: "codex", workerId: "w1", model: 3 }], host }), /Invalid local job model/);
});

test("jobModelEnv sets the provider-specific model variable only for a non-empty model", async () => {
  const { jobModelEnv } = await loadBatch();
  const base = { A: "1" };
  assert.equal(jobModelEnv({ agent: "codex" }, base), base);
  assert.equal(jobModelEnv({ agent: "codex", model: "  " }, base), base);
  assert.deepEqual(jobModelEnv({ agent: "codex", model: " m " }, base), { A: "1", AIDLC_CODEX_MODEL: "m" });
  assert.deepEqual(jobModelEnv({ agent: "opencode", model: "m" }, base), { A: "1", AIDLC_OPENCODE_MODEL: "m" });
  assert.deepEqual(jobModelEnv({ agent: "claude", model: "m" }, base), { A: "1", ANTHROPIC_MODEL: "m" });
});

test("decideNextStep maps every turn outcome to continue, stop or pause", async () => {
  const { decideNextStep } = await loadRuntime();
  const running = { action: { classification: "run_phase" } };
  const waiting = { action: { classification: "await_user" } };
  const limits = { maxStallTurns: 2 };
  const idle = { stopping: false, cancelled: false };
  const decide = (outcome: any, record: any = { stallTurns: 0 }, stopState = idle) => decideNextStep({ outcome, record, limits, stopState });
  assert.deepEqual(decide({ type: "completed", current: running }), { step: "continue" });
  assert.deepEqual(
    decide({ type: "completed", current: running }, { stallTurns: 2 }),
    { step: "pause", reason: "2 consecutive turns without observable progress" },
  );
  assert.deepEqual(decide({ type: "completed", current: waiting }, { stallTurns: 5 }), { step: "continue" });
  assert.deepEqual(decide({ type: "completed", current: running }, { stallTurns: 5 }, { stopping: true, cancelled: false }), { step: "continue" });
  assert.deepEqual(decide({ type: "agent_failed", error: new Error("x"), current: waiting }), { step: "continue" });
  assert.deepEqual(decide({ type: "agent_failed", error: new Error("x"), current: running }), { step: "pause", reason: "agent transport failure: x" });
  assert.deepEqual(
    decide({ type: "agent_failed", error: new Error("x"), current: running }, { stallTurns: 0 }, { stopping: true, cancelled: true }),
    { step: "stop", reason: "daemon cancelled the in-flight turn" },
  );
  assert.deepEqual(decide({ type: "build_failed", error: new Error("b") }), { step: "pause", reason: "build dispatch failure: b" });
  assert.deepEqual(
    decide({ type: "build_failed", error: new Error("b") }, { stallTurns: 0 }, { stopping: true, cancelled: false }),
    { step: "stop", reason: "daemon shutdown interrupted build dispatch" },
  );
  assert.equal(decide({ type: "context_failed" }).step, "pause");
  assert.deepEqual(
    decide({ type: "context_failed" }, { stallTurns: 0 }, { stopping: true, cancelled: false }),
    { step: "stop", reason: "daemon shutdown interrupted context generation" },
  );
  assert.deepEqual(decide({ type: "approvals_changed" }), { step: "pause", reason: "Approval evidence changed during an agent turn" });
  assert.throws(() => decide({ type: "completed", current: { action: { classification: "bogus" } } }), /Unknown nextAction classification/);
});
