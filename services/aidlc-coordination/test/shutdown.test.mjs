import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { SHUTDOWN_FAILURE_EXIT_CODE, closeListener, createShutdownHandler } from "../src/shutdown.mjs";
import { runMainToExit, startService } from "./service-process.mjs";

const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "shutdown-test", version: "0" } },
});
const SPLIT_AT = 20;
const WRITE_DELAY_MS = 400;

const fakeListener = () => ({
  closed: false,
  close(callback) {
    this.closed = true;
    setImmediate(() => callback());
  },
});

test("shutdown closes the listener, then every closer in order, then exits 0", async () => {
  const events = [];
  const listener = fakeListener();
  const handler = createShutdownHandler({
    listener,
    closers: [async () => events.push("a"), async () => events.push("b")],
    exit: (code) => events.push(`exit:${code}`),
    log: () => {},
  });
  await handler("SIGTERM");
  assert.equal(listener.closed, true);
  assert.deepEqual(events, ["a", "b", "exit:0"]);
});

test("a second signal exits immediately with a failure code", async () => {
  const exits = [];
  const listener = { close() {} };
  const handler = createShutdownHandler({ listener, closers: [], exit: (code) => exits.push(code), log: () => {}, setTimer: () => 1, clearTimer: () => {} });
  handler("SIGTERM");
  await handler("SIGTERM");
  assert.deepEqual(exits, [SHUTDOWN_FAILURE_EXIT_CODE]);
});

test("a stuck request is cut off by the forced-exit timer", async () => {
  const exits = [];
  const timers = [];
  const listener = { close() {} };
  const handler = createShutdownHandler({
    listener,
    closers: [],
    exit: (code) => exits.push(code),
    log: () => {},
    timeoutMs: 123,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    clearTimer: () => {},
  });
  handler("SIGTERM");
  assert.equal(timers[0].ms, 123);
  timers[0].fn();
  assert.deepEqual(exits, [SHUTDOWN_FAILURE_EXIT_CODE]);
});

test("a failing closer is logged and exits with a failure code", async () => {
  const exits = [];
  const logs = [];
  const handler = createShutdownHandler({
    listener: fakeListener(),
    closers: [async () => { throw new Error("boom"); }],
    exit: (code) => exits.push(code),
    log: (entry) => logs.push(entry),
  });
  await handler("SIGINT");
  assert.deepEqual(exits, [SHUTDOWN_FAILURE_EXIT_CODE]);
  assert.ok(logs.some((entry) => entry.event === "shutdown_failed" && entry.message === "boom"));
});

test("closeListener waits for an in-flight request and drops idle keep-alive connections", async () => {
  const server = http.createServer((req, res) => setTimeout(() => res.end("done"), 150));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const agent = new http.Agent({ keepAlive: true });
  const response = new Promise((resolve) => http.get({ port: server.address().port, host: "127.0.0.1", agent }, (res) => {
    let body = "";
    res.on("data", (chunk) => { body += chunk; });
    res.on("end", () => resolve(body));
  }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await closeListener(server);
  assert.equal(await response, "done");
  agent.destroy();
});

test("SIGTERM during an in-flight request lets it complete, then the process exits 0", async () => {
  const service = await startService();
  try {
    const request = http.request({
      host: "127.0.0.1",
      port: service.port,
      method: "POST",
      path: "/mcp",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "content-length": Buffer.byteLength(INITIALIZE_BODY) },
    });
    const response = new Promise((resolve, reject) => {
      request.on("response", (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      request.on("error", reject);
    });
    request.write(INITIALIZE_BODY.slice(0, SPLIT_AT));
    await new Promise((resolve) => setTimeout(resolve, 100));
    service.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, WRITE_DELAY_MS));
    assert.equal(service.child.exitCode, null, "the process must wait for the in-flight request");
    request.end(INITIALIZE_BODY.slice(SPLIT_AT));
    const result = await response;
    assert.equal(result.status, 200);
    assert.match(result.body, /aidlc-coordination/);
    const exit = await service.exited;
    assert.equal(exit.code, 0);
    assert.match(service.stderr(), /"event":"shutdown_started"/);
    assert.match(service.stderr(), /"event":"shutdown_complete"/);
  } finally {
    await service.stop();
  }
});

test("SIGTERM on an idle service exits 0 promptly", async () => {
  const service = await startService();
  try {
    service.child.kill("SIGTERM");
    const exit = await service.exited;
    assert.equal(exit.code, 0);
  } finally {
    await service.stop();
  }
});

test("start-up fails fast with one line per configuration problem", async () => {
  const { code, stderr } = await runMainToExit({ MCP_STATE_DATABASE: "postgresql", MCP_STATE_PORT: "99999" });
  assert.equal(code, 1);
  assert.match(stderr, /- MCP_STATE_DATABASE must be one of: sqlite, postgres/);
  assert.match(stderr, /- MCP_STATE_PORT must be an integer between 0 and 65535/);
});
