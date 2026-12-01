/**
 * Task directories: a task created locally gets `.agents/data/tasks/<YYYYMMDD-HHmm>-<task-id>/` (local time of its `createdAt`),
 * older tasks keep `<task-id>/`, and every path built from a task id leads to the one directory the task has.
 * Nothing here reads the wall clock for an expectation or depends on the machine's time zone: stamps are checked for fixed
 * instants in explicit zones (a child process with `TZ`), and the CLI children run in `Asia/Kolkata` (UTC+05:30, no DST).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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

test("lookup prefers the newest <stamp>-<id> directory, then the directory named like the id, else the plain id", async () => {
  const { resolveTaskDirName, taskDirPath, taskRuntimeFilePath } = await taskDirs();
  const root = scratch();
  try {
    assert.equal(resolveTaskDirName(root, "fix"), "fix", "no tasks directory at all");
    mkdirSync(join(root, TASKS_REL, "20261201-1015-fix"), { recursive: true });
    assert.equal(resolveTaskDirName(root, "fix"), "20261201-1015-fix");
    assert.equal(taskDirPath(root, "fix"), join(root, TASKS_REL, "20261201-1015-fix"));
    assert.equal(taskRuntimeFilePath(root, "fix", "run.json"), join(root, TASKS_REL, "20261201-1015-fix/runtime/run.json"));
    mkdirSync(join(root, TASKS_REL, "fix"));
    assert.equal(resolveTaskDirName(root, "fix"), "20261201-1015-fix", "a stray plain directory never wins over the stamped one");
    mkdirSync(join(root, TASKS_REL, "20261202-0900-fix"));
    assert.equal(resolveTaskDirName(root, "fix"), "20261202-0900-fix", "two stamped directories: the newest stamp wins");
    assert.equal(resolveTaskDirName(root, "other"), "other");
    mkdirSync(join(root, TASKS_REL, "only-plain"));
    assert.equal(resolveTaskDirName(root, "only-plain"), "only-plain", "without a stamped directory the plain one is used");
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
    assert.deepEqual(listTaskDirs(root), [{ name: "20261201-1015-fix", ids: ["fix", "20261201-1015-fix"] }],
      "the stray plain `fix` directory belongs to nobody: the scan agrees with the lookup");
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
    assert.equal(newTaskDirName(root, "fix", "20261201-1016"), "20261201-1015-fix", "an unrecorded stamped directory is reused, not duplicated");
    assert.equal(newTaskDirName(root, "fix", "20261201-1016", ["20261201-1015-fix"]), "20261201-1016-fix", "a recorded one belongs to another task");
    writeFileSync(join(root, TASKS_REL, "20261201-1017-file"), "not a directory");
    assert.equal(newTaskDirName(root, "file", "20261201-1017"), undefined, "the stamped name exists as a file");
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

test("adoption never overwrites a recorded artifact when the twin is older, and leaves a plain directory that still holds other files", async () => {
  const { adoptMisplacedArtifact } = await taskDirs();
  const root = scratch();
  try {
    const recordedRel = `${TASKS_REL}/20260102-0304-t1/intent.md`;
    mkdirSync(join(root, TASKS_REL, "20260102-0304-t1"), { recursive: true });
    mkdirSync(join(root, TASKS_REL, "t1"), { recursive: true });
    writeFileSync(join(root, recordedRel), "recorded");
    writeFileSync(join(root, TASKS_REL, "t1", "intent.md"), "plain");
    const safe = (): void => undefined;
    const older = new Date(Date.now() - 60000);
    utimesSync(join(root, TASKS_REL, "t1", "intent.md"), older, older);
    assert.deepEqual(adoptMisplacedArtifact(root, "t1", recordedRel, safe),
      { moved: false, stray: true, plain: `${TASKS_REL}/t1/intent.md`, recorded: recordedRel }, "an older twin is left alone");
    assert.equal(readFileSync(join(root, recordedRel), "utf8"), "recorded");
    assert.equal(readFileSync(join(root, TASKS_REL, "t1", "intent.md"), "utf8"), "plain");
    writeFileSync(join(root, TASKS_REL, "t1", "notes.txt"), "keep");
    const designRel = `${TASKS_REL}/20260102-0304-t1/design.md`;
    writeFileSync(join(root, TASKS_REL, "t1", "design.md"), "design");
    assert.deepEqual(adoptMisplacedArtifact(root, "t1", designRel, safe),
      { moved: true, stray: false, from: `${TASKS_REL}/t1/design.md`, to: designRel });
    assert.equal(readFileSync(join(root, designRel), "utf8"), "design");
    assert.deepEqual(readdirSync(join(root, TASKS_REL, "t1")).sort(), ["intent.md", "notes.txt"]);
    assert.equal(adoptMisplacedArtifact(root, "t1", `${TASKS_REL}/t1/intent.md`, safe).moved, false, "an old-style recorded path has no twin");
    assert.equal(adoptMisplacedArtifact(root, "other", recordedRel, safe).moved, false, "another task's directory is never touched");
    const unsafe = (): never => { throw new Error("unsafe"); };
    writeFileSync(join(root, TASKS_REL, "t1", "plan.md"), "x");
    assert.equal(adoptMisplacedArtifact(root, "t1", `${TASKS_REL}/20260102-0304-t1/plan.md`, unsafe).moved, false, "an unsafe recorded path adopts nothing");
    assert.equal(adoptMisplacedArtifact(root, "t1", `${TASKS_REL}/20260102-0304-t1/plan.md`, safe).moved, true, "the same file moves once the check passes");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- The plain folder as an inbox, end to end ---------------------------------------------------------------------

const INCOMPLETE_INTENT = INTENT.replace("## 🎯 Scope\nx\n", "");
const gateG0 = (run: Project["run"], id: string) => run("gate-check.mjs", [id, "--gate", "G0_confirm"]);
const plainPath = (root: string, id: string, file = "intent.md"): string => join(root, TASKS_REL, id, file);
const setMtime = (path: string, secondsAgo: number): void => {
  const when = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(path, when, when);
};
const createTask = (run: Project["run"], id: string): void => {
  assert.equal(run("state.mjs", ["task", "create", id, "--title", "Inbox"]).status, 0);
};

test("an incomplete intent at the plain path fails the gate, is reported as moved, and a rewrite there passes", withProject(async ({ root, run }) => {
  createTask(run, "inbox-a");
  const recorded = stateTask(root, "inbox-a").artifacts.intent;
  const dir = recorded.split("/")[3];
  mkdirSync(join(root, TASKS_REL, "inbox-a"));
  writeFileSync(plainPath(root, "inbox-a"), INCOMPLETE_INTENT);

  const failed = gateG0(run, "inbox-a");
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /INFO ARTIFACT_MOVED: \.agents\/data\/tasks\/inbox-a\/intent\.md was moved to .*-inbox-a\/intent\.md; edit it there/);
  assert.match(failed.stdout, /ERROR INTENT_HEADING: Intent is missing ## 🎯 Scope/);
  assert.equal(readFileSync(join(root, recorded), "utf8"), INCOMPLETE_INTENT);
  assert.equal(existsSync(join(root, TASKS_REL, "inbox-a")), false);

  mkdirSync(join(root, TASKS_REL, "inbox-a"));
  writeFileSync(plainPath(root, "inbox-a"), INTENT);
  const passed = gateG0(run, "inbox-a");
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /INFO ARTIFACT_MOVED/);
  assert.match(passed.stdout, /INFO GATE_OK/);
  assert.equal(readFileSync(join(root, recorded), "utf8"), INTENT, "the recorded file is the one written last");
  assert.deepEqual(tasksOf(root), [dir]);
  const blocked = run("state.mjs", ["task", "status", "inbox-a", "--status", "blocked_on_user"]);
  assert.equal(blocked.status, 0, blocked.stdout + blocked.stderr);
  const view = run("gate-view.mjs", ["inbox-a"]);
  assert.equal(view.status, 0, view.stdout + view.stderr);
  assert.doesNotMatch(view.stdout, /ARTIFACT_MOVED/, "gate-view lists warnings and errors only");
}));

test("a revised intent written to the plain path replaces the recorded one that already passed", withProject(async ({ root, run }) => {
  createTask(run, "inbox-b");
  const recorded = stateTask(root, "inbox-b").artifacts.intent;
  const dir = recorded.split("/")[3];
  mkdirSync(join(root, TASKS_REL, dir), { recursive: true });
  writeFileSync(join(root, recorded), INTENT);
  setMtime(join(root, recorded), 60);
  assert.equal(gateG0(run, "inbox-b").status, 0);

  const revised = `${INTENT}\nRevised.\n`;
  mkdirSync(join(root, TASKS_REL, "inbox-b"));
  writeFileSync(plainPath(root, "inbox-b"), revised);
  const checked = gateG0(run, "inbox-b");
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /INFO ARTIFACT_MOVED: .*inbox-b\/intent\.md was moved to .*-inbox-b\/intent\.md; edit it there/);
  assert.equal(readFileSync(join(root, recorded), "utf8"), revised);
  assert.deepEqual(tasksOf(root), [dir]);
}));

test("a stray plain folder never receives runtime files and keeps its own files", withProject(async ({ root, run }) => {
  createTask(run, "inbox-c");
  const dir = stateTask(root, "inbox-c").artifacts.intent.split("/")[3];
  mkdirSync(join(root, TASKS_REL, "inbox-c"));
  writeFileSync(plainPath(root, "inbox-c", "notes.txt"), "keep");
  editState(root, (state) => Object.assign(state.tasks["inbox-c"], { phase: "build", gate: "G2_codereview", tasks: [{ id: "api", label: "API", area: "root", status: "todo" }] }));

  const claim = run("assignment.mjs", ["claim", "inbox-c", "api", "--worker", "w", "--paths", "src/api"]);
  assert.equal(claim.status, 0, claim.stderr);
  assert.equal(run("assignment.mjs", ["reconcile", "inbox-c"]).status, 0);
  const loopRuntime = await load(`${LIB}/loop-runtime.mjs`);
  const stream = await load(`${LIB}/loop-stream.mjs`);
  const { resolveTaskDirName } = await taskDirs();
  mkdirSync(join(root, TASKS_REL, dir, "runtime"), { recursive: true });
  writeFileSync(loopRuntime.loopRecordPath(root, "inbox-c"), "{}\n");
  mkdirSync(join(stream.taskEventLogPath(root, "inbox-c"), ".."), { recursive: true });
  writeFileSync(stream.taskEventLogPath(root, "inbox-c"), "{}\n");

  assert.equal(resolveTaskDirName(root, "inbox-c"), dir);
  assert.ok(existsSync(join(root, TASKS_REL, dir, "runtime/assignments.json")));
  assert.ok(existsSync(join(root, TASKS_REL, dir, "runtime/run.json")));
  assert.ok(existsSync(join(root, TASKS_REL, dir, "runtime/events.jsonl")));
  assert.deepEqual(readdirSync(join(root, TASKS_REL, "inbox-c")), ["notes.txt"]);
}));

test("a recorded folder replaced by a symlink is reported unsafe and nothing is written through it", withProject(async ({ root, run }) => {
  createTask(run, "inbox-d");
  const dir = stateTask(root, "inbox-d").artifacts.intent.split("/")[3];
  const outside = scratch();
  try {
    rmSync(join(root, TASKS_REL, dir), { recursive: true, force: true });
    symlinkSync(outside, join(root, TASKS_REL, dir));
    mkdirSync(join(root, TASKS_REL, "inbox-d"));
    writeFileSync(plainPath(root, "inbox-d"), INTENT);

    const checked = gateG0(run, "inbox-d");
    assert.equal(checked.status, 1, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /ERROR ARTIFACT_UNSAFE/);
    assert.doesNotMatch(checked.stdout, /ARTIFACT_MOVED/);
    assert.deepEqual(readdirSync(outside), [], "nothing was written through the symlink");
    assert.equal(readFileSync(plainPath(root, "inbox-d"), "utf8"), INTENT, "the plain file is still in place");
  } finally { rmSync(outside, { recursive: true, force: true }); }
}));

test("a plain twin older than the recorded file is ignored with a warning and the recorded file decides the gate", withProject(async ({ root, run }) => {
  createTask(run, "inbox-e");
  const recorded = stateTask(root, "inbox-e").artifacts.intent;
  const dir = recorded.split("/")[3];
  mkdirSync(join(root, TASKS_REL, dir), { recursive: true });
  mkdirSync(join(root, TASKS_REL, "inbox-e"));
  writeFileSync(join(root, recorded), INCOMPLETE_INTENT);
  writeFileSync(plainPath(root, "inbox-e"), INTENT);
  setMtime(plainPath(root, "inbox-e"), 120);
  setMtime(join(root, recorded), 10);

  const failed = gateG0(run, "inbox-e");
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /WARN ARTIFACT_STRAY: \.agents\/data\/tasks\/inbox-e\/intent\.md is older than \.agents\/data\/tasks\/.*-inbox-e\/intent\.md and is ignored; edit \.agents\/data\/tasks\/.*-inbox-e\/intent\.md/);
  assert.match(failed.stdout, /ERROR INTENT_HEADING/);
  assert.equal(readFileSync(join(root, recorded), "utf8"), INCOMPLETE_INTENT);
  assert.equal(readFileSync(plainPath(root, "inbox-e"), "utf8"), INTENT);

  writeFileSync(join(root, recorded), INTENT);
  setMtime(join(root, recorded), 5);
  const passed = gateG0(run, "inbox-e");
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.match(passed.stdout, /WARN ARTIFACT_STRAY/);
  assert.match(passed.stdout, /INFO GATE_OK/);
  assert.deepEqual(tasksOf(root).sort(), [dir, "inbox-e"].sort());
}));

test("a stamp-shaped old id keeps its own plain folder beside a new task of the stripped id", withProject(async ({ root, run }) => {
  const { resolveTaskDirName, listTaskDirs } = await taskDirs();
  const oldId = "20200101-0000-x";
  mkdirSync(join(root, TASKS_REL, oldId), { recursive: true });
  const names = ["intent", "design", "workplan"];
  editState(root, (state) => {
    state.tasks[oldId] = {
      id: oldId, title: "Old", type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—",
      artifacts: Object.fromEntries(names.map((name) => [name, `${TASKS_REL}/${oldId}/${name}.md`])),
      decisions: [], tasks: [], evidence: [], createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z",
    };
  });
  createTask(run, "x");
  const created = stateTask(root, "x").artifacts.intent.split("/")[3];
  assert.notEqual(created, oldId, "the new task gets a folder of its own");
  assert.ok(created.endsWith("-x") && created !== "x");
  assert.equal(resolveTaskDirName(root, "x"), created);
  assert.equal(resolveTaskDirName(root, oldId), oldId);
  assert.deepEqual(listTaskDirs(root).map((entry: any) => entry.name).sort(), [created, oldId].sort());
}));

test("two stamped folders of one id resolve to the newer one, and a lost record's folder is reused by a new create", withProject(async ({ root, run }) => {
  const { resolveTaskDirName } = await taskDirs();
  mkdirSync(join(root, TASKS_REL, "20250101-0101-twice"), { recursive: true });
  mkdirSync(join(root, TASKS_REL, "20250202-0202-twice"), { recursive: true });
  assert.equal(resolveTaskDirName(root, "twice"), "20250202-0202-twice");

  mkdirSync(join(root, TASKS_REL, "20250303-0303-lost"), { recursive: true });
  createTask(run, "lost");
  assert.equal(stateTask(root, "lost").artifacts.intent, `${TASKS_REL}/20250303-0303-lost/intent.md`);
  assert.equal(tasksOf(root).filter((name) => name.endsWith("-lost")).length, 1, "no second folder in a new minute");
}));

test("the lead artifact digest of a stamped task is unaffected by a stray plain folder with a runtime directory", async () => {
  const { leadArtifactDigest } = await load(`${LIB}/loop-lead-artifacts.mjs`);
  const root = scratch();
  try {
    mkdirSync(join(root, TASKS_REL, "20261201-1015-lead"), { recursive: true });
    mkdirSync(join(root, TASKS_REL, "lead/runtime"), { recursive: true });
    writeFileSync(join(root, TASKS_REL, "20261201-1015-lead/intent.md"), "text");
    writeFileSync(join(root, TASKS_REL, "lead/intent.md"), "stray");
    const task = { artifacts: { intent: `${TASKS_REL}/20261201-1015-lead/intent.md` } };
    const digest = leadArtifactDigest({ root, taskId: "lead", task, name: "intent" });
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal(digest, execFileSync("sha256sum", [join(root, TASKS_REL, "20261201-1015-lead/intent.md")], { encoding: "utf8" }).split(" ")[0]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
