import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-heartbeat.mjs"));

const INTERVAL = 60000;
const LEASE = 300000;
const SMALL_STEP = 1000;

type Step = "ok" | "transient" | "limited" | "conflict";

/** A manual timer and clock: `tick()` advances the clock and runs the heartbeat callback to completion. */
const harness = () => {
  let callback: () => void = () => {};
  let clock = 0;
  return {
    now: () => clock,
    setIntervalFn: (fn: () => void) => { callback = fn; return { unref() {} }; },
    clearIntervalFn: () => {},
    tick: async (heartbeat: any, ms = INTERVAL) => { clock += ms; callback(); await heartbeat.settled(); },
  };
};

const outcomes = (steps: Step[]) => async () => {
  const step = steps.shift();
  if (step === "transient") throw Object.assign(new Error("fetch failed"), { transport: true });
  if (step === "limited") throw Object.assign(new Error("Rate limit exceeded; retry after 1000 ms"), { code: "RATE_LIMITED" });
  if (step === "conflict") throw Object.assign(new Error("lease lost"), { code: "FLEET_CONFLICT" });
};

test("two transient renewal failures followed by a success do not abort", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  const heartbeat = startHeartbeat(outcomes(["transient", "transient", "ok", "transient", "transient", "ok"]), INTERVAL, { ...t, leaseMs: LEASE });
  for (let i = 0; i < 6; i += 1) await t.tick(heartbeat, SMALL_STEP);
  assert.equal(heartbeat.signal.aborted, false);
  assert.equal(heartbeat.failure(), undefined);
  await heartbeat.stop();
});

test("a RATE_LIMITED or UNAVAILABLE renewal failure is transient like a transport failure and does not abort once", async () => {
  const { startHeartbeat, isTransientRenewalFailure } = await load();
  assert.equal(isTransientRenewalFailure(Object.assign(new Error("busy"), { code: "UNAVAILABLE" })), true);
  assert.equal(isTransientRenewalFailure(Object.assign(new Error("x"), { code: "STATE_ERROR" })), false);
  const t = harness();
  const heartbeat = startHeartbeat(outcomes(["limited", "ok", "limited", "limited", "ok"]), INTERVAL, { ...t, leaseMs: LEASE });
  for (let i = 0; i < 5; i += 1) await t.tick(heartbeat, SMALL_STEP);
  assert.equal(heartbeat.signal.aborted, false);
  assert.equal(heartbeat.failure(), undefined);
  await heartbeat.stop();
});

test("three consecutive transient failures abort", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  const seen: unknown[] = [];
  const heartbeat = startHeartbeat(outcomes(["transient", "transient", "transient"]), INTERVAL, { ...t, leaseMs: LEASE, onFailure: (e: unknown) => seen.push(e) });
  await t.tick(heartbeat, SMALL_STEP);
  await t.tick(heartbeat, SMALL_STEP);
  assert.equal(heartbeat.signal.aborted, false);
  await t.tick(heartbeat, SMALL_STEP);
  assert.equal(heartbeat.signal.aborted, true);
  assert.equal(heartbeat.failure().transport, true);
  assert.equal(seen.length, 1);
  await heartbeat.stop();
});

test("an authoritative failure aborts immediately, plain errors included", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  const heartbeat = startHeartbeat(outcomes(["conflict"]), INTERVAL, { ...t });
  await t.tick(heartbeat, SMALL_STEP);
  assert.equal(heartbeat.signal.aborted, true);
  assert.equal(heartbeat.failure().code, "FLEET_CONFLICT");
  await heartbeat.stop();
  const t2 = harness();
  const plain = startHeartbeat(async () => { throw new Error("Remote coordination HTTP 401"); }, INTERVAL, { ...t2 });
  await t2.tick(plain, SMALL_STEP);
  assert.equal(plain.signal.aborted, true);
  await plain.stop();
});

test("a transient failure aborts once the lease no longer covers another attempt", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  const heartbeat = startHeartbeat(outcomes(["transient", "transient"]), INTERVAL, { ...t, leaseMs: LEASE });
  await t.tick(heartbeat, INTERVAL); // 240s left, above one interval
  assert.equal(heartbeat.signal.aborted, false);
  await t.tick(heartbeat, LEASE - 2 * INTERVAL + SMALL_STEP); // 59s left
  assert.equal(heartbeat.signal.aborted, true);
  await heartbeat.stop();
});

test("a successful renewal extends the lease window", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  const heartbeat = startHeartbeat(outcomes(["ok", "transient"]), INTERVAL, { ...t, leaseMs: LEASE });
  await t.tick(heartbeat, 200000);
  await t.tick(heartbeat, INTERVAL);
  assert.equal(heartbeat.signal.aborted, false);
  await heartbeat.stop();
});

test("without a known lease, or with a lease close to three intervals, the first transient failure aborts as before", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  const unknownLease = startHeartbeat(outcomes(["transient"]), INTERVAL, { ...t });
  await t.tick(unknownLease);
  assert.equal(unknownLease.signal.aborted, true);
  await unknownLease.stop();
  const t2 = harness();
  const tightLease = startHeartbeat(outcomes(["transient"]), INTERVAL, { ...t2, leaseMs: 3 * INTERVAL });
  await t2.tick(tightLease);
  assert.equal(tightLease.signal.aborted, true);
  await tightLease.stop();
});

test("the lease window counts from when the last successful renewal was sent, not answered", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  let clockAdvance = 0;
  const now = () => t.now() + clockAdvance;
  const steps = ["slow-ok", "transient"];
  const renew = async () => {
    const step = steps.shift();
    if (step === "slow-ok") { clockAdvance += 2 * INTERVAL; return; }
    throw Object.assign(new Error("fetch failed"), { transport: true });
  };
  const heartbeat = startHeartbeat(renew, INTERVAL, { ...t, now, leaseMs: LEASE });
  await t.tick(heartbeat); // sent at 60s, answered at 180s
  await t.tick(heartbeat); // fails at 240s: 180s since the send, 120s left, not more than two intervals
  assert.equal(heartbeat.signal.aborted, true);
  await heartbeat.stop();
});
