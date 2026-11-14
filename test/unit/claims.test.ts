import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import test from "node:test";

const lib = resolve("dist/assets/.agents/aidlc/scripts/lib");
const claims = async (): Promise<any> => import(join(lib, "claims.mjs"));

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const assignment = (state: string, expires: number) => ({
  id: "a1", taskId: "t", itemId: "i", workerId: "w", ownedPaths: ["src/a"], attempt: 2, state,
  leaseExpiresAt: iso(expires), commit: "abc", updatedAt: iso(NOW - 1000),
});
const job = (state: string, expiresAt: string | undefined) => ({
  id: "j1", taskId: "t", itemId: "i", workerId: "w", ownedPaths: ["src/a"], attempt: 3, epoch: 4, state, expiresAt, commitSha: "def",
});

test("fromAssignment maps every local state and expires only a leased claim at the boundary", async () => {
  const { toClaim, CLAIM_SOURCE } = await claims();
  const expected: Record<string, string> = { reported: "reported", uncertain: "uncertain", integrated: "integrated", released: "released" };
  for (const [state, effective] of Object.entries(expected)) {
    const claim = toClaim.fromAssignment(assignment(state, NOW - 5000), NOW);
    assert.equal(claim.state, state);
    assert.equal(claim.effectiveState, effective);
  }
  assert.equal(toClaim.fromAssignment(assignment("leased", NOW + 1), NOW).effectiveState, "leased");
  assert.equal(toClaim.fromAssignment(assignment("leased", NOW), NOW).effectiveState, "expired");
  const claim = toClaim.fromAssignment(assignment("leased", NOW + 1), NOW);
  assert.deepEqual(claim, {
    id: "a1", taskId: "t", itemId: "i", workerId: "w", ownedPaths: ["src/a"], state: "leased", effectiveState: "leased",
    leaseExpiresAt: iso(NOW + 1), attempt: 2, commit: "abc", updatedAt: iso(NOW - 1000), epoch: null, source: CLAIM_SOURCE.LOCAL,
  });
});

test("fromJob maps every fleet state and expires only a leased job at the boundary", async () => {
  const { toClaim, CLAIM_SOURCE } = await claims();
  for (const state of ["ready", "reported", "uncertain", "integrated"]) {
    const claim = toClaim.fromJob(job(state, iso(NOW - 5000)), NOW);
    assert.equal(claim.state, state);
    assert.equal(claim.effectiveState, state);
  }
  assert.equal(toClaim.fromJob(job("leased", iso(NOW + 1)), NOW).effectiveState, "leased");
  assert.equal(toClaim.fromJob(job("leased", iso(NOW)), NOW).effectiveState, "expired");
  assert.equal(toClaim.fromJob(job("leased", undefined), NOW).effectiveState, "expired");
  const claim = toClaim.fromJob(job("leased", iso(NOW + 1)), NOW);
  assert.deepEqual(claim, {
    id: "j1", taskId: "t", itemId: "i", workerId: "w", ownedPaths: ["src/a"], state: "leased", effectiveState: "leased",
    leaseExpiresAt: iso(NOW + 1), attempt: 3, commit: "def", updatedAt: null, epoch: 4, source: CLAIM_SOURCE.FLEET,
  });
});

test("CLAIM_STATE is the union of both backends' states", async () => {
  const { CLAIM_STATE } = await claims();
  assert.deepEqual(Object.values(CLAIM_STATE).sort(), ["integrated", "leased", "ready", "released", "reported", "uncertain"]);
});

test("formatLeaseDuration words minutes and seconds", async () => {
  const { formatLeaseDuration } = await claims();
  assert.equal(formatLeaseDuration(300000), "5 minutes");
  assert.equal(formatLeaseDuration(60000), "1 minute");
  assert.equal(formatLeaseDuration(30000), "30 seconds");
});
