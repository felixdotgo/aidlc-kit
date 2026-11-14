import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { applyPlan, planInit } from "../../src/installer.js";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const loadAuthority = async (): Promise<any> => import(`${scripts}/lib/loop-authority.mjs`);
const loadShared = async (): Promise<any> => import(`${scripts}/lib/loop-authority-shared.mjs`);
const FLEET_ENV = { AIDLC_FLEET_URL: "https://fleet.example/mcp", AIDLC_FLEET_WORKSPACE: "ws", AIDLC_FLEET_TOKEN: "lead", AIDLC_FLEET_INTEGRATION_BRANCH: "main" };
const MODES = ["local", "fleet"] as const;
const REQUIREMENT_ERROR = /Requirement must contain 1–8192 bytes/;

function project(loop?: object) {
  const root = mkdtempSync(join(tmpdir(), "aidlc-authority-contract-"));
  applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false, ...(loop ? { loop } : {}) } as any));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const gateCheckpoint = { snapshotId: "s1" };
/** A fleet service double: one active fleet-owned task and nothing else. */
const fleetService = (tasks: Record<string, any>) => async ({ name, args }: any) => {
  if (name === "state_get") return { revision: 1, state: { tasks } };
  if (name === "task_get") {
    if (!tasks[args.taskId]) throw new Error("task not found");
    return { task: tasks[args.taskId], nextAction: null, revision: 1 };
  }
  if (name === "gate_checkpoint_get") return gateCheckpoint;
  throw new Error(`unexpected ${name}`);
};
const aTask = (id: string, status: string) => ({
  id, title: id, type: "infra", phase: "clarify", gate: "G0_confirm", status, language: "en", risk: "normal", areas: ["root"],
  branch: "-", artifacts: {}, decisions: [], tasks: [], evidence: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
});

/** Build each authority over fakes; `cleanup` removes the temporary project. */
async function build(mode: (typeof MODES)[number]) {
  const { createLocalAuthority, createFleetAuthority } = await loadAuthority();
  const { root, cleanup } = project();
  const statusCalls: any[] = [];
  const supervisor = (options: any) => ({ status: async () => { statusCalls.push(options); return { taskId: options.taskId, loop: "idle" }; } });
  const authority = mode === "local"
    ? createLocalAuthority({ root, agent: "codex", workers: { w1: "codex" }, env: {}, supervisor })
    : await createFleetAuthority({ root, agent: "codex", workers: { w1: "codex" }, env: FLEET_ENV, callTool: fleetService({}), runCli: async () => ({}) });
  return { authority, root, cleanup, statusCalls };
}

for (const mode of MODES) {
  test(`LoopRunner contract (${mode}): mode, operations and empty actionable list`, async () => {
    const { authority, cleanup } = await build(mode);
    try {
      assert.equal(authority.mode, mode);
      for (const name of ["listActionable", "runTask", "intake", "resumeTask", "status", "prepare"]) assert.equal(typeof authority[name], "function", name);
      assert.deepEqual(await authority.listActionable(), []);
    } finally { cleanup(); }
  });

  test(`LoopRunner contract (${mode}): intake validates its input the same way`, async () => {
    const { authority, root, cleanup } = await build(mode);
    try {
      await assert.rejects(() => authority.intake({ requirement: "   " }), REQUIREMENT_ERROR);
      await assert.rejects(() => authority.intake({ requirement: "x".repeat(8193) }), REQUIREMENT_ERROR);
      await assert.rejects(() => authority.intake({ requirement: "Add a thing", taskId: "Not A Valid Id!" }), /Valid task ID required/);
      assert.equal(existsSync(join(root, ".agents/data/tasks/Not A Valid Id!")), false);
    } finally { cleanup(); }
  });

  test(`LoopRunner contract (${mode}): resumeTask refuses an unknown task`, async () => {
    const { authority, cleanup } = await build(mode);
    try {
      await assert.rejects(() => authority.resumeTask("missing-task"), /Unknown task: missing-task/);
    } finally { cleanup(); }
  });
}

test("ReviewPort is present for fleet and absent for local", async () => {
  const fleet = await build("fleet");
  const local = await build("local");
  try {
    assert.equal(local.authority.review, undefined);
    for (const name of ["listTasks", "getTask", "gate", "approve", "feedback"]) assert.equal(typeof fleet.authority.review[name], "function", name);
    for (const name of ["listTasks", "getTask", "gate", "approve", "feedback"]) assert.equal(fleet.authority[name], undefined, `${name} is only on review`);
  } finally { fleet.cleanup(); local.cleanup(); }
});

test("local status passes the task to the supervisor; fleet status reports task, next action and checkpoint", async () => {
  const local = await build("local");
  try {
    assert.deepEqual(await local.authority.status("task-a", { onEvent: () => {} }), { taskId: "task-a", loop: "idle" });
    assert.equal(local.statusCalls[0].taskId, "task-a");
  } finally { local.cleanup(); }
  const { createFleetAuthority } = await loadAuthority();
  const { root, cleanup } = project();
  try {
    const authority = await createFleetAuthority({
      root, agent: "codex", workers: { w1: "codex" }, env: FLEET_ENV, callTool: fleetService({ "task-a": aTask("task-a", "active") }), runCli: async () => ({})
    });
    assert.deepEqual(await authority.status("task-a"), { taskId: "task-a", authority: "fleet", task: aTask("task-a", "active"), nextAction: null, checkpoint: gateCheckpoint });
  } finally { cleanup(); }
});

test("local prepare and intake env loaders are injected, not hard-wired", async () => {
  const { createLocalAuthority } = await loadAuthority();
  const { root, cleanup } = project();
  const calls: string[] = [];
  try {
    const authority = createLocalAuthority({ root, agent: "codex", workers: { w1: "codex" }, env: {}, prepare: () => calls.push("prepare"), intakeEnv: () => calls.push("intakeEnv") });
    await authority.prepare();
    await assert.rejects(() => authority.intake({ requirement: " ", deriveModel: true }), REQUIREMENT_ERROR);
    await assert.rejects(() => authority.intake({ requirement: " " }), REQUIREMENT_ERROR);
    assert.deepEqual(calls, ["prepare", "intakeEnv"], "intake env loads only for a model-derived identity");
  } finally { cleanup(); }
});

const loopConfig = (mode: string) => ({ mode, lead: { provider: "codex" }, workers: { "worker-a": { provider: "codex" } } });

test("createLoopAuthority selects the implementation by configured mode and refuses other modes", async () => {
  const { createLoopAuthority } = await loadAuthority();
  const { root, cleanup } = project();
  try {
    const local = await createLoopAuthority({ root, config: { loop: loopConfig("local") }, env: {} });
    assert.equal(local.mode, "local");
    assert.equal(local.review, undefined);
    const fleet = await createLoopAuthority({ root, config: { loop: loopConfig("fleet") }, env: FLEET_ENV, callTool: fleetService({}), runCli: async () => ({}) });
    assert.equal(fleet.mode, "fleet");
    assert.ok(fleet.review);
    await assert.rejects(() => createLoopAuthority({ root, config: { loop: loopConfig("off") }, env: {} }), /Loop mode is off; configure an enabled loop mode first/);
    await assert.rejects(() => createLoopAuthority({ root, config: { loop: { mode: "local" } }, env: {} }), /Loop requires a configured lead and worker providers/);
  } finally { cleanup(); }
});

/** Shared flows over fake primitives, one set of assertions for both authority modes. */
for (const mode of MODES) {
  test(`shared intake (${mode}): creates the task through the primitives and writes the intake record`, async () => {
    const { runIntake } = await loadShared();
    const { root, cleanup } = project();
    const created: any[] = [];
    const guarded: any[] = [];
    try {
      const primitives = {
        readTask: async (id: string) => (created.find((entry) => entry.taskId === id) ? { id, title: created.find((entry) => entry.taskId === id).title } : null),
        createTask: async (entry: any) => { created.push(entry); },
        listTakenIds: async () => ["add-a-thing"],
        assertIntakeAllowed: (entry: any) => guarded.push(entry)
      };
      const deriveIdentity = async () => ({ slug: "add-a-thing", title: "Add a thing" });
      const result = await runIntake({ root, mode, deriveIdentity, primitives }, { requirement: "Add a thing" });
      assert.deepEqual(result, { ok: true, taskId: "add-a-thing-2", title: "Add a thing", authority: mode });
      assert.deepEqual(created, [{ taskId: "add-a-thing-2", title: "Add a thing" }]);
      assert.deepEqual(guarded, [{ taskId: "add-a-thing-2" }]);
      const record = JSON.parse(readFileSync(join(root, ".agents/data/tasks/add-a-thing-2/runtime/intake.json"), "utf8"));
      assert.equal(record.authority, mode);
    } finally { cleanup(); }
  });

  test(`shared intake (${mode}): an explicit id and title win, and a refused intake leaves no files behind`, async () => {
    const { runIntake } = await loadShared();
    const { root, cleanup } = project();
    try {
      const refused = {
        readTask: async () => null,
        createTask: async () => { throw new Error("create failed"); },
        listTakenIds: async () => { throw new Error("not needed with an explicit id"); }
      };
      const deriveIdentity = async () => ({ slug: "derived", title: "Derived" });
      await assert.rejects(() => runIntake({ root, mode, deriveIdentity, primitives: refused }, { requirement: "Req", taskId: "my-task", title: "My title" }), /create failed/);
      assert.equal(existsSync(join(root, ".agents/data/tasks/my-task")), false);
      const blocked = { ...refused, assertIntakeAllowed: () => { throw new Error("blocked"); } };
      await assert.rejects(() => runIntake({ root, mode, deriveIdentity, primitives: blocked }, { requirement: "Req", taskId: "my-task" }), /blocked/);
      const made: any[] = [];
      const ok = {
        readTask: async (id: string) => (made.length ? { id, title: made[0].title } : null),
        createTask: async (entry: any) => { made.push(entry); },
        listTakenIds: async () => []
      };
      const result = await runIntake({ root, mode, deriveIdentity, primitives: ok }, { requirement: "Req", taskId: "my-task", title: "  My title \n" });
      assert.deepEqual(result, { ok: true, taskId: "my-task", title: "My title", authority: mode });
    } finally { cleanup(); }
  });

  test(`shared resumeTask (${mode}): only a paused task without a handoff is re-activated`, async () => {
    const { resumeLoopTask } = await loadShared();
    const tasks: Record<string, any> = { paused: { status: "paused" }, handoff: { status: "paused", handoff: { x: 1 } }, active: { status: "active" } };
    const activated: string[] = [];
    const primitives = { readTask: async (id: string) => tasks[id] ?? null, activate: async (id: string) => { activated.push(id); return { ok: true, id }; } };
    await assert.rejects(() => resumeLoopTask("missing", primitives), /Unknown task: missing/);
    await assert.rejects(() => resumeLoopTask("handoff", primitives), /Only a paused task without a handoff can be resumed \(status: paused\)/);
    await assert.rejects(() => resumeLoopTask("active", primitives), /\(status: active\)/);
    assert.deepEqual(await resumeLoopTask("paused", primitives), { ok: true, id: "paused" });
    assert.deepEqual(activated, ["paused"]);
  });
}

test("loop-entry refuses a dashboard action in local mode with the same message and exit code", () => {
  const { root, cleanup } = project(loopConfig("local"));
  try {
    for (const action of ["tasks", "task", "gate", "approve", "feedback"]) {
      const result = spawnSync(process.execPath, [join(root, ".agents/aidlc/scripts/loop-entry.mjs"), action, "some-task", root], {
        encoding: "utf8", input: "", env: { PATH: process.env.PATH ?? "" }
      });
      assert.equal(result.status, 1, action);
      assert.match(result.stderr, new RegExp(`loop: loop ${action} is a fleet dashboard action; local dashboards read canonical local state directly`));
    }
  } finally { cleanup(); }
});

/** Expected outputs were recorded by running the pre-change `loop-entry.mjs status` (commit d857615) on the same configs. */
const STATUS_CASES = [
  { name: "invalid roster", loop: { ...loopConfig("local"), workers: {} }, stderr: "loop: Loop requires a configured lead and worker providers\n" },
  { name: "invalid loop.limits", loop: { ...loopConfig("local"), limits: { maxTurns: -1 } }, stderr: "loop: invalid local canonical task snapshot\n" },
  { name: "invalid worker id", loop: { ...loopConfig("local"), workers: { "Bad Id": { provider: "codex" } } }, stderr: "loop: invalid local worker: Bad Id\n" }
];

for (const { name, loop, stderr } of STATUS_CASES) {
  test(`loop-entry status in local mode keeps its pre-change requirements (${name})`, () => {
    const { root, cleanup } = project(loopConfig("local"));
    try {
      const configPath = join(root, ".agents/config.json");
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      config.loop = loop;
      writeFileSync(configPath, JSON.stringify(config));
      const result = spawnSync(process.execPath, [join(root, ".agents/aidlc/scripts/loop-entry.mjs"), "status", "some-task", root], {
        encoding: "utf8", env: { PATH: process.env.PATH ?? "" }
      });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, stderr);
    } finally { cleanup(); }
  });
}

test("local construction validates worker ids and loop.limits unless deferred, and deferral never skips them for other operations", async () => {
  const { createLoopAuthority } = await loadAuthority();
  const { root, cleanup } = project();
  try {
    const limitsConfig = { loop: { ...loopConfig("local"), limits: { maxTurns: -1 } } };
    await assert.rejects(() => createLoopAuthority({ root, config: limitsConfig, env: {} }), /maxTurns/);
    const badLimits = await createLoopAuthority({ root, config: limitsConfig, env: {}, deferValidation: true });
    await assert.rejects(() => badLimits.listActionable());
    await assert.rejects(() => badLimits.resumeTask("some-task"));
    await assert.rejects(() => badLimits.intake({ requirement: "Add a thing" }));
    const idConfig = { loop: { ...loopConfig("local"), workers: { "Bad Id": { provider: "codex" } } } };
    await assert.rejects(() => createLoopAuthority({ root, config: idConfig, env: {} }), /Loop requires a configured lead and worker providers/);
    const badId = await createLoopAuthority({ root, config: idConfig, env: {}, deferValidation: true });
    await assert.rejects(() => badId.listActionable(), /Loop requires a configured lead and worker providers/);
    await assert.rejects(
      () => createLoopAuthority({ root, config: { loop: { ...loopConfig("fleet"), limits: { maxTurns: -1 } } }, env: FLEET_ENV, deferValidation: true }),
      /maxTurns/,
      "fleet validates at construction as before"
    );
  } finally { cleanup(); }
});
