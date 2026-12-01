import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const repositoryModule = await import(pathToFileURL(join(scripts, "lib/loop-task-repository.mjs")).href);
const { readCanonicalSnapshot, createLocalTaskRepository, createRemoteTaskRepository, listCanonicalTasks, listTakenTaskIds } = repositoryModule;

const AT = "2026-01-01T00:00:00.000Z";
const PHASE_GATE: Record<string, string> = { clarify: "G0_confirm", plan: "G1_review", build: "G2_codereview", wrap: "none", done: "none" };

const taskOf = (id: string, phase: string, status: string, extra: Record<string, unknown> = {}) => ({
  id, title: `Task ${id}`, type: "feature", phase, gate: PHASE_GATE[phase], status, language: "en", risk: "normal", areas: ["root"], branch: "—",
  artifacts: { intent: `.agents/data/tasks/${id}/intent.md`, design: `.agents/data/tasks/${id}/design.md`, workplan: `.agents/data/tasks/${id}/workplan.md` },
  decisions: [], tasks: [], evidence: [], createdAt: AT, updatedAt: AT, ...extra,
});

const items = [
  { id: "T1", label: "first", status: "done", ownedPaths: ["src/a.ts"] },
  { id: "T2", label: "second", status: "todo", dependsOn: ["T1"], ownedPaths: ["src/b.ts"] },
];

const FIXTURES = [
  taskOf("clarify-active", "clarify", "active"),
  taskOf("clarify-gate", "clarify", "blocked_on_user"),
  taskOf("plan-active", "plan", "active"),
  taskOf("plan-paused", "plan", "paused"),
  taskOf("build-active", "build", "active", { tasks: items }),
  taskOf("build-gate", "build", "blocked_on_user", { tasks: items }),
  taskOf("wrap-active", "wrap", "active", { tasks: items }),
];

function project() {
  const root = mkdtempSync(join(tmpdir(), "aidlc-task-repository-"));
  cpSync(resolve("dist/assets/.agents/aidlc"), join(root, ".agents/aidlc"), { recursive: true });
  mkdirSync(join(root, ".agents/data/state"), { recursive: true });
  const tasks = Object.fromEntries(FIXTURES.map((task) => [task.id, task]));
  writeFileSync(join(root, ".agents/data/state/aidlc-state.json"), JSON.stringify({ schemaVersion: 4, tasks, archive: {} }));
  for (const task of FIXTURES) {
    mkdirSync(join(root, ".agents/data/tasks", task.id), { recursive: true });
    writeFileSync(join(root, task.artifacts.intent), "## 📋 Problem\nA\n## 🗺️ Affected areas\nroot\n## 💭 Assumptions\nA\n## ❓ Open questions\nNone\n## 🎯 Scope\nA\n");
  }
  return root;
}

/** The previous implementation of the loop runtime's canonical read: two `state.mjs` child processes. */
function readCanonicalByChildProcesses(root: string, taskId: string) {
  const run = (args: string[]) => JSON.parse(execFileSync(process.execPath, [join(root, ".agents/aidlc/scripts/state.mjs"), ...args, "--root", root], { cwd: root, encoding: "utf8" }));
  const next = run(["task", "next", taskId]);
  const shown = run(["task", "show", taskId]);
  return { task: shown.result, action: next.nextAction };
}

test("the in-process canonical read equals the two-child-process read on tasks in every phase", () => {
  const root = project();
  try {
    for (const { id } of FIXTURES) {
      assert.deepEqual(readCanonicalSnapshot(root, id), readCanonicalByChildProcesses(root, id), id);
    }
    const classifications = new Set(FIXTURES.map(({ id }) => readCanonicalSnapshot(root, id).action.classification));
    assert.ok(classifications.size >= 3, `fixtures cover several next actions: ${[...classifications].join(", ")}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an unknown task fails with the lifecycle message", () => {
  const root = project();
  try {
    assert.throws(() => readCanonicalSnapshot(root, "missing"), /Unknown task: missing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the local repository lists, reads and sets status through one data layer", async () => {
  const root = project();
  try {
    const repository = createLocalTaskRepository({ root });
    assert.equal((await repository.listTasks()).length, FIXTURES.length);
    assert.equal(await repository.readTask({ taskId: "missing" }), null);
    const snapshot = await repository.readTask({ taskId: "build-active" });
    assert.equal(snapshot.task.id, "build-active");
    assert.equal(snapshot.nextAction.classification, readCanonicalSnapshot(root, "build-active").action.classification);
    const done = await repository.completeItem({ taskId: "build-active", itemId: "T2" });
    assert.equal(done.ok, true);
    assert.equal((await repository.readTask({ taskId: "build-active" })).task.tasks.find((item: any) => item.id === "T2").status, "done");
    // The lifecycle rule surfaces unchanged: a plain status change cannot pause an active task.
    await assert.rejects(() => repository.setStatus({ taskId: "clarify-active", status: "paused" }), /Pausing an active task requires --mode audited/);
    assert.equal((await repository.readTask({ taskId: "clarify-active" })).task.status, "active");
    assert.deepEqual(listTakenTaskIds(root).sort(), FIXTURES.map((task) => task.id).sort());
    assert.equal(listCanonicalTasks(root).length, FIXTURES.length);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the remote repository delegates to the fleet repository", async () => {
  const calls: string[] = [];
  const fleet = {
    readTask: async (input: any) => { calls.push(`read:${input.taskId}`); return { task: { id: input.taskId }, nextAction: {}, revision: 3 }; },
    listTasks: async () => { calls.push("list"); return []; },
    completeItem: async (input: any) => { calls.push(`complete:${input.itemId}`); return { alreadyDone: true }; },
  };
  const remote = createRemoteTaskRepository(fleet);
  assert.equal((await remote.readTask({ taskId: "a" })).revision, 3);
  await remote.listTasks();
  await remote.completeItem({ taskId: "a", itemId: "T1" });
  assert.deepEqual(calls, ["read:a", "list", "complete:T1"]);
  await assert.rejects(remote.setStatus({ taskId: "a", status: "active" }), /no status setter/);
  const withSetter = createRemoteTaskRepository(fleet, { setStatus: async ({ status }: any) => ({ status }) });
  assert.deepEqual(await withSetter.setStatus({ taskId: "a", status: "active" }), { status: "active" });
});
