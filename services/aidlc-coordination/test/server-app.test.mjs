import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildServer, createApp } from "../src/server.mjs";
import { RevisionConflict } from "../src/repository.mjs";
import { CoordinationConflict } from "../src/coordination.mjs";
import { FleetConflict } from "../src/fleet.mjs";

const serviceRoot = fileURLToPath(new URL("..", import.meta.url));

const fakeRepository = {
  get: async (workspace) => ({ workspace, revision: 0, state: { tasks: {} } }),
  apply: async () => {
    throw new RevisionConflict({ revision: 4 });
  },
};
const fakeCoordination = {
  apply: async () => {
    throw new CoordinationConflict({ revision: 2 });
  },
};
const fakeFleet = {
  get: async (workspace) => ({ workspace, revision: 1, fleet: { features: {}, jobs: { a: { workerId: "w1" }, b: { workerId: "w2" } } } }),
  apply: async () => {
    throw new FleetConflict("fleet revision conflict", { revision: 9 });
  },
};
const parsePayload = (response) => JSON.parse(response.content[0].text);
const call = (server, name, args) => server._registeredTools[name].handler(args);

test("importing server.mjs and creating an app opens no port and no database", () => {
  const app = createApp(
    { host: "127.0.0.1", fleetEnabled: false, token: undefined },
    { repository: fakeRepository, coordination: fakeCoordination, fleet: null },
  );
  assert.equal(typeof app.listen, "function");
  assert.equal(typeof app.handle, "function");
});

test("buildServer registers the anonymous tool set and adds fleet tools only for an identity", () => {
  const anonymous = Object.keys(buildServer(fakeRepository, fakeCoordination, null, null)._registeredTools);
  const lead = Object.keys(buildServer(fakeRepository, fakeCoordination, fakeFleet, { id: "lead", role: "lead" })._registeredTools);
  assert.equal(anonymous.length, 12);
  assert.deepEqual(lead.slice(0, anonymous.length), anonymous);
  assert.equal(lead.length, 35);
  assert.ok(lead.includes("gate_approve"));
  assert.ok(!anonymous.includes("fleet_get"));
});

test("the tool wrapper returns results, maps conflicts to coded failures and enforces roles", async () => {
  const anonymous = buildServer(fakeRepository, fakeCoordination, null, null);
  assert.deepEqual(parsePayload(await call(anonymous, "state_get", { workspace: "w" })), { workspace: "w", revision: 0, state: { tasks: {} } });
  const conflict = await call(anonymous, "state_apply", {
    workspace: "w",
    expectedRevision: 0,
    idempotencyKey: "k",
    clientProjectRoot: "/p",
    command: { type: "removeTask" },
  });
  assert.equal(conflict.isError, true);
  assert.deepEqual(parsePayload(conflict), { code: "REVISION_CONFLICT", current: { revision: 4 } });
  const board = await call(anonymous, "task_claim", {
    workspace: "w",
    expectedRevision: 0,
    idempotencyKey: "k",
    actor: { id: "a", role: "writer" },
    command: { type: "claim" },
  });
  assert.equal(parsePayload(board).code, "COORDINATION_CONFLICT");

  const worker = buildServer(fakeRepository, fakeCoordination, fakeFleet, { id: "w1", role: "worker" });
  const denied = await call(worker, "gate_approve", { workspace: "w" });
  assert.equal(denied.isError, true);
  assert.match(parsePayload(denied).message, /credential role is not authorized/);
  const visible = parsePayload(await call(worker, "fleet_get", { workspace: "w" }));
  assert.deepEqual(Object.keys(visible.fleet.jobs), ["a"]);
  const fenced = await call(worker, "job_claim", { workspace: "w", expectedRevision: 1, idempotencyKey: "k", jobId: "a", leaseMs: 1000 });
  assert.equal(parsePayload(fenced).code, "FLEET_CONFLICT");
});

test("main.mjs starts the service on the configured address", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-main-"));
  const child = spawn(process.execPath, [join(serviceRoot, "src", "main.mjs")], {
    env: { ...process.env, MCP_STATE_DATABASE: "sqlite", MCP_STATE_SQLITE_PATH: join(dir, "state.db"), MCP_STATE_HOST: "127.0.0.1", MCP_STATE_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    let stderr = "";
    const port = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`timeout waiting for listening: ${stderr}`)), 10000);
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
        const match = stderr.match(/listening at http:\/\/[^:]+:(\d+)\/mcp/);
        if (match) {
          clearTimeout(timeout);
          resolve(Number(match[1]));
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`service exited ${code}: ${stderr}`));
      });
    });
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
