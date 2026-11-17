import assert from "node:assert/strict";
import test from "node:test";
import { buildServer, createApp } from "../src/server.mjs";
import { createChangeNotifier } from "../src/change-notifier.mjs";
import { SqliteStateRepository } from "../src/repository.mjs";
import { SqliteCoordinationRepository } from "../src/coordination.mjs";
import { SqliteFleetRepository } from "../src/fleet.mjs";
import { closeListener, createShutdownHandler } from "../src/shutdown.mjs";
import { callTool } from "../src/mcp-client.mjs";
import { migrated } from "./migrated.mjs";

const WORKSPACE = "w";
const LONG_WAIT_MS = 10000;
const SHORT_WAIT_MS = 60;
const FAST_RECHECK_MS = 30;
/** A wake that took this long was not prompt (the long wait is 10 s). */
const PROMPT_MS = 2000;
const TOKEN = { lead: "lead-token-0123456789abcdef", worker: "worker-token-0123456789abcd", reviewer: "reviewer-token-0123456789ab" };

const task = {
  id: "T1",
  title: "First",
  type: "infra",
  phase: "clarify",
  gate: "G0_confirm",
  status: "active",
  language: "en",
  risk: "normal",
  areas: ["root"],
  branch: "—",
  artifacts: { intent: ".agents/data/tasks/T1/intent.md", design: ".agents/data/tasks/T1/design.md", workplan: ".agents/data/tasks/T1/workplan.md" },
  decisions: [],
  tasks: [],
  evidence: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const upsert = (title) => ({ type: "upsertTask", taskId: "T1", task: { ...task, title } });
const parsePayload = (response) => JSON.parse(response.content[0].text);
const call = (server, args) => server._registeredTools.workspace_wait.handler(args);
const waitArgs = (scope, sinceRevision, waitMs = LONG_WAIT_MS) => ({ workspace: WORKSPACE, scope, sinceRevision, waitMs });
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** SQLite repositories wired through createApp to one notifier, as main.mjs does. */
const harness = async ({ recheckMs, withFleet = false } = {}) => {
  const repository = await migrated(new SqliteStateRepository(":memory:"));
  const coordination = await migrated(new SqliteCoordinationRepository(":memory:"));
  const fleet = withFleet ? await migrated(new SqliteFleetRepository(":memory:")) : null;
  const notifier = createChangeNotifier(recheckMs ? { recheckMs } : {});
  const config = { host: "127.0.0.1", fleetEnabled: withFleet, fleetCredentials: Object.entries(TOKEN).map(([role, token]) => ({ id: role, role, token })) };
  const app = createApp(config, { repository, coordination, fleet, notifier });
  const server = (identity = withFleet ? { id: "lead", role: "lead" } : null) => buildServer(repository, coordination, fleet, identity, { notifier });
  const close = async () => {
    notifier.close();
    for (const repo of [repository, coordination, fleet]) await repo?.close();
  };
  return { repository, fleet, notifier, app, server, close };
};

test("workspace_wait returns at once when the revision is already past sinceRevision", async () => {
  const h = await harness();
  try {
    await h.repository.apply(WORKSPACE, 0, "k1", upsert("a"), "/p");
    const started = Date.now();
    assert.deepEqual(parsePayload(await call(h.server(), waitArgs("state", 0))), { revision: 1, changed: true });
    assert.ok(Date.now() - started < PROMPT_MS);
  } finally {
    await h.close();
  }
});

test("workspace_wait wakes on a committed state write in the same process", async () => {
  const h = await harness();
  try {
    const started = Date.now();
    const pending = call(h.server(), waitArgs("state", 0));
    await delay(SHORT_WAIT_MS);
    await h.repository.apply(WORKSPACE, 0, "k1", upsert("a"), "/p");
    assert.deepEqual(parsePayload(await pending), { revision: 1, changed: true });
    assert.ok(Date.now() - started < PROMPT_MS, "woken by the notifier, not by the deadline");
  } finally {
    await h.close();
  }
});

test("workspace_wait ignores writes to another workspace and failed transactions, then times out unchanged", async () => {
  const h = await harness();
  try {
    const pending = call(h.server(), waitArgs("state", 0, SHORT_WAIT_MS * 3));
    await h.repository.apply("other", 0, "k1", upsert("a"), "/p");
    await assert.rejects(() => h.repository.apply(WORKSPACE, 5, "k2", upsert("b"), "/p"));
    assert.deepEqual(parsePayload(await pending), { revision: 0, changed: false });
  } finally {
    await h.close();
  }
});

test("a rolled-back write does not signal the notifier", async () => {
  const h = await harness();
  const signalled = [];
  h.repository.onCommit = (id) => signalled.push(id);
  try {
    await assert.rejects(() => h.repository.apply(WORKSPACE, 3, "k1", upsert("a"), "/p"));
    assert.deepEqual(signalled, []);
    await h.repository.apply(WORKSPACE, 0, "k2", upsert("a"), "/p");
    assert.deepEqual(signalled, [WORKSPACE]);
  } finally {
    await h.close();
  }
});

test("the periodic re-check catches a write that bypassed the notifier (another service instance)", async () => {
  const h = await harness({ recheckMs: FAST_RECHECK_MS });
  try {
    h.repository.onCommit = null;
    const started = Date.now();
    const pending = call(h.server(), waitArgs("state", 0));
    await delay(SHORT_WAIT_MS);
    await h.repository.apply(WORKSPACE, 0, "k1", upsert("a"), "/p");
    assert.deepEqual(parsePayload(await pending), { revision: 1, changed: true });
    assert.ok(Date.now() - started < PROMPT_MS);
  } finally {
    await h.close();
  }
});

test("workspace_wait on the fleet scope wakes on a committed fleet write", async () => {
  const h = await harness({ withFleet: true });
  try {
    const pending = call(h.server({ id: "worker", role: "worker" }), waitArgs("fleet", 0));
    await delay(SHORT_WAIT_MS);
    await h.fleet.apply(WORKSPACE, 0, "k1", "lead", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 });
    assert.deepEqual(parsePayload(await pending), { revision: 1, changed: true });
  } finally {
    await h.close();
  }
});

test("every fleet role may wait on both scopes; the fleet scope needs the fleet mode", async () => {
  const fleetMode = await harness({ withFleet: true });
  const plain = await harness();
  try {
    for (const role of ["lead", "worker", "reviewer"]) {
      for (const scope of ["state", "fleet"]) {
        const response = await call(fleetMode.server({ id: role, role }), waitArgs(scope, 0, 1));
        assert.equal(response.isError, undefined, `${role} on ${scope}`);
        assert.deepEqual(parsePayload(response), { revision: 0, changed: false });
      }
    }
    const denied = await call(plain.server(), waitArgs("fleet", 0, 1));
    assert.equal(denied.isError, true);
    assert.match(parsePayload(denied).message, /fleet mode/);
  } finally {
    await fleetMode.close();
    await plain.close();
  }
});

test("over HTTP: the wait bound is validated, and shutdown releases a pending wait before draining", async () => {
  const h = await harness({ withFleet: true });
  const listener = h.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => listener.once("listening", resolve));
  const url = `http://127.0.0.1:${listener.address().port}/mcp`;
  const wait = (args) => callTool({ url, token: TOKEN.worker, name: "workspace_wait", args });
  try {
    await assert.rejects(() => wait(waitArgs("state", 0, 15001)), "a wait above the 15 s bound is refused");
    const started = Date.now();
    const pending = wait(waitArgs("fleet", 0));
    await delay(SHORT_WAIT_MS * 2);
    const exits = [];
    const shutdown = createShutdownHandler({ listener, releasers: [h.notifier.close], closers: [], exit: (code) => exits.push(code), log: () => {} });
    const [value] = await Promise.all([pending, shutdown("SIGTERM")]);
    assert.deepEqual(value, { revision: 0, changed: false });
    assert.deepEqual(exits, [0]);
    assert.ok(Date.now() - started < PROMPT_MS, "the wait did not hold up draining");
    assert.deepEqual(await call(h.server(), waitArgs("state", 0)), { content: [{ type: "text", text: JSON.stringify({ revision: 0, changed: false }, null, 2) }] }, "a wait after close returns at once");
  } finally {
    if (listener.listening) await closeListener(listener);
    await h.close();
  }
});
