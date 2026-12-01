import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-shared.mjs"));
const bounds = { maxTurns: 10, turnTimeoutMs: 100 };
const defaults = { maxTurns: 3, turnTimeoutMs: 50 };

test("pendingFeedback lists cancelled-gate feedback not followed by an approval of the same gate", async () => {
  const { pendingFeedback } = await load();
  const diagnostic = (gate: string, text: string) => ({ kind: "diagnostic", detail: `Cancelled gate wait at ${gate}: ${text}` });
  const approval = (gate: string) => ({ kind: "approval", result: "pass", gate });
  const task = { evidence: [diagnostic("G0_confirm", "a"), approval("G0_confirm"), diagnostic("G1_review", "b"), approval("G0_confirm"), { kind: "diagnostic", detail: "other" }] };
  assert.deepEqual(pendingFeedback(task), ["Cancelled gate wait at G1_review: b"]);
  assert.deepEqual(pendingFeedback({}), []);
});

test("limit helpers keep the strict and the coercing validation and their error text", async () => {
  const { assertLimitSet, resolveLimitSet, boundedInteger } = await load();
  assert.deepEqual(resolveLimitSet({}, defaults, bounds), defaults);
  assert.deepEqual(resolveLimitSet({ maxTurns: "7" }, defaults, bounds), { maxTurns: 7, turnTimeoutMs: 50 });
  assert.throws(() => resolveLimitSet({ maxTurns: 11 }, defaults, bounds), /maxTurns must be an integer from 1 to 10/);
  assert.throws(() => assertLimitSet({ maxTurns: "7", turnTimeoutMs: 5 }, defaults, bounds), /maxTurns must be an integer from 1 to 10/);
  assert.throws(() => boundedInteger(0, "x", 5), /x must be an integer from 1 to 5/);
  assert.equal(boundedInteger(5, "x", 5), 5);
});

test("resolveLimitSet keeps a bound without a default optional: omitted when unset, validated when set", async () => {
  const { resolveLimitSet, assertLimitSet } = await load();
  const withBudget = { ...bounds, maxTotalTokens: 1000 };
  assert.deepEqual(resolveLimitSet({}, defaults, withBudget), defaults);
  assert.deepEqual(resolveLimitSet({ maxTotalTokens: null }, defaults, withBudget), defaults);
  assert.deepEqual(resolveLimitSet({ maxTotalTokens: "250" }, defaults, withBudget), { ...defaults, maxTotalTokens: 250 });
  assert.throws(() => resolveLimitSet({ maxTotalTokens: 0 }, defaults, withBudget), /maxTotalTokens must be an integer from 1 to 1000/);
  assert.throws(() => resolveLimitSet({ maxTotalTokens: 1001 }, defaults, withBudget), /maxTotalTokens must be an integer from 1 to 1000/);
  // The strict fleet check still covers only the defaulted keys.
  assert.equal(assertLimitSet({ maxTurns: 3, turnTimeoutMs: 50 }, defaults, withBudget).maxTurns, 3);
});

test("startHeartbeat records the first failure, aborts the signal and stops cleanly", async () => {
  const { startHeartbeat, runWithHeartbeat } = await load();
  const seen: unknown[] = [];
  const heartbeat = startHeartbeat(async () => { throw new Error("lost"); }, 5, { onFailure: (error: unknown) => seen.push(error) });
  await new Promise((done) => setTimeout(done, 40));
  await heartbeat.stop();
  assert.equal(heartbeat.signal.aborted, true);
  assert.equal(heartbeat.failure().message, "lost");
  assert.equal(seen.length >= 1, true);
  await assert.rejects(
    runWithHeartbeat(async () => { throw new Error("gone"); }, 5, () => new Promise((done) => setTimeout(done, 40)), (failure: Error) => new Error(`wrapped ${failure.message}`)),
    /wrapped gone/,
  );
  assert.equal(await runWithHeartbeat(async () => {}, 5, async () => "ok", () => new Error("never")), "ok");
});

test("workerInstructionFooter joins the path-specific sentences with one shared commit instruction", async () => {
  const { workerInstructionFooter, hasCompletionMarker } = await load();
  const footer = workerInstructionFooter({ scope: "Scope.", lifecycle: "Lifecycle.", commitLeadIn: "End with" });
  assert.equal(footer, "Scope. Lifecycle. End with a Conventional Commits message on its own line as AI-DLC-COMMIT: type(scope): subject (for example AI-DLC-COMMIT: docs(ui): add web UI improvement proposal), followed by AI-DLC-ITEM-COMPLETE on its own line.");
  assert.equal(hasCompletionMarker("done\n  AI-DLC-ITEM-COMPLETE \n"), true);
  assert.equal(hasCompletionMarker("AI-DLC-ITEM-COMPLETE?"), false);
  assert.equal(hasCompletionMarker(undefined), false);
});

test("snapshot helpers fingerprint, copy, delete and refuse unsafe targets", async () => {
  const { snapshotFingerprint, applySnapshotChanges } = await load();
  const base = mkdtempSync(join(tmpdir(), "aidlc-shared-"));
  try {
    const snapshot = join(base, "snap");
    const checkout = join(base, "checkout");
    mkdirSync(join(snapshot, "d"), { recursive: true });
    mkdirSync(checkout);
    writeFileSync(join(snapshot, "d", "a.txt"), "one");
    writeFileSync(join(checkout, "gone.txt"), "x");
    const first = snapshotFingerprint(snapshot, ["d/a.txt", "gone.txt"]);
    writeFileSync(join(snapshot, "d", "a.txt"), "two");
    assert.notEqual(snapshotFingerprint(snapshot, ["d/a.txt", "gone.txt"]), first);
    chmodSync(join(snapshot, "d", "a.txt"), 0o755);
    applySnapshotChanges(snapshot, checkout, ["d/a.txt", "gone.txt"]);
    assert.equal(readFileSync(join(checkout, "d", "a.txt"), "utf8"), "two");
    assert.equal(lstatSync(join(checkout, "d", "a.txt")).mode & 0o777, 0o755);
    assert.equal(existsSync(join(checkout, "gone.txt")), false);
    symlinkSync(join(base, "elsewhere"), join(checkout, "link.txt"));
    writeFileSync(join(snapshot, "link.txt"), "y");
    assert.throws(() => applySnapshotChanges(snapshot, checkout, ["link.txt"]), /Unsafe integration target/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("commitWorkerPaths stages scoped paths and commits only when something is staged on request", async () => {
  const { commitWorkerPaths } = await load();
  const calls: string[][] = [];
  const run = (staged: string) => (cwd: string, ...args: string[]) => { calls.push([cwd, ...args]); return args.includes("--name-only") ? staged : ""; };
  assert.equal(commitWorkerPaths(run(""), "/w", ["a"], () => "msg", { onlyIfStaged: true }), false);
  assert.equal(calls.some((call) => call.includes("commit")), false);
  calls.length = 0;
  assert.equal(commitWorkerPaths(run("a\n"), "/w", ["a"], () => "msg", { onlyIfStaged: true }), true);
  assert.deepEqual(calls.at(-1), ["/w", "-c", "user.name=AI-DLC worker", "-c", "user.email=aidlc-worker@localhost", "commit", "--no-verify", "-m", "msg"]);
  calls.length = 0;
  assert.equal(commitWorkerPaths(run(""), "/w", ["a"], () => "msg"), true);
  assert.equal(calls.length, 2);
});
