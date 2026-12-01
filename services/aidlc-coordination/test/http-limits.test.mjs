import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import { JSON_BODY_LIMIT, createHttpApp, hostnameOf } from "../src/http-app.mjs";
import { loadConfig } from "../src/config.mjs";
import { FLEET_TOKENS, HOST, SINGLE_TOKEN, startApp } from "./app-harness.mjs";

const JSON_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${SINGLE_TOKEN}` };
const PARSE_ERROR_CODE = -32700;
const INVALID_REQUEST_CODE = -32600;
const INTERNAL_ERROR_CODE = -32603;
const SHORT_TOKEN_EVENT = "single_token_short";

const post = (app, body, headers = JSON_HEADERS) => fetch(app.url, { method: "POST", headers, body });

/** One request with an arbitrary Host header (fetch cannot set it). */
const withHost = (app, hostHeader) =>
  new Promise((resolve, reject) => {
    const url = new URL(app.url);
    const req = request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { ...JSON_HEADERS, host: hostHeader } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  });

test("the JSON body limit is a named constant with the value of the body parser's default", () => {
  assert.equal(JSON_BODY_LIMIT, "100kb");
});

test("malformed JSON gets a JSON-RPC parse error with HTTP 400, not an HTML page", async () => {
  const entries = [];
  const app = await startApp({ config: { log: (entry) => entries.push(entry) } });
  try {
    const response = await post(app, '{"jsonrpc": "2.0", broken');
    assert.equal(response.status, 400);
    assert.match(response.headers.get("content-type"), /application\/json/);
    const body = await response.json();
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.error.code, PARSE_ERROR_CODE);
    assert.equal(body.id, null);
    assert.ok(!JSON.stringify(body).includes("broken"), "the offending text is not echoed");
    assert.ok(!JSON.stringify(body).includes("at "), "no stack");
    const logged = entries.find((entry) => entry.event === "http_request_failed");
    assert.equal(logged.status, 400);
    assert.ok(logged.requestId);
  } finally {
    await app.stop();
  }
});

test("an oversized body gets HTTP 413 as a JSON-RPC error", async () => {
  const app = await startApp();
  try {
    const response = await post(app, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(200 * 1024) } }));
    assert.equal(response.status, 413);
    const body = await response.json();
    assert.equal(body.error.code, INVALID_REQUEST_CODE);
    assert.match(body.error.message, /100kb/);
  } finally {
    await app.stop();
  }
});

test("an unsupported content encoding gets HTTP 415 as a JSON-RPC error", async () => {
  const app = await startApp();
  try {
    const response = await post(app, "{}", { ...JSON_HEADERS, "content-encoding": "x-unknown" });
    assert.equal(response.status, 415);
    assert.equal((await response.json()).error.code, INVALID_REQUEST_CODE);
  } finally {
    await app.stop();
  }
});

test("an unexpected failure before a tool answers with the request id and logs the detail", async () => {
  const entries = [];
  const failingBuild = () => {
    throw new Error("EACCES: permission denied, open '/srv/aidlc/private/secret.db'");
  };
  const repository = { get: async () => ({}) };
  const config = { host: HOST, fleetEnabled: false, token: SINGLE_TOKEN, log: (entry) => entries.push(entry) };
  const listener = createHttpApp(config, { repository, coordination: null, fleet: null }, failingBuild).listen(0, HOST);
  await new Promise((resolve) => listener.once("listening", resolve));
  try {
    const url = `http://${HOST}:${listener.address().port}/mcp`;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const response = await fetch(url, { method: "POST", headers: { ...JSON_HEADERS, "x-request-id": "pre-tool-1" }, body });
    assert.equal(response.status, 500);
    const payload = await response.json();
    assert.equal(payload.error.code, INTERNAL_ERROR_CODE);
    assert.equal(payload.error.message, "Internal error (request pre-tool-1)");
    assert.ok(!JSON.stringify(payload).includes("EACCES"));
    const logged = entries.find((entry) => entry.event === "http_request_failed");
    assert.equal(logged.requestId, "pre-tool-1");
    assert.ok(logged.message.includes("EACCES") && logged.stack.includes("EACCES"));
  } finally {
    listener.closeAllConnections?.();
    await new Promise((resolve) => listener.close(resolve));
  }
});

test("a GET on /mcp is a JSON-RPC 405 with an Allow header", async () => {
  const app = await startApp();
  try {
    const response = await fetch(app.url, { headers: { authorization: `Bearer ${SINGLE_TOKEN}` } });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "POST");
    assert.equal((await response.json()).jsonrpc, "2.0");
  } finally {
    await app.stop();
  }
});

test("without MCP_ALLOWED_HOSTS the Host header is checked exactly as before", async () => {
  const app = await startApp();
  try {
    assert.equal(await withHost(app, "127.0.0.1:1234"), 200);
    assert.equal(await withHost(app, "localhost"), 200);
    assert.equal(await withHost(app, "evil.example"), 403);
  } finally {
    await app.stop();
  }
});

test("MCP_ALLOWED_HOSTS restricts the Host header to the listed host[:port] values", async () => {
  const app = await startApp({ config: { allowedHosts: ["coord.example.com", "internal.example:8443", "127.0.0.1"] } });
  try {
    assert.equal(await withHost(app, "coord.example.com"), 200);
    assert.equal(await withHost(app, "coord.example.com:9999"), 200, "an entry without a port allows any port");
    assert.equal(await withHost(app, "internal.example:8443"), 200);
    assert.equal(await withHost(app, "internal.example:9000"), 403, "an entry with a port needs that port");
    assert.equal(await withHost(app, "internal.example"), 403);
    assert.equal(await withHost(app, "other.example"), 403);
    const health = await fetch(new URL("/healthz", app.url));
    assert.equal(health.status, 200);
  } finally {
    await app.stop();
  }
});

test("a bracketed IPv6 Host value without its closing bracket is refused, even when an entry would match the empty name", async () => {
  const app = await startApp({ config: { allowedHosts: ["[::1]", "127.0.0.1"] } });
  try {
    assert.equal(await withHost(app, "[::1]:8787"), 200);
    assert.equal(await withHost(app, "[::1"), 403);
    assert.equal(await withHost(app, "[::1:8787"), 403);
  } finally {
    await app.stop();
  }
});

test("hostnameOf strips the port and keeps IPv6 brackets", () => {
  assert.equal(hostnameOf("Example.COM:80"), "example.com");
  assert.equal(hostnameOf("[::1]:8787"), "[::1]");
  assert.equal(hostnameOf("[::1]"), "[::1]");
  assert.equal(hostnameOf("host"), "host");
});

test("MCP_ALLOWED_HOSTS, the rate limit and the wait cap are validated strictly", () => {
  const problem = (env) => {
    try {
      loadConfig(env);
      return undefined;
    } catch (error) {
      return error.problems;
    }
  };
  const config = loadConfig({});
  assert.equal(config.allowedHosts, null);
  assert.equal(config.rateLimitPerMinute, 600);
  assert.equal(config.maxConcurrentWaits, 16);
  const set = loadConfig({ MCP_ALLOWED_HOSTS: " A.example , [::1]:8787,b.example:80 ", MCP_RATE_LIMIT_PER_MINUTE: "0", MCP_MAX_CONCURRENT_WAITS: "3" });
  assert.deepEqual([...set.allowedHosts], ["a.example", "[::1]:8787", "b.example:80"]);
  assert.deepEqual([set.rateLimitPerMinute, set.maxConcurrentWaits], [0, 3]);
  for (const bad of ["a.example,", "a b", "a.example:99999", "http://a.example", "::1"]) {
    assert.deepEqual(problem({ MCP_ALLOWED_HOSTS: bad }), ["MCP_ALLOWED_HOSTS must be a comma-separated list of host or host:port values"], bad);
  }
  for (const bad of ["-1", "1.5", "abc", "1e3", "10000000"]) {
    assert.equal(problem({ MCP_RATE_LIMIT_PER_MINUTE: bad })?.length, 1, bad);
    assert.equal(problem({ MCP_MAX_CONCURRENT_WAITS: bad })?.length, 1, bad);
  }
});

test("a shorter shared token still works and the start-up logs a warning without the token", async () => {
  const entries = [];
  const app = await startApp({ config: { token: "tiny-tok", log: (entry) => entries.push(entry) } });
  try {
    const warnings = entries.filter((entry) => entry.event === SHORT_TOKEN_EVENT);
    assert.equal(warnings.length, 1);
    assert.ok(!JSON.stringify(warnings).includes("tiny-tok"));
    assert.equal((await app.call("tiny-tok", "state_get", { workspace: "w" })).isError, false);
  } finally {
    await app.stop();
  }
});

test("a shared token of the fleet minimum length logs no warning", async () => {
  const entries = [];
  const app = await startApp({ config: { log: (entry) => entries.push(entry) } });
  try {
    assert.equal(entries.filter((entry) => entry.event === SHORT_TOKEN_EVENT).length, 0);
  } finally {
    await app.stop();
  }
});

test("every token of a role's list authenticates as the same principal", async () => {
  const second = "lead-token-rotated-0123456789";
  const credentials = [
    { id: "lead", role: "lead", token: FLEET_TOKENS.lead, tokens: [FLEET_TOKENS.lead, second] },
    { id: "reviewer", role: "reviewer", token: FLEET_TOKENS.reviewer },
    { id: "w1", role: "worker", token: FLEET_TOKENS.w1 },
  ];
  const entries = [];
  const app = await startApp({ fleetMode: true, config: { fleetCredentials: credentials, log: (entry) => entries.push(entry) } });
  try {
    for (const token of [FLEET_TOKENS.lead, second]) assert.equal((await app.call(token, "fleet_get", { workspace: "w" })).isError, false);
    assert.equal((await app.rpc("lead-token-rotated-0123457", "tools/list", {})).httpStatus, 401);
    await app.call(second, "fleet_get", { workspace: "w" }, { "x-request-id": "rot-1" });
    const access = entries.filter((entry) => entry.event === "http_request" && entry.requestId === "rot-1");
    assert.equal(access[0].principal, "lead");
    assert.ok(!JSON.stringify(entries).includes(second));
  } finally {
    await app.stop();
  }
  assert.equal(HOST, "127.0.0.1");
});
