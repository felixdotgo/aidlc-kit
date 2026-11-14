import assert from "node:assert/strict";
import { request, type IncomingMessage, type Server } from "node:http";
import test from "node:test";
import { ENV } from "../../src/model.js";
import { closeUiServer, createUiHandler, SHUTDOWN_FORCE_MS } from "../../src/ui/server.js";
import { LOG_RATE_LIMIT_MS, logEventLimited, logIgnored, LOG_LEVEL, setLogSink } from "../../src/ui/log.js";
import { parseAllowedOrigins, resolveUiSettings, type UiOptions } from "../../src/ui/options.js";
import { requestAllowed } from "../../src/ui/security.js";
import { startUiServer } from "../../src/task-ui.js";

const SECRET = "reviewer-token-0123456789abcdef";

const captureLog = (): { lines: string[]; restore: () => void } => {
  const lines: string[] = [];
  setLogSink((line) => lines.push(line));
  return { lines, restore: () => setLogSink() };
};

const listen = (options: UiOptions): Promise<{ server: Server; port: number }> => startUiServer(options);

const failingAuthority = {
  mode: "local", remote: false, liveMaxAgeMs: 0, canApprove: false,
  readState: () => Promise.reject(new Error("boom: state unreadable")),
} as unknown as NonNullable<UiOptions["authority"]>;

const fetchOnce = (port: number, path: string, headers: Record<string, string>): Promise<number> =>
  new Promise((resolveStatus, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers }, (res: IncomingMessage) => {
      res.resume();
      res.on("end", () => resolveStatus(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });

test("a 5xx is logged as one JSON line without query string, headers or the reviewer token", async () => {
  const log = captureLog();
  const handler = createUiHandler({ root: ".", host: "127.0.0.1", port: 0, authority: failingAuthority, reviewerToken: SECRET });
  const { createServer } = await import("node:http");
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const port = (server.address() as { port: number }).port;
    const status = await fetchOnce(port, `/api/tasks?token=${SECRET}`, { host: `127.0.0.1:${port}`, authorization: `Bearer ${SECRET}`, "x-token": SECRET });
    assert.equal(status, 500);
    await new Promise((done) => setImmediate(done));
    assert.equal(log.lines.length, 1);
    const entry = JSON.parse(log.lines[0] ?? "{}") as Record<string, unknown>;
    assert.equal(entry["event"], "ui.response.5xx");
    assert.equal(entry["level"], LOG_LEVEL.ERROR);
    assert.equal(entry["method"], "GET");
    assert.equal(entry["path"], "/api/tasks");
    assert.equal(entry["status"], 500);
    assert.equal(entry["errorName"], "Error");
    assert.equal(entry["errorMessage"], "boom: state unreadable");
    assert.equal(typeof entry["time"], "string");
    assert.ok(!log.lines.join("\n").includes(SECRET), "the token never reaches the log");
  } finally {
    log.restore();
    server.closeAllConnections();
    server.close();
  }
});

test("normal 2xx, 4xx traffic writes no log line", async () => {
  const log = captureLog();
  const { server, port } = await listen({ root: ".", host: "127.0.0.1", port: 0 });
  try {
    assert.equal(await fetchOnce(port, "/api/instance", { host: `127.0.0.1:${port}` }), 200);
    assert.equal(await fetchOnce(port, "/nope", { host: `127.0.0.1:${port}` }), 404);
    assert.equal(await fetchOnce(port, "/api/instance", { host: "evil.example" }), 403);
    assert.deepEqual(log.lines, []);
  } finally {
    log.restore();
    await closeUiServer(server);
  }
});

test("an ignored error is logged once per minute per event key; absent files are not logged", () => {
  const log = captureLog();
  try {
    logEventLimited(LOG_LEVEL.WARN, "x.event", {}, 1000);
    logEventLimited(LOG_LEVEL.WARN, "x.event", {}, 1000 + LOG_RATE_LIMIT_MS - 1);
    logEventLimited(LOG_LEVEL.WARN, "other.event", {}, 1001);
    logEventLimited(LOG_LEVEL.WARN, "x.event", {}, 1000 + LOG_RATE_LIMIT_MS);
    assert.equal(log.lines.length, 3);
    log.lines.length = 0;
    logIgnored("y.event", Object.assign(new Error("gone"), { code: "ENOENT" }));
    assert.deepEqual(log.lines, []);
    logIgnored("y.event", new Error("bad json"));
    logIgnored("y.event", new Error("bad json again"));
    assert.equal(log.lines.length, 1);
    assert.equal((JSON.parse(log.lines[0] ?? "{}") as { errorMessage: string }).errorMessage, "bad json");
  } finally {
    log.restore();
  }
});

test("AIDLC_UI_PORT and AIDLC_UI_HOST: flag > environment > default, same validation", () => {
  assert.deepEqual(resolveUiSettings({}, {}), { host: "127.0.0.1", port: 4173, allowedOrigins: [] });
  const env = { [ENV.AIDLC_UI_PORT]: "5000", [ENV.AIDLC_UI_HOST]: "0.0.0.0" };
  assert.deepEqual(resolveUiSettings({}, env), { host: "0.0.0.0", port: 5000, allowedOrigins: [] });
  assert.deepEqual(resolveUiSettings({ port: "6000", host: "127.0.0.1" }, env), { host: "127.0.0.1", port: 6000, allowedOrigins: [] });
  assert.equal(resolveUiSettings({}, { [ENV.AIDLC_UI_PORT]: "", [ENV.AIDLC_UI_HOST]: "" }).port, 4173);
  assert.throws(() => resolveUiSettings({ port: "0" }, env), /^Error: --port must be an integer between 1 and 65535$/);
  assert.throws(() => resolveUiSettings({ port: "abc" }, {}), /--port must be an integer between 1 and 65535/);
  assert.throws(() => resolveUiSettings({}, { [ENV.AIDLC_UI_PORT]: "70000" }), /AIDLC_UI_PORT must be an integer between 1 and 65535/);
  assert.throws(() => resolveUiSettings({}, { [ENV.AIDLC_UI_PORT]: "12x" }), /AIDLC_UI_PORT must be an integer/);
  // A bad env port is ignored when the flag wins.
  assert.equal(resolveUiSettings({ port: "7000" }, { [ENV.AIDLC_UI_PORT]: "bad" }).port, 7000);
});

const fake = (host: string, headers: Record<string, string>): IncomingMessage =>
  ({ method: "POST", headers: { host, "x-aidlc-request": "1", ...headers }, socket: { localPort: 4173 } } as unknown as IncomingMessage);

test("AIDLC_UI_ALLOWED_ORIGINS adds exact origins to the Origin check only", () => {
  const plain = { host: "127.0.0.1" };
  const host = "127.0.0.1:4173";
  assert.equal(requestAllowed(plain, fake(host, { origin: "https://dash.example.com" })).ok, false, "default rejects https origin");
  assert.equal(requestAllowed(plain, fake(host, { origin: `http://${host}` })).ok, true, "default same-origin still accepted");
  const configured = { host: "127.0.0.1", allowedOrigins: parseAllowedOrigins("https://dash.example.com, https://other.example.com:8443") };
  assert.equal(requestAllowed(configured, fake(host, { origin: "https://dash.example.com" })).ok, true);
  assert.equal(requestAllowed(configured, fake(host, { origin: "HTTPS://Dash.Example.com" })).ok, true, "scheme and host are case-insensitive");
  assert.equal(requestAllowed(configured, fake(host, { origin: "https://other.example.com:8443" })).ok, true);
  for (const near of ["https://dash.example.com:8443", "https://dash.example.com/", "https://sub.dash.example.com", "http://dash.example.com", "https://evil.example"]) {
    assert.equal(requestAllowed(configured, fake(host, { origin: near })).ok, false, `near miss ${near}`);
  }
  // Every other guard still applies to a configured origin.
  assert.equal(requestAllowed(configured, fake(host, { origin: "https://dash.example.com", "sec-fetch-site": "cross-site" })).ok, false);
  const noHeader = fake(host, { origin: "https://dash.example.com" });
  delete (noHeader.headers as Record<string, unknown>)["x-aidlc-request"];
  assert.equal(requestAllowed(configured, noHeader).ok, false);
  assert.equal(requestAllowed(configured, fake("evil.example:4173", { origin: "https://dash.example.com" })).ok, false, "Host check unchanged");
  assert.equal(requestAllowed(configured, fake(host, {})).ok, false, "missing Origin");
});

test("malformed AIDLC_UI_ALLOWED_ORIGINS fails at start-up resolution", () => {
  assert.deepEqual(parseAllowedOrigins(undefined), []);
  assert.deepEqual(parseAllowedOrigins(""), []);
  for (const bad of ["dash.example.com", "https://dash.example.com/", "https://dash.example.com/path", "https://*.example.com", "https://user:pw@dash.example.com", "ftp://dash.example.com", "https://dash.example.com?x=1", "https://dash.example.com:99999", "https://ok.example.com,bad"]) {
    assert.throws(() => resolveUiSettings({}, { [ENV.AIDLC_UI_ALLOWED_ORIGINS]: bad }), /AIDLC_UI_ALLOWED_ORIGINS entry/, bad);
  }
});

test("closeUiServer ends open SSE streams and resolves; a stuck close triggers the forced exit", async () => {
  const log = captureLog();
  const { server, port } = await listen({ root: ".", host: "127.0.0.1", port: 0 });
  let ended = false;
  const open = request({ host: "127.0.0.1", port, path: "/api/events", headers: { host: `127.0.0.1:${port}` } }, (res) => {
    res.on("data", () => undefined);
    res.on("close", () => { ended = true; });
    res.on("error", () => { ended = true; });
  });
  open.on("error", () => { ended = true; });
  open.end();
  await new Promise((done) => setTimeout(done, 150));
  let forced = false;
  await closeUiServer(server, { onForce: () => { forced = true; } });
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(ended, true, "SSE stream closed");
  assert.equal(forced, false);
  assert.equal(server.listening, false);
  assert.ok(SHUTDOWN_FORCE_MS > 0);

  const stuck = { close: () => undefined, closeAllConnections: () => undefined } as unknown as Server;
  let forcedStuck = false;
  void closeUiServer(stuck, { forceMs: 20, onForce: () => { forcedStuck = true; } });
  await new Promise((done) => setTimeout(done, 80));
  assert.equal(forcedStuck, true);
  assert.ok(log.lines.some((line) => line.includes("ui.shutdown.forced")));
  log.restore();
});

test("runUi fails on a bad AIDLC_UI_PORT or AIDLC_UI_ALLOWED_ORIGINS before binding anything", async () => {
  const { runUi } = await import("../../src/cli/commands.js");
  const saved = { port: process.env[ENV.AIDLC_UI_PORT], origins: process.env[ENV.AIDLC_UI_ALLOWED_ORIGINS] };
  try {
    process.env[ENV.AIDLC_UI_PORT] = "nope";
    await assert.rejects(runUi([]), /AIDLC_UI_PORT must be an integer between 1 and 65535/);
    delete process.env[ENV.AIDLC_UI_PORT];
    process.env[ENV.AIDLC_UI_ALLOWED_ORIGINS] = "https://dash.example.com/x";
    await assert.rejects(runUi([]), /AIDLC_UI_ALLOWED_ORIGINS entry/);
  } finally {
    if (saved.port === undefined) delete process.env[ENV.AIDLC_UI_PORT]; else process.env[ENV.AIDLC_UI_PORT] = saved.port;
    if (saved.origins === undefined) delete process.env[ENV.AIDLC_UI_ALLOWED_ORIGINS]; else process.env[ENV.AIDLC_UI_ALLOWED_ORIGINS] = saved.origins;
  }
});
