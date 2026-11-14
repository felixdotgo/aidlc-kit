import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const lib = (name: string) => import(pathToFileURL(resolve(scripts, "lib", name)).href);
const { createLifecycleStore } = await lib("lifecycle-store.mjs");
const { createRemoteStateClient } = await lib("remote-state-client.mjs");
const { createTask, saveState, loadState } = await lib("runtime.mjs");

const TASK_ID = "2026-0001-contract";
const NOW = "2026-11-14T00:00:00.000Z";

type Harness = { name: string; authority: string; make: () => { store: any; reopen: () => any; applies: any[]; cleanup: () => void } };

const newTask = (state: any) => createTask(state, { id: TASK_ID, title: "Contract task", baseCommit: undefined }, NOW).task;

const localHarness: Harness = {
  name: "local",
  authority: "local",
  make: () => {
    const root = mkdtempSync(join(tmpdir(), "lifecycle-store-"));
    mkdirSync(join(root, ".agents"));
    const state = loadState(root);
    saveState(root, state);
    const reopen = () => createLifecycleStore({ env: {}, root });
    return { store: reopen(), reopen, applies: [], cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }
};

const remoteHarness: Harness = {
  name: "remote",
  authority: "fleet",
  make: () => {
    let revision = 0;
    const state: any = { schemaVersion: 4, tasks: {}, archive: {} };
    const applies: any[] = [];
    const client: any = {
      get: async () => ({ revision, state: structuredClone(state) }),
      apply: async (expected: number, id: string, task: any) => {
        applies.push({ expected, id });
        assert.equal(expected, revision);
        state.tasks[id] = structuredClone(task);
        revision += 1;
        return { revision, state: structuredClone(state), nextActions: { [id]: { classification: "run_phase" } } };
      }
    };
    const reopen = () => createLifecycleStore({ env: {}, root: "/tmp/project", authority: "fleet", client });
    return { store: reopen(), reopen, applies, cleanup: () => undefined };
  }
};

for (const harness of [localHarness, remoteHarness]) {
  test(`${harness.name} store: describe names its authority and policy carries the evidence source`, () => {
    const { store, cleanup } = harness.make();
    try {
      assert.equal(store.describe().authority, harness.authority);
      assert.equal(typeof store.policy.evidenceSource, "string");
    } finally {
      cleanup();
    }
  });

  test(`${harness.name} store: load returns the state and an unknown task is undefined`, async () => {
    const { store, cleanup } = harness.make();
    try {
      const { state } = await store.load();
      assert.deepEqual(state.tasks, {});
      assert.equal(await store.loadTask(TASK_ID), undefined);
    } finally {
      cleanup();
    }
  });

  test(`${harness.name} store: saveTasks round trip is visible to a fresh store`, async () => {
    const { store, reopen, applies, cleanup } = harness.make();
    try {
      const { state } = await store.load();
      const task = newTask(state);
      state.tasks[TASK_ID] = task;
      const saved = await store.saveTasks([task]);
      assert.equal(saved.task.id, TASK_ID);
      assert.equal(saved.output({ extra: 1 }).task.id, TASK_ID);
      assert.equal(typeof saved.output().result.task, "object");
      const second = reopen();
      await second.load();
      assert.equal((await second.loadTask(TASK_ID)).title, "Contract task");
      if (harness.authority === "fleet") assert.deepEqual(applies, [{ expected: 0, id: TASK_ID }]);
    } finally {
      cleanup();
    }
  });

  test(`${harness.name} store: beginUpdate hands out the task to mutate and persists it`, async () => {
    const { store, reopen, cleanup } = harness.make();
    try {
      const { state } = await store.load();
      const task = newTask(state);
      state.tasks[TASK_ID] = task;
      await store.saveTasks([task]);
      const updating = reopen();
      await updating.load();
      const working = await updating.beginUpdate(TASK_ID);
      working.task.areas = ["root"];
      working.task.updatedAt = NOW;
      await updating.saveTasks([working.task], { touch: true });
      const check = reopen();
      await check.load();
      assert.equal((await check.loadTask(TASK_ID)).title, "Contract task");
    } finally {
      cleanup();
    }
  });

  test(`${harness.name} store: nextAction returns a follow-up object for a task`, async () => {
    const { store, cleanup } = harness.make();
    try {
      const { state } = await store.load();
      const task = newTask(state);
      assert.equal(typeof store.nextAction(task), "object");
    } finally {
      cleanup();
    }
  });
}

test("remote store rejects an unknown task and a task frozen at a gate when it begins an update", async () => {
  const seeded = newTask({ schemaVersion: 4, tasks: {}, archive: {} });
  seeded.status = "blocked_on_user";
  const client: any = { get: async () => ({ revision: 2, state: { schemaVersion: 4, tasks: { [TASK_ID]: seeded }, archive: {} } }) };
  const store = createLifecycleStore({ env: {}, root: "/tmp/project", authority: "fleet", client });
  await store.load();
  assert.throws(() => store.beginUpdate("other-task"), /Unknown task: other-task/);
  assert.throws(() => store.beginUpdate(TASK_ID), /Task is frozen at a human gate/);
  assert.equal(store.beginUpdate(TASK_ID, { allowFrozen: true }).task.id, TASK_ID);
});

test("remote store refuses invalid canonical state", async () => {
  const client: any = { get: async () => ({ revision: "x", state: {} }) };
  const store = createLifecycleStore({ env: {}, root: "/tmp/project", authority: "fleet", client });
  await assert.rejects(() => store.load(), /invalid canonical state/);
});

test("remote store apply goes through the client with revisions and idempotency keys", async () => {
  const calls: any[] = [];
  const call = async (_config: any, name: string, args: any) => {
    calls.push({ name, args });
    return { revision: 1 };
  };
  const client = createRemoteStateClient({ workspace: "w", projectRoot: "/p", leadEpoch: 1 }, call);
  await client.apply(4, TASK_ID, { id: TASK_ID });
  await client.apply(5, TASK_ID, { id: TASK_ID });
  assert.deepEqual(calls.map((entry) => entry.args.expectedRevision), [4, 5]);
  assert.notEqual(calls[0].args.idempotencyKey, calls[1].args.idempotencyKey);
});

test("the factory chooses the backend once from the fleet environment", async () => {
  const fleet = createLifecycleStore({ env: { AIDLC_FLEET_URL: "http://localhost/mcp" }, root: "/tmp/project", client: {} });
  assert.equal(fleet.describe().authority, "fleet");
  const local = createLifecycleStore({ env: {}, root: "/tmp/project" });
  assert.equal(local.describe().authority, "local");
  const forced = createLifecycleStore({ env: {}, root: "/tmp/project", authority: "fleet", client: {} });
  assert.equal(forced.describe().authority, "fleet");
});
