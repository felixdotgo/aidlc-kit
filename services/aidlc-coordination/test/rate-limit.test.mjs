import assert from "node:assert/strict";
import test from "node:test";
import { createConcurrencyGate, createRateLimiter, DEFAULT_MAX_CONCURRENT_WAITS, DEFAULT_RATE_LIMIT_PER_MINUTE } from "../src/rate-limit.mjs";
import { callTool, isTransportError } from "../src/mcp-client.mjs";
import { FLEET_TOKENS, SINGLE_TOKEN, startApp } from "./app-harness.mjs";

const MINUTE_MS = 60000;
const RATE_LIMITED_TEXT = /^Rate limit exceeded; retry after \d+ ms$/;
const WAIT_ARGS = { workspace: "w", scope: "state", sinceRevision: 0, waitMs: 5000 };
const SLOT_POLL_MS = 20;
const SLOT_DEADLINE_MS = 3000;

const clock = (start = 1000000) => {
  let time = start;
  return { now: () => time, advance: (ms) => (time += ms) };
};

test("the defaults are 600 requests a minute and 16 concurrent waits", () => {
  assert.equal(DEFAULT_RATE_LIMIT_PER_MINUTE, 600);
  assert.equal(DEFAULT_MAX_CONCURRENT_WAITS, 16);
});

test("the token bucket allows a full burst, refuses the next request with a wait time and refills with the clock", () => {
  const time = clock();
  const limiter = createRateLimiter({ perMinute: 60, now: time.now });
  for (let index = 0; index < 60; index += 1) assert.equal(limiter.take("a").allowed, true);
  const refused = limiter.take("a");
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfterMs, 1000);
  assert.equal(limiter.take("b").allowed, true, "another principal has its own bucket");
  time.advance(999);
  assert.equal(limiter.take("a").allowed, false);
  time.advance(1);
  assert.equal(limiter.take("a").allowed, true);
  time.advance(10 * MINUTE_MS);
  for (let index = 0; index < 60; index += 1) assert.equal(limiter.take("a").allowed, true, "refill is capped at the burst size");
  assert.equal(limiter.take("a").allowed, false);
});

test("a rate of 0 disables the bucket and a cap of 0 disables the gate", () => {
  const limiter = createRateLimiter({ perMinute: 0 });
  for (let index = 0; index < 5000; index += 1) assert.equal(limiter.take("a").allowed, true);
  const gate = createConcurrencyGate({ max: 0 });
  for (let index = 0; index < 100; index += 1) assert.notEqual(gate.acquire("a"), null);
});

test("the concurrency gate counts per key and releases once", () => {
  const gate = createConcurrencyGate({ max: 2 });
  const first = gate.acquire("a");
  const second = gate.acquire("a");
  assert.equal(gate.acquire("a"), null);
  assert.notEqual(gate.acquire("b"), null);
  first();
  first();
  assert.equal(gate.held("a"), 1, "a second release of the same slot changes nothing");
  assert.notEqual(gate.acquire("a"), null);
  second();
});

test("over the request rate a tool call gets the RATE_LIMITED tool error and Retry-After; other principals and health checks are unaffected", async () => {
  const time = clock();
  const app = await startApp({ fleetMode: true, config: { rateLimitPerMinute: 3, now: time.now } });
  try {
    for (let index = 0; index < 3; index += 1) assert.equal((await app.call(FLEET_TOKENS.w1, "state_get", { workspace: "w" })).isError, false);
    const limited = await app.call(FLEET_TOKENS.w1, "state_get", { workspace: "w" });
    assert.equal(limited.isError, true);
    assert.equal(limited.value.code, "RATE_LIMITED");
    assert.match(limited.value.message, RATE_LIMITED_TEXT);
    assert.deepEqual(Object.keys(limited.value).sort(), ["code", "message"]);
    assert.equal((await app.call(FLEET_TOKENS.lead, "state_get", { workspace: "w" })).isError, false, "the lead has its own budget");
    const health = await fetch(new URL("/healthz", app.url));
    const ready = await fetch(new URL("/readyz", app.url));
    assert.deepEqual([health.status, ready.status], [200, 200]);
    time.advance(MINUTE_MS);
    assert.equal((await app.call(FLEET_TOKENS.w1, "state_get", { workspace: "w" })).isError, false);
  } finally {
    await app.stop();
  }
});

test("a rejected request that is not a single tool call gets HTTP 429 with Retry-After and a JSON-RPC error", async () => {
  const app = await startApp({ config: { rateLimitPerMinute: 1, now: clock().now } });
  try {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${SINGLE_TOKEN}` };
    const body = JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "state_get", arguments: { workspace: "w" } } }]);
    assert.equal((await fetch(app.url, { method: "POST", headers, body })).status, 200);
    const refused = await fetch(app.url, { method: "POST", headers, body });
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers.get("retry-after")) >= 1);
    const payload = await refused.json();
    assert.equal(payload.jsonrpc, "2.0");
    assert.match(payload.error.message, RATE_LIMITED_TEXT);
  } finally {
    await app.stop();
  }
});

test("the real MCP client surfaces RATE_LIMITED as a tool error with its code and never as a transport failure", async () => {
  const app = await startApp({ config: { rateLimitPerMinute: 1, now: clock().now } });
  try {
    const args = { workspace: "w" };
    await callTool({ url: app.url, token: SINGLE_TOKEN, name: "state_get", args });
    const error = await callTool({ url: app.url, token: SINGLE_TOKEN, name: "state_get", args }).then(
      () => assert.fail("expected a rejection"),
      (caught) => caught,
    );
    assert.equal(error.code, "RATE_LIMITED");
    assert.match(error.message, RATE_LIMITED_TEXT);
    assert.equal(isTransportError(error), false);
  } finally {
    await app.stop();
  }
});

test("the real MCP client reports an HTTP 429 as a plain HTTP error, which is not a transport failure and is not replayed", async () => {
  const app = await startApp({ config: { rateLimitPerMinute: 1, now: clock().now } });
  try {
    let attempts = 0;
    // The client always sends one tool call; wrapping it in a batch makes the service answer with HTTP 429.
    const fetchImpl = (url, options) => {
      attempts += 1;
      return fetch(url, { ...options, body: `[${options.body}]` });
    };
    await callTool({ url: app.url, token: SINGLE_TOKEN, name: "state_get", args: { workspace: "w" }, fetchImpl }).catch(() => {});
    const error = await callTool({ url: app.url, token: SINGLE_TOKEN, name: "state_get", args: { workspace: "w" }, fetchImpl }).then(
      () => assert.fail("expected a rejection"),
      (caught) => caught,
    );
    assert.match(error.message, /^MCP HTTP 429: .*Rate limit exceeded; retry after \d+ ms/);
    assert.equal(isTransportError(error), false);
    assert.equal(attempts, 2);
  } finally {
    await app.stop();
  }
});

test("lease renewals are never refused by the request rate limit", async () => {
  const app = await startApp({ fleetMode: true, config: { rateLimitPerMinute: 1, now: clock().now } });
  try {
    await app.call(FLEET_TOKENS.lead, "fleet_get", { workspace: "w" });
    assert.equal((await app.call(FLEET_TOKENS.lead, "fleet_get", { workspace: "w" })).value.code, "RATE_LIMITED");
    const renewal = await app.call(FLEET_TOKENS.lead, "supervisor_heartbeat", { workspace: "w", expectedRevision: 0, idempotencyKey: "h" });
    assert.notEqual(renewal.value?.code, "RATE_LIMITED");
  } finally {
    await app.stop();
  }
});

const startWait = (app, controller) =>
  fetch(app.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${SINGLE_TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "workspace_wait", arguments: WAIT_ARGS } }),
    signal: controller?.signal,
  });

const eventually = async (check) => {
  const deadline = Date.now() + SLOT_DEADLINE_MS;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < deadline, "condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_MS));
  }
};

test("concurrent workspace_wait calls are capped per principal and a slot is freed when the client disconnects", async () => {
  const app = await startApp({ config: { maxConcurrentWaits: 2, rateLimitPerMinute: 0 } });
  const controllers = [new AbortController(), new AbortController()];
  try {
    const pending = controllers.map((controller) => startWait(app, controller).catch(() => null));
    const refusedWait = () => app.call(SINGLE_TOKEN, "workspace_wait", { ...WAIT_ARGS, waitMs: 1 });
    const refused = await eventually(async () => {
      const outcome = await refusedWait();
      return outcome.value?.code === "RATE_LIMITED" ? outcome : null;
    });
    assert.match(refused.value.message, RATE_LIMITED_TEXT);
    assert.equal((await app.call(SINGLE_TOKEN, "state_get", { workspace: "w" })).isError, false, "other tools are not affected by the wait cap");
    controllers[0].abort();
    const admitted = await eventually(async () => {
      const outcome = await refusedWait();
      return outcome.isError ? null : outcome;
    });
    assert.equal(admitted.value.changed, false);
    controllers[1].abort();
    await Promise.all(pending);
  } finally {
    await app.stop();
  }
});

test("a wait that fails releases its slot", async () => {
  const app = await startApp({ config: { maxConcurrentWaits: 1, rateLimitPerMinute: 0 } });
  try {
    for (let index = 0; index < 3; index += 1) {
      const failed = await app.call(SINGLE_TOKEN, "workspace_wait", { ...WAIT_ARGS, scope: "fleet", waitMs: 1 });
      assert.equal(failed.value.code, "STATE_ERROR", "the fleet scope needs the fleet mode, and the slot is still free for the next call");
    }
    assert.equal((await app.call(SINGLE_TOKEN, "workspace_wait", { ...WAIT_ARGS, waitMs: 1 })).value.changed, false);
  } finally {
    await app.stop();
  }
});

test("with the defaults a burst of 500 calls from one principal is not throttled", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    for (let index = 0; index < 500; index += 1) assert.equal((await app.call(FLEET_TOKENS.w1, "state_get", { workspace: "w" })).isError, false);
  } finally {
    await app.stop();
  }
});
