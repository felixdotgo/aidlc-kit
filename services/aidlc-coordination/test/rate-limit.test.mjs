import assert from "node:assert/strict";
import test from "node:test";
import { createConcurrencyGate, createRateLimiter, DEFAULT_MAX_CONCURRENT_WAITS, DEFAULT_RATE_LIMIT_PER_MINUTE } from "../src/rate-limit.mjs";
import { callTool, isTransportError } from "../src/mcp-client.mjs";
import { FLEET_TOKENS, PROJECT_ROOT, SINGLE_TOKEN, startApp, upsert } from "./app-harness.mjs";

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

test("a cost of several tokens is spent at once, and a cost above the whole bucket is never allowed", () => {
  const time = clock();
  const limiter = createRateLimiter({ perMinute: 60, now: time.now });
  assert.equal(limiter.take("a", 50).allowed, true);
  const refused = limiter.take("a", 20);
  assert.equal(refused.allowed, false);
  assert.equal(refused.retryAfterMs, 10000);
  assert.equal(limiter.take("b", 61).allowed, false);
  assert.equal(limiter.take("b", 60).allowed, true);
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

/** A sleep that records the wait and moves the limiter's clock, so the next attempt finds a refilled bucket (or not, when `advance` is false). */
const fakeSleep = (time, { advance = true } = {}) => {
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
    if (advance) time.advance(ms);
  };
  return { sleep, waits };
};

const BURST = 60;
const drain = async (app) => {
  for (let index = 0; index < BURST; index += 1) await app.call(SINGLE_TOKEN, "service_info", {});
};
const clientOptions = (app, extra = {}) => ({ url: app.url, token: SINGLE_TOKEN, ...extra });
const stateApply = (key, id = "T1") => ({ workspace: "w", expectedRevision: 0, idempotencyKey: key, clientProjectRoot: PROJECT_ROOT, command: upsert(id) });

test("the real MCP client waits the service's hint and repeats a rate-limited call, which then succeeds", async () => {
  const time = clock();
  const app = await startApp({ config: { rateLimitPerMinute: BURST, now: time.now } });
  try {
    const { sleep, waits } = fakeSleep(time);
    const args = { workspace: "w" };
    await drain(app);
    const value = await callTool(clientOptions(app, { name: "state_get", args, sleep }));
    assert.equal(value.revision, 0);
    assert.equal(waits.length, 1);
    assert.equal(waits[0], 1000, "the wait is the service's hint");
  } finally {
    await app.stop();
  }
});

test("after three retries the real MCP client throws the RATE_LIMITED error as before and is not a transport failure", async () => {
  const time = clock();
  const app = await startApp({ config: { rateLimitPerMinute: 1, now: time.now } });
  try {
    const { sleep, waits } = fakeSleep(time, { advance: false });
    const args = { workspace: "w" };
    await callTool(clientOptions(app, { name: "state_get", args, sleep }));
    const error = await callTool(clientOptions(app, { name: "state_get", args, sleep })).then(
      () => assert.fail("expected a rejection"),
      (caught) => caught,
    );
    assert.equal(error.code, "RATE_LIMITED");
    assert.match(error.message, RATE_LIMITED_TEXT);
    assert.equal(isTransportError(error), false);
    assert.equal(waits.length, 3, "three retries, four attempts");
    assert.ok(waits.every((ms) => ms <= 5000));
  } finally {
    await app.stop();
  }
});

test("a rate-limited mutation is applied exactly once and every attempt carries the same idempotency key", async () => {
  const time = clock();
  const app = await startApp({ config: { rateLimitPerMinute: BURST, now: time.now } });
  try {
    const { sleep } = fakeSleep(time);
    const bodies = [];
    const fetchImpl = (url, options) => {
      bodies.push(JSON.parse(options.body).params);
      return fetch(url, options);
    };
    await drain(app);
    const value = await callTool(clientOptions(app, { name: "state_apply", args: stateApply("once"), sleep, fetchImpl }));
    assert.equal(value.revision, 1);
    const applies = bodies.filter((params) => params.name === "state_apply");
    assert.equal(applies.length, 2, "one refused attempt and one applied");
    assert.deepEqual(applies[0], applies[1]);
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM state_events WHERE workspace = ?").get("w").n, 1);
  } finally {
    await app.stop();
  }
});

test("the retry wait is capped at 5000 ms, falls back to 1000 ms without a hint and never passes the caller's timeout", async () => {
  const time = clock();
  const fakeFetch = (message) => async (url, options) => {
    const id = JSON.parse(options.body).id;
    const result = { isError: true, content: [{ type: "text", text: JSON.stringify(message) }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const limited = (ms) => ({ code: "RATE_LIMITED", message: `Rate limit exceeded; retry after ${ms} ms` });
  const run = async (fetchImpl, options = {}) => {
    const { sleep, waits } = fakeSleep(time, { advance: false });
    await callTool({ url: "http://127.0.0.1:1/mcp", token: "t", name: "state_get", fetchImpl, sleep, now: time.now, ...options }).catch(() => {});
    return waits;
  };
  assert.deepEqual(await run(fakeFetch(limited(60000))), [5000, 5000, 5000]);
  assert.deepEqual(await run(fakeFetch(limited(250))), [250, 250, 250]);
  assert.deepEqual(await run(fakeFetch({ code: "RATE_LIMITED", message: "slow down" })), [1000, 1000, 1000]);
  assert.deepEqual(await run(fakeFetch({ code: "UNAVAILABLE", message: "Service is busy; retry the request" })), [1000, 1000, 1000]);
  assert.deepEqual(await run(fakeFetch({ code: "STATE_ERROR", message: "no" })), [], "other errors are never retried");
  assert.deepEqual(await run(fakeFetch(limited(3000)), { timeoutMs: 2000 }), [], "a wait that does not fit the timeout is not started");
  const header429 = async () => new Response("{}", { status: 429, headers: { "retry-after": "2" } });
  assert.deepEqual(await run(header429), [2000, 2000, 2000], "HTTP 429 without a hint in the body falls back to Retry-After");
});

test("the real MCP client surfaces an HTTP 429 after retrying it", async () => {
  const time = clock();
  const app = await startApp({ config: { rateLimitPerMinute: 1, now: time.now } });
  try {
    let attempts = 0;
    // The client always sends one tool call; wrapping it in a batch makes the service answer with HTTP 429.
    const fetchImpl = (url, options) => {
      attempts += 1;
      return fetch(url, { ...options, body: `[${options.body}]` });
    };
    const { sleep } = fakeSleep(time, { advance: false });
    const options = clientOptions(app, { name: "state_get", args: { workspace: "w" }, fetchImpl, sleep });
    await callTool(options).catch(() => {});
    attempts = 0;
    const error = await callTool(options).then(
      () => assert.fail("expected a rejection"),
      (caught) => caught,
    );
    assert.match(error.message, /^MCP HTTP 429: .*Rate limit exceeded; retry after \d+ ms/);
    assert.equal(isTransportError(error), false);
    assert.equal(attempts, 4);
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

const toolCall = (name, args = {}, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const postBody = (app, token, body) =>
  fetch(app.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
const HEARTBEAT_ARGS = { workspace: "w", expectedRevision: 0, idempotencyKey: "hb" };

test("a JSON-RPC batch is charged one token per message", async () => {
  const app = await startApp({ config: { rateLimitPerMinute: 5, now: clock().now } });
  try {
    const batch = (size) => Array.from({ length: size }, (_, index) => toolCall("service_info", {}, index + 1));
    assert.equal((await postBody(app, SINGLE_TOKEN, batch(4))).status, 200, "four messages cost four of five tokens");
    assert.equal((await postBody(app, SINGLE_TOKEN, batch(2))).status, 429, "two more do not fit");
    assert.equal((await postBody(app, SINGLE_TOKEN, toolCall("service_info"))).status, 200, "one token is left");
    assert.equal((await app.call(SINGLE_TOKEN, "service_info", {})).value.code, "RATE_LIMITED", "and then the bucket is empty");
  } finally {
    await app.stop();
  }
});

test("a heartbeat batch, an unknown tool and a heartbeat tool of another role are charged; a single registered heartbeat is not", async () => {
  const time = clock();
  const app = await startApp({ fleetMode: true, config: { rateLimitPerMinute: 2, now: time.now } });
  try {
    const lead = FLEET_TOKENS.lead;
    const heartbeat = (id) => toolCall("supervisor_heartbeat", HEARTBEAT_ARGS, id);
    assert.equal((await postBody(app, lead, [heartbeat(1), heartbeat(2), heartbeat(3)])).status, 429, "a batch of heartbeats costs three tokens of two");
    assert.equal((await postBody(app, lead, toolCall("not_a_tool"))).status, 200);
    assert.equal((await postBody(app, lead, toolCall("not_a_tool"))).status, 200);
    const refusedUnknown = await app.call(lead, "not_a_tool", {});
    assert.equal(refusedUnknown.value?.code, "RATE_LIMITED", "an unknown tool name is charged");
    const worker = FLEET_TOKENS.w1;
    await postBody(app, worker, toolCall("fleet_get", { workspace: "w" }));
    await postBody(app, worker, toolCall("fleet_get", { workspace: "w" }));
    const lease = await app.call(worker, "supervisor_heartbeat", HEARTBEAT_ARGS);
    assert.equal(lease.value.code, "RATE_LIMITED", "a lead-only heartbeat called by a worker is charged");
    const single = await startApp({ config: { rateLimitPerMinute: 1, now: time.now } });
    try {
      await single.call(SINGLE_TOKEN, "service_info", {});
      assert.equal((await single.call(SINGLE_TOKEN, "supervisor_heartbeat", HEARTBEAT_ARGS)).value.code, "RATE_LIMITED", "single-token mode has no heartbeat tool: charged");
    } finally {
      await single.stop();
    }
  } finally {
    await app.stop();
  }
});

test("registered heartbeats draw from their own bucket of ten times the rate, so a flood of them is still bounded", async () => {
  const app = await startApp({ fleetMode: true, config: { rateLimitPerMinute: 2, now: clock().now } });
  try {
    const lead = FLEET_TOKENS.lead;
    await app.call(lead, "fleet_get", { workspace: "w" });
    await app.call(lead, "fleet_get", { workspace: "w" });
    assert.equal((await app.call(lead, "fleet_get", { workspace: "w" })).value.code, "RATE_LIMITED", "the request bucket is empty");
    const codes = [];
    for (let index = 0; index < 20; index += 1) codes.push((await app.call(lead, "supervisor_heartbeat", HEARTBEAT_ARGS)).value?.code);
    assert.equal(codes.filter((code) => code === "RATE_LIMITED").length, 0, "the first twenty (ten times two) are admitted");
    assert.equal((await app.call(lead, "supervisor_heartbeat", HEARTBEAT_ARGS)).value.code, "RATE_LIMITED", "the twenty-first is refused");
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
