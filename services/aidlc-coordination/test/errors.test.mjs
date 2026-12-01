import assert from "node:assert/strict";
import test from "node:test";
import { ForbiddenError, NotFoundError, RateLimitedError, TYPED_ERROR_CODE, ValidationError, deliberate, isTypedError } from "../src/errors.mjs";
import { LIFECYCLE_ERROR_CODE, LifecycleError } from "../src/core/errors.mjs";
import { errorPayload } from "../src/tools/support.mjs";
import { FLEET_TOKENS, PROJECT_ROOT, SINGLE_TOKEN, pre, startApp, upsert } from "./app-harness.mjs";

const DRIVER_MESSAGE = "SQLITE_ERROR: no such table: state_workspaces_secret in SELECT * FROM state_workspaces_secret at /srv/aidlc/private/mcp.db";
const SECRET_FRAGMENTS = ["SQLITE_ERROR", "state_workspaces_secret", "/srv/aidlc/private", "SELECT"];
const INTERNAL_MESSAGE = /^Internal error \(request [A-Za-z0-9._-]+\)$/;
const REQUEST_ID = "req-errors-1";

test("typed errors carry a stable classification code and keep their message", () => {
  const cases = [
    [new ValidationError("bad"), TYPED_ERROR_CODE.VALIDATION],
    [new ForbiddenError("no"), TYPED_ERROR_CODE.FORBIDDEN],
    [new NotFoundError("gone"), TYPED_ERROR_CODE.NOT_FOUND],
    [new RateLimitedError(12), TYPED_ERROR_CODE.RATE_LIMITED],
  ];
  for (const [error, code] of cases) {
    assert.equal(error.code, code);
    assert.ok(error instanceof Error && isTypedError(error));
  }
  assert.equal(new ValidationError("bad").message, "bad");
  assert.equal(new RateLimitedError(12).message, "Rate limit exceeded; retry after 12 ms");
});

test("the wire code of a deliberate error stays STATE_ERROR and an unexpected one is INTERNAL", () => {
  for (const error of [new ValidationError("a"), new ForbiddenError("b"), new NotFoundError("c")]) {
    assert.deepEqual(errorPayload(error, REQUEST_ID), { code: "STATE_ERROR", message: error.message });
  }
  assert.deepEqual(errorPayload(new RateLimitedError(5), REQUEST_ID), { code: "RATE_LIMITED", message: "Rate limit exceeded; retry after 5 ms" });
  for (const error of [new Error("plain"), new TypeError("x is undefined"), "a string", undefined, Object.assign(new Error("EACCES /etc/shadow"), { code: "EACCES" })]) {
    assert.deepEqual(errorPayload(error, REQUEST_ID), { code: "INTERNAL", message: `Internal error (request ${REQUEST_ID})` });
  }
});

test("deliberate() types the core's rule violations and leaves every other failure alone", () => {
  const plain = deliberate(() => {
    throw new Error("gate is not ready");
  });
  assert.throws(plain, (error) => error instanceof ValidationError && error.message === "gate is not ready" && error.cause instanceof Error);
  const unknown = deliberate(() => {
    throw new LifecycleError(LIFECYCLE_ERROR_CODE.UNKNOWN_TASK, "unknown task: T9");
  });
  assert.throws(unknown, (error) => error instanceof NotFoundError && error.message === "unknown task: T9");
  const notReady = deliberate(() => {
    throw new LifecycleError(LIFECYCLE_ERROR_CODE.GATE_NOT_READY, "gate not ready");
  });
  assert.throws(notReady, (error) => error instanceof ValidationError && error.message === "gate not ready");
  const bug = deliberate(() => null.property);
  assert.throws(bug, (error) => error instanceof TypeError && !isTypedError(error));
  assert.equal(deliberate((a, b) => a + b)(1, 2), 3);
});

test("a core rule violation reaches the agent with its text and the STATE_ERROR code", async () => {
  const app = await startApp({ fleetMode: false });
  try {
    const refused = await app.call(SINGLE_TOKEN, "state_apply", {
      ...pre("w", 0, "k1"),
      clientProjectRoot: PROJECT_ROOT,
      command: { type: "transition", taskId: "T-unknown", target: "plan" },
    });
    assert.equal(refused.isError, true);
    assert.equal(refused.value.code, "STATE_ERROR");
    assert.match(refused.value.message, /T-unknown/);
  } finally {
    await app.stop();
  }
});

test("an unexpected repository failure never reaches the response and is logged in full with the request id", async () => {
  const entries = [];
  const app = await startApp({ fleetMode: true, config: { log: (entry) => entries.push(entry) } });
  try {
    app.repository.get = async () => {
      throw new Error(DRIVER_MESSAGE);
    };
    app.repository.apply = async () => {
      throw new TypeError(`Cannot read properties of undefined (reading 'prepare') at ${DRIVER_MESSAGE}`);
    };
    const read = await app.call(FLEET_TOKENS.w1, "state_get", { workspace: "w" }, { "x-request-id": REQUEST_ID });
    assert.equal(read.isError, true);
    assert.deepEqual(read.value, { code: "INTERNAL", message: `Internal error (request ${REQUEST_ID})` });
    for (const fragment of SECRET_FRAGMENTS) assert.ok(!read.text.includes(fragment), fragment);
    const logged = entries.find((entry) => entry.event === "tool_failed" && entry.tool === "state_get");
    assert.equal(logged.requestId, REQUEST_ID);
    assert.equal(logged.code, "INTERNAL");
    assert.ok(logged.message.includes("SQLITE_ERROR") && logged.stack.includes("SQLITE_ERROR"));
    assert.ok(!JSON.stringify(logged).includes(FLEET_TOKENS.w1));

    const write = await app.call(
      FLEET_TOKENS.lead,
      "state_apply",
      { ...pre("w", 0, "k2"), clientProjectRoot: PROJECT_ROOT, leadEpoch: 1, command: upsert("T1") },
    );
    assert.match(write.value.message, INTERNAL_MESSAGE);
    for (const fragment of SECRET_FRAGMENTS) assert.ok(!write.text.includes(fragment), fragment);
    assert.ok(!write.text.includes("prepare"));
    const generated = entries.filter((entry) => entry.event === "tool_failed" && entry.tool === "state_apply");
    assert.match(write.value.message, new RegExp(`request ${generated[0].requestId}\\)`));
  } finally {
    await app.stop();
  }
});

test("a failure raised without any request id still gets one, shown to the agent and logged", async () => {
  const entries = [];
  const { buildServer } = await import("../src/server.mjs");
  const repository = {
    get: async () => {
      throw new Error(DRIVER_MESSAGE);
    },
  };
  const server = buildServer(repository, {}, null, null, { log: (entry) => entries.push(entry) });
  const response = await server._registeredTools.state_get.handler({ workspace: "w" });
  const payload = JSON.parse(response.content[0].text);
  assert.match(payload.message, INTERNAL_MESSAGE);
  assert.ok(payload.message.includes(entries[0].requestId));
  assert.ok(!response.content[0].text.includes("SQLITE_ERROR"));
});
