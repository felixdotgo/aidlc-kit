/**
 * Task directories: a task created locally gets `.agents/data/tasks/<YYYYMMDD-HHmm>-<task-id>/` (local time of its `createdAt`),
 * older tasks keep `<task-id>/`, and every path built from a task id leads to the one directory the task has.
 * Nothing here reads the wall clock for an expectation or depends on the machine's time zone: stamps are checked for fixed
 * instants in explicit zones (a child process with `TZ`), and the CLI children run in `Asia/Kolkata` (UTC+05:30, no DST).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { applyPlan, planInit } from "../../src/installer.js";
import { artifactPayload } from "../../src/ui/data.js";

const LIB = "dist/assets/.agents/aidlc/scripts/lib";
const SERVICE_CORE = "services/aidlc-coordination/src/core";
const TASKS_REL = ".agents/data/tasks";
const KOLKATA = "Asia/Kolkata";
const KOLKATA_OFFSET_MINUTES = 330;
const MS_PER_MINUTE = 60000;
const STAMP_SHAPE = /^\d{8}-\d{4}$/;
const INTENT = "# Intent\n\n## 📋 Problem\nx\n## 🗺️ Affected areas\nx\n## 💭 Assumptions\nx\n## ❓ Open questions\nnone\n## 🎯 Scope\nx\n";

const load = async (relative: string): Promise<any> => import(pathToFileURL(resolve(relative)).href);
const paths = (): Promise<any> => load(`${LIB}/core/paths.mjs`);
const taskDirs = (): Promise<any> => load(`${LIB}/core/task-dir.mjs`);
const mutations = (): Promise<any> => load(`${LIB}/core/mutations.mjs`);
const validate = (): Promise<any> => load(`${LIB}/core/validate.mjs`);

const scratch = (): string => realpathSync(mkdtempSync(join(tmpdir(), "aidlc-task-dir-")));
const tasksOf = (root: string): string[] => readdirSync(join(root, TASKS_REL)).sort();
const emptyState = (): any => ({ schemaVersion: 4, tasks: {}, archive: {} });

/** `YYYYMMDD-HHmm` of an instant in a fixed UTC offset, computed without the time zone database. */
const stampAtOffset = (iso: string, offsetMinutes: number): string => {
  const shifted = new Date(new Date(iso).getTime() + offsetMinutes * MS_PER_MINUTE);
  const part = (value: number, width = 2): string => String(value).padStart(width, "0");
  return `${part(shifted.getUTCFullYear(), 4)}${part(shifted.getUTCMonth() + 1)}${part(shifted.getUTCDate())}-${part(shifted.getUTCHours())}${part(shifted.getUTCMinutes())}`;
};

/** `taskDirStamp(iso)` evaluated by a child process that runs in time zone `tz`. */
const stampInZone = (tz: string, iso: string): string => execFileSync(process.execPath, [
  "--input-type=module", "-e",
  `import { taskDirStamp } from ${JSON.stringify(pathToFileURL(resolve(`${LIB}/core/paths.mjs`)).href)}; process.stdout.write(taskDirStamp(${JSON.stringify(iso)}) ?? "");`,
], { encoding: "utf8", env: { ...process.env, TZ: tz } });

// --- Pure naming -----------------------------------------------------------------------------------------------

test("a directory name is <stamp>-<id> and one leading stamp is removed to get the id back", async () => {
  const { taskDirName, taskIdOfDirName, isTaskDirOf, taskArtifactRel } = await paths();
  assert.equal(taskDirName("fix-login", "20261201-1015"), "20261201-1015-fix-login");
  assert.equal(taskDirName("fix-login"), "fix-login");
  assert.equal(taskIdOfDirName("20261201-1015-fix-login"), "fix-login");
  assert.equal(taskIdOfDirName("fix-login"), "fix-login");
  assert.equal(taskIdOfDirName("20261201-1015-20261201-1015-x"), "20261201-1015-x", "only one stamp is removed");
  assert.equal(taskIdOfDirName("2026-0001-runtime"), "2026-0001-runtime", "four digits are not a stamp");
  assert.equal(isTaskDirOf("20261201-1015-fix", "fix"), true);
  assert.equal(isTaskDirOf("fix", "fix"), true);
  assert.equal(isTaskDirOf("20261201-1015-other", "fix"), false);
  assert.equal(taskArtifactRel("20261201-1015-fix", "intent"), ".agents/data/tasks/20261201-1015-fix/intent.md");
});

test("the stamp is the local time of the machine, in any time zone", () => {
  const instant = "2026-12-31T20:15:00.000Z";
  assert.equal(stampInZone("UTC", instant), "20261231-2015");
  assert.equal(stampInZone(KOLKATA, instant), "20270101-0145", "UTC+05:30 crosses midnight and the year");
  assert.equal(stampInZone("Pacific/Honolulu", instant), "20261231-1015", "UTC-10");
  assert.equal(stampInZone("America/New_York", "2026-07-04T03:05:00.000Z"), "20260703-2305", "summer time, UTC-4");
  assert.equal(stampInZone(KOLKATA, "not a date"), "");
});

// --- Resolver and scans ------------------------------------------------------------------------------------------

test("lookup prefers the directory named exactly like the id, then <stamp>-<id>, else the plain id", async () => {
  const { resolveTaskDirName, taskDirPath, taskRuntimeFilePath } = await taskDirs();
  const root = scratch();
  try {
    assert.equal(resolveTaskDirName(root, "fix"), "fix", "no tasks directory at all");
    mkdirSync(join(root, TASKS_REL, "20261201-1015-fix"), { recursive: true });
    assert.equal(resolveTaskDirName(root, "fix"), "20261201-1015-fix");
    assert.equal(taskDirPath(root, "fix"), join(root, TASKS_REL, "20261201-1015-fix"));
    assert.equal(taskRuntimeFilePath(root, "fix", "run.json"), join(root, TASKS_REL, "20261201-1015-fix/runtime/run.json"));
    mkdirSync(join(root, TASKS_REL, "fix"));
    assert.equal(resolveTaskDirName(root, "fix"), "fix", "the old-style name wins");
    assert.equal(resolveTaskDirName(root, "other"), "other");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an old-style id that itself starts with a stamp shape is still found as itself", async () => {
  const { resolveTaskDirName, listTaskDirs } = await taskDirs();
  const root = scratch();
  try {
    mkdirSync(join(root, TASKS_REL, "20261201-1015-fix"), { recursive: true });
    assert.equal(resolveTaskDirName(root, "20261201-1015-fix"), "20261201-1015-fix");
    assert.deepEqual(listTaskDirs(root), [{ name: "20261201-1015-fix", ids: ["fix", "20261201-1015-fix"] }], "both readings are offered to a scan");
    mkdirSync(join(root, TASKS_REL, "fix"));
    assert.deepEqual(listTaskDirs(root), [
      { name: "20261201-1015-fix", ids: ["20261201-1015-fix"] },
      { name: "fix", ids: ["fix"] },
    ], "with an old-style `fix` directory the stamped name can only be its own id");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a scan maps stamped and old directories to ids and skips names that are no id", async () => {
  const { listTaskDirs } = await taskDirs();
  const root = scratch();
  try {
    for (const name of ["20261201-1015-new-task", "old-task", ".hidden", "bad name"]) mkdirSync(join(root, TASKS_REL, name), { recursive: true });
    assert.deepEqual(listTaskDirs(root).map((entry: any) => [entry.name, entry.ids[0]]), [["20261201-1015-new-task", "new-task"], ["old-task", "old-task"]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- Creation and collisions -------------------------------------------------------------------------------------

test("createTask records <stamp>-<id> artifact paths when a directory name is given, and the plain id otherwise", async () => {
  const { createTask } = await mutations();
  const { validateTask } = await validate();
  const stamped = createTask(emptyState(), { id: "new-task", title: "New", dirName: "20261201-1015-new-task" }).task;
  assert.deepEqual(Object.values(stamped.artifacts), ["intent", "design", "workplan"].map((name) => `.agents/data/tasks/20261201-1015-new-task/${name}.md`));
  validateTask("new-task", stamped);
  const plain = createTask(emptyState(), { id: "fleet-task", title: "Fleet" }).task;
  assert.equal(plain.artifacts.intent, ".agents/data/tasks/fleet-task/intent.md", "no directory name: the old form, as fleet creates it");
  validateTask("fleet-task", plain);
});

test("a directory name that is not <stamp>-<id> of this task is ignored", async () => {
  const { createTask } = await mutations();
  for (const dirName of ["other", "new-task", "20261201-1015-someone-else", "../20261201-1015-new-task", 7]) {
    const { task } = createTask(emptyState(), { id: "new-task", title: "New", dirName });
    assert.equal(task.artifacts.intent, ".agents/data/tasks/new-task/intent.md", String(dirName));
  }
});

test("collision: a stamped name that is another task's id or directory falls back to the plain id", async () => {
  const { createTask } = await mutations();
  const state = emptyState();
  const taken = createTask(state, { id: "20261201-1015-x", title: "Id that looks stamped" }).task;
  const clash = createTask(state, { id: "x", title: "X", dirName: "20261201-1015-x" }).task;
  assert.equal(clash.artifacts.intent, ".agents/data/tasks/x/intent.md", "the stamped name is an existing task id");
  assert.equal(taken.artifacts.intent, ".agents/data/tasks/20261201-1015-x/intent.md");

  const state2 = emptyState();
  createTask(state2, { id: "y", title: "Y", dirName: "20261201-1015-y" });
  state2.tasks.z = { ...state2.tasks.y, id: "z", artifacts: { intent: ".agents/data/tasks/20261201-1015-q/intent.md" } };
  const second = createTask(state2, { id: "q", title: "Q", dirName: "20261201-1015-q" }).task;
  assert.equal(second.artifacts.intent, ".agents/data/tasks/q/intent.md", "the stamped name is the directory another task already records");

  const state3 = emptyState();
  state3.archive.old = { id: "old", artifacts: { intent: ".agents/data/tasks/20261201-1015-w/intent.md" } };
  assert.equal(createTask(state3, { id: "w", title: "W", dirName: "20261201-1015-w" }).task.artifacts.intent, ".agents/data/tasks/w/intent.md", "archived tasks count too");
});

test("collision on disk: the stamped directory exists, or an intake already made the plain one", async () => {
  const { newTaskDirName } = await taskDirs();
  const root = scratch();
  try {
    assert.equal(newTaskDirName(root, "fix", "20261201-1015"), "20261201-1015-fix");
    assert.equal(newTaskDirName(root, "fix", undefined), undefined, "no stamp (unreadable date)");
    mkdirSync(join(root, TASKS_REL, "20261201-1015-fix"), { recursive: true });
    assert.equal(newTaskDirName(root, "fix", "20261201-1015"), undefined, "the stamped directory exists");
    mkdirSync(join(root, TASKS_REL, "intake-made"), { recursive: true });
    assert.equal(newTaskDirName(root, "intake-made", "20261201-1015"), undefined, "an intake already made the plain directory: keep one directory");
    mkdirSync(join(root, TASKS_REL, "20261201-1015-other"), { recursive: true });
    assert.equal(newTaskDirName(root, "20261201-1015-other", "20261201-1016", ["20261201-1015-other"]), "20261201-1016-20261201-1015-other",
      "a directory named like the new id that another task owns is not reused");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the coordination service copy creates the old-style directory and never receives a name", async () => {
  const { createTask } = await load(`${SERVICE_CORE}/mutations.mjs`);
  assert.equal(createTask(emptyState(), { id: "fleet-task", title: "Fleet" }).task.artifacts.design, ".agents/data/tasks/fleet-task/design.md");
});

// --- End to end through the installed CLI ------------------------------------------------------------------------

interface Project { root: string; run: (script: string, args: string[]) => { status: number | null; stdout: string; stderr: string } }

const withProject = (body: (project: Project) => Promise<void> | void) => async (): Promise<void> => {
  const root = scratch();
  const scripts = join(root, ".agents/aidlc/scripts");
  const env: NodeJS.ProcessEnv = { ...process.env, TZ: KOLKATA };
  for (const key of Object.keys(env)) if (key.startsWith("AIDLC_")) delete env[key];
  try {
    applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false }));
    await body({ root, run: (script, args) => {
      const result = spawnSync(process.execPath, [join(scripts, script), ...args, "--root", root], { cwd: root, encoding: "utf8", env });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    } });
  } finally { rmSync(root, { recursive: true, force: true }); }
};

const stateTask = (root: string, id: string): any => JSON.parse(readFileSync(join(root, ".agents/data/state/aidlc-state.json"), "utf8")).tasks[id];

/** Rewrite the committed checkpoint by hand and drop the local database so the next command re-imports it. */
const editState = (root: string, edit: (state: any) => void): void => {
  const stateFile = join(root, ".agents/data/state/aidlc-state.json");
  const current = JSON.parse(readFileSync(stateFile, "utf8"));
  edit(current);
  writeFileSync(stateFile, `${JSON.stringify(current, null, 2)}\n`);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(join(root, `.agents/data/state/aidlc.db${suffix}`), { force: true });
};

/** What an agent does after `task create`: write the artifact where task state says, then use the lifecycle and loop paths. */
const exercise = async ({ root, run }: Project, id: string): Promise<void> => {
  const task = stateTask(root, id);
  const intent = join(root, task.artifacts.intent);
  mkdirSync(join(intent, ".."), { recursive: true });
  writeFileSync(intent, INTENT);

  const check = run("gate-check.mjs", [id, "--gate", "G0_confirm"]);
  assert.equal(check.status, 0, check.stdout + check.stderr);
  // Put the task at Review implementation with one open item so that `assignment.mjs claim` is allowed.
  editState(root, (state) => Object.assign(state.tasks[id], { phase: "build", gate: "G2_codereview", tasks: [{ id: "api", label: "API", area: "root", status: "todo" }] }));
  const claim = run("assignment.mjs", ["claim", id, "api", "--worker", "native-worker", "--paths", "src/api"]);
  assert.equal(claim.status, 0, claim.stderr);
  const shown = run("assignment.mjs", ["show", id]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).result.assignments.length, 1, "the CLI reads the claim it wrote");

  const runtime = await load(`${LIB}/task-runtime.mjs`);
  const loopRuntime = await load(`${LIB}/loop-runtime.mjs`);
  const stream = await load(`${LIB}/loop-stream.mjs`);
  const sweep = await load(`${LIB}/loop-local-sweep.mjs`);
  runtime.ensureTaskRuntimeDir(root, id);
  writeFileSync(loopRuntime.loopRecordPath(root, id), "{}\n");
  mkdirSync(join(stream.taskEventLogPath(root, id), ".."), { recursive: true });
  writeFileSync(stream.taskEventLogPath(root, id), "{}\n");
  assert.equal(sweep.readAllAssignments(root).length, 1, "the sweep finds the claim of this task");

  const served = artifactPayload(root, id, "intent");
  assert.equal(served.ok, true, JSON.stringify(served));
  assert.equal(served.content, INTENT);
  assert.equal(runtime.resolveTaskDir(root, id), join(root, ".agents/data/tasks", task.artifacts.intent.split("/")[3]));
};

test("a task created through the CLI gets one <stamp>-<id> directory, and every later path leads into it", withProject(async (project) => {
  const { root, run } = project;
  const created = run("state.mjs", ["task", "create", "e2e-new", "--title", "End to end"]);
  assert.equal(created.status, 0, created.stderr);
  const task = stateTask(root, "e2e-new");
  const stamp = stampAtOffset(task.createdAt, KOLKATA_OFFSET_MINUTES);
  assert.match(stamp, STAMP_SHAPE);
  assert.equal(task.artifacts.intent, `.agents/data/tasks/${stamp}-e2e-new/intent.md`, "stamp is the local time of createdAt");
  assert.deepEqual(tasksOf(root), [`${stamp}-e2e-new`], "the directory exists right after create (the workplan is written)");

  await exercise(project, "e2e-new");
  assert.deepEqual(tasksOf(root), [`${stamp}-e2e-new`], "still exactly one directory after artifacts, gate-check, claim, loop records and the UI read");
  assert.equal(run("state.mjs", ["task", "next", "e2e-new"]).status, 0);
  assert.deepEqual(tasksOf(root), [`${stamp}-e2e-new`]);
}));

test("a task whose state and directory pre-date the stamp keeps its directory: nothing is renamed, no second one appears", withProject(async (project) => {
  const { root, run } = project;
  const id = "legacy-task";
  const names = ["intent", "design", "workplan"];
  mkdirSync(join(root, TASKS_REL, id), { recursive: true });
  const task = {
    id, title: "Legacy", type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—",
    artifacts: Object.fromEntries(names.map((name) => [name, `${TASKS_REL}/${id}/${name}.md`])),
    decisions: [], tasks: [], evidence: [], createdAt: "2026-01-02T03:04:05.000Z", updatedAt: "2026-01-02T03:04:05.000Z",
  };
  editState(root, (state) => { state.tasks = { [id]: task }; });

  await exercise(project, id);
  assert.deepEqual(tasksOf(root), [id]);
  assert.equal(stateTask(root, id).artifacts.intent, `${TASKS_REL}/${id}/intent.md`, "state is untouched");
  assert.equal(run("state.mjs", ["task", "next", id]).status, 0);
  assert.deepEqual(tasksOf(root), [id]);
}));

test("creating a task while its plain directory already exists (an intake made it) keeps that one directory", withProject(async ({ root, run }) => {
  mkdirSync(join(root, TASKS_REL, "intake-first", "runtime"), { recursive: true });
  assert.equal(run("state.mjs", ["task", "create", "intake-first", "--title", "Intake first"]).status, 0);
  assert.equal(stateTask(root, "intake-first").artifacts.intent, `${TASKS_REL}/intake-first/intent.md`);
  assert.deepEqual(tasksOf(root), ["intake-first"]);
}));

test("an intent written to the plain <id> directory, as an agent could before the stamp, is adopted by the gate check", withProject(async ({ root, run }) => {
  assert.equal(run("state.mjs", ["task", "create", "guessed", "--title", "Guessed path"]).status, 0);
  const recorded = stateTask(root, "guessed").artifacts.intent;
  const stamped = recorded.split("/")[3];
  assert.notEqual(stamped, "guessed");
  mkdirSync(join(root, TASKS_REL, "guessed"), { recursive: true });
  writeFileSync(join(root, TASKS_REL, "guessed", "intent.md"), INTENT);

  const checked = run("gate-check.mjs", ["guessed", "--gate", "G0_confirm"]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(readFileSync(join(root, recorded), "utf8"), INTENT, "the file now lives where state records it");
  assert.deepEqual(tasksOf(root), [stamped], "the plain directory is gone once it is empty");
}));

test("adoption never overwrites a recorded artifact and leaves a plain directory that still holds other files", async () => {
  const { adoptMisplacedArtifact } = await taskDirs();
  const root = scratch();
  try {
    const recordedRel = `${TASKS_REL}/20260102-0304-t1/intent.md`;
    mkdirSync(join(root, TASKS_REL, "20260102-0304-t1"), { recursive: true });
    mkdirSync(join(root, TASKS_REL, "t1"), { recursive: true });
    writeFileSync(join(root, recordedRel), "recorded");
    writeFileSync(join(root, TASKS_REL, "t1", "intent.md"), "plain");
    assert.equal(adoptMisplacedArtifact(root, "t1", recordedRel), false);
    assert.equal(readFileSync(join(root, recordedRel), "utf8"), "recorded");
    writeFileSync(join(root, TASKS_REL, "t1", "notes.txt"), "keep");
    const designRel = `${TASKS_REL}/20260102-0304-t1/design.md`;
    writeFileSync(join(root, TASKS_REL, "t1", "design.md"), "design");
    assert.equal(adoptMisplacedArtifact(root, "t1", designRel), true);
    assert.equal(readFileSync(join(root, designRel), "utf8"), "design");
    assert.deepEqual(readdirSync(join(root, TASKS_REL, "t1")).sort(), ["intent.md", "notes.txt"]);
    assert.equal(adoptMisplacedArtifact(root, "t1", `${TASKS_REL}/t1/intent.md`), false, "an old-style recorded path has no twin");
    assert.equal(adoptMisplacedArtifact(root, "other", recordedRel), false, "another task's directory is never touched");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
