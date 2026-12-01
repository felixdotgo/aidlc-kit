import assert from "node:assert/strict";
import test from "node:test";
import { buildServer, createApp } from "../src/server.mjs";
import { providerPreflight } from "../src/providers.mjs";
import { RevisionConflict } from "../src/repository.mjs";
import { NotFoundError } from "../src/errors.mjs";
import { SERVICE_ERROR_CODE, WORK_ITEM_PROVIDER } from "../src/constants/index.mjs";
import { startService } from "./service-process.mjs";
import { readFileSync } from "node:fs";

const failingRepository = {
  get: async () => {
    throw new NotFoundError("task not found: secret-payload-should-not-be-in-args-log");
  },
  apply: async () => {
    throw new RevisionConflict({ revision: 4 });
  },
};
const call = (server, name, args) => server._registeredTools[name].handler(args);

test("a failed tool call is logged as one JSON entry without arguments", async () => {
  const lines = [];
  const server = buildServer(failingRepository, {}, null, null, { log: (entry) => lines.push(entry), requestId: "req-1" });
  const response = await call(server, "state_get", { workspace: "private-workspace-name" });
  assert.equal(response.isError, true);
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), ["code", "event", "level", "message", "requestId", "tool", "ts"]);
  assert.equal(lines[0].level, "error");
  assert.equal(lines[0].event, "tool_failed");
  assert.equal(lines[0].tool, "state_get");
  assert.equal(lines[0].code, SERVICE_ERROR_CODE.STATE_ERROR);
  assert.equal(lines[0].requestId, "req-1");
  assert.ok(!JSON.stringify(lines[0]).includes("private-workspace-name"));
});

test("a revision conflict is logged with its error code and no state payload", async () => {
  const lines = [];
  const server = buildServer(failingRepository, {}, null, null, { log: (entry) => lines.push(entry) });
  const task = { id: "T1", title: "t", type: "feature", phase: "clarify", gate: "G0_confirm", status: "active" };
  await call(server, "state_apply", {
    workspace: "w", expectedRevision: 0, idempotencyKey: "k", clientProjectRoot: "/p", command: { type: "upsertTask", taskId: "T1", task },
  });
  assert.equal(lines[0].code, SERVICE_ERROR_CODE.REVISION_CONFLICT);
  assert.equal(lines[0].requestId, undefined);
  assert.ok(!JSON.stringify(lines[0]).includes("clientProjectRoot"));
});

test("a successful tool call logs nothing", async () => {
  const lines = [];
  const repository = { get: async (workspace) => ({ workspace, revision: 0, state: { tasks: {} } }) };
  const server = buildServer(repository, {}, null, null, { log: (entry) => lines.push(entry) });
  await call(server, "state_get", { workspace: "w" });
  assert.deepEqual(lines, []);
});

test("buildServer falls back to the package version when the configured version is null or absent", () => {
  const packageVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "0.0.0-dev";
  for (const options of [{ version: null, log: () => {} }, { log: () => {} }]) {
    const server = buildServer({}, {}, null, null, options);
    assert.equal(server.server._serverInfo.version, packageVersion);
  }
});

test("buildServer reports the injected version and passes provider credentials to preflights", async () => {
  const server = buildServer({}, {}, null, null, { version: "9.9.9", providers: { githubToken: "gh-secret" }, log: () => {} });
  assert.equal(server.server._serverInfo.version, "9.9.9");
  const response = await call(server, "work_item_request", { provider: WORK_ITEM_PROVIDER.GITHUB_ISSUES, reference: "o/r/1", operation: "get", payload: {} });
  assert.equal(response.isError, undefined);
  assert.ok(!response.content[0].text.includes("gh-secret"));
  assert.throws(() => providerPreflight(WORK_ITEM_PROVIDER.GITHUB_ISSUES, "o/r/1", "get"), /GITHUB_TOKEN is required/);
});

const listen = (app) => new Promise((resolve) => {
  const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
});

test("/readyz pings each repository, answers 503 without details when one fails, and is public", async () => {
  let failing = false;
  const ping = async () => {
    if (failing) throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2"), { code: "ECONNREFUSED" });
  };
  const pinged = [];
  const app = createApp(
    { host: "127.0.0.1", fleetEnabled: false, token: "x".repeat(24) },
    { repository: { ping: async () => { pinged.push("state"); await ping(); } }, coordination: { ping: async () => { pinged.push("board"); } }, fleet: null },
  );
  const listener = await listen(app);
  const base = `http://127.0.0.1:${listener.address().port}`;
  try {
    const ok = await fetch(`${base}/readyz`);
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ready: true });
    assert.deepEqual(pinged, ["state", "board"]);
    failing = true;
    const down = await fetch(`${base}/readyz`);
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { ready: false });
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  } finally {
    listener.close();
  }
});

test("a real service answers /healthz without a database and /readyz from the database, revealing no configuration", async () => {
  const service = await startService({ MCP_STATE_AUTH_TOKEN: "t".repeat(24) });
  try {
    const base = `http://127.0.0.1:${service.port}`;
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    const ready = await fetch(`${base}/readyz`);
    assert.equal(ready.status, 200);
    const text = await ready.text();
    assert.deepEqual(JSON.parse(text), { ready: true });
    assert.ok(!text.includes(service.dir));
  } finally {
    await service.stop();
  }
});
