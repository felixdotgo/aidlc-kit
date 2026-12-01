import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_IDEMPOTENCY_TTL_DAYS,
  IDEMPOTENCY_PURGE_INTERVAL_MS,
  REPLAY,
  classifyReplay,
  isPurgeDue,
  isRetentionEnabled,
  requestDigest,
  retentionCutoff,
} from "../src/domain/idempotency.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

test("a replay matches unless a stored principal or digest differs from a supplied one", () => {
  const stored = { principal: "writer:human", digest: "d1" };
  assert.equal(classifyReplay(stored, "writer:human", "d1"), REPLAY.MATCH);
  assert.equal(classifyReplay(stored, "writer:other", "d1"), REPLAY.MISMATCH);
  assert.equal(classifyReplay(stored, "writer:human", "d2"), REPLAY.MISMATCH);
});

test("rows without a stored principal or digest, and requests that supply none, match", () => {
  assert.equal(classifyReplay({ principal: null, digest: null }, "p", "d"), REPLAY.MATCH);
  assert.equal(classifyReplay({ principal: undefined, digest: undefined }, "p", "d"), REPLAY.MATCH);
  assert.equal(classifyReplay({ principal: "p", digest: "d" }, undefined, undefined), REPLAY.MATCH);
  assert.equal(classifyReplay({ principal: null, digest: "d" }, "p", "d"), REPLAY.MATCH);
});

test("requestDigest is stable and depends on every part", () => {
  assert.equal(requestDigest("a", { b: 1 }), requestDigest("a", { b: 1 }));
  assert.notEqual(requestDigest("a", { b: 1 }), requestDigest("a", { b: 2 }));
  assert.notEqual(requestDigest("a", "b"), requestDigest("b", "a"));
});

test("retention: 7 days by default, 0 disables, the cutoff is the TTL before now, purges are an hour apart", () => {
  assert.equal(DEFAULT_IDEMPOTENCY_TTL_DAYS, 7);
  assert.equal(isRetentionEnabled(0), false);
  assert.equal(isRetentionEnabled(7), true);
  assert.equal(retentionCutoff(10 * DAY_MS, 7), 3 * DAY_MS);
  assert.equal(isPurgeDue(undefined, 0), true);
  assert.equal(isPurgeDue(0, IDEMPOTENCY_PURGE_INTERVAL_MS - 1), false);
  assert.equal(isPurgeDue(0, IDEMPOTENCY_PURGE_INTERVAL_MS), true);
});
