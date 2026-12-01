import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-heartbeat.mjs"));

const INTERVAL = 60000;
const LEASE = 300000;
const SMALL_STEP = 1000;

type Step = "ok" | "transient" | "conflict";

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
  if (step === "conflict") throw Object.assign(new Error("lease lost"), { code: "FLEET_CONFLICT" });
};

test("two transient renewal failures followed by a success do not abort", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  const heartbeat = startHeartbeat(outcomes(["transient", "transient", "ok", "transient", "transient", "ok"]), INTERVAL, { ...t });
  for (let i = 0; i < 6; i += 1) await t.tick(heartbeat, SMALL_STEP);
  assert.equal(heartbeat.signal.aborted, false);
  assert.equal(heartbeat.failure(), undefined);
  await heartbeat.stop();
});

test("three consecutive transient failures abort", async () => {
  const { startHeartbeat } = await load();
  const t = harness();
  const seen: unknown[] = [];
  const heartbeat = startHeartbeat(outcomes(["transient", "transient", "transient"]), INTERVAL, { ...t, onFailure: (e: unknown) => seen.push(e) });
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

test("a transient failure aborts once the lease has less than one interval left", async () => {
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
