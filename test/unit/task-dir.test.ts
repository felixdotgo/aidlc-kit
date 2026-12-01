/**
 * Task directories: a task created locally gets `.agents/data/tasks/<YYYYMMDD-HHmm>-<task-id>/` (local time of its `createdAt`),
 * older tasks keep `<task-id>/`, and every path built from a task id leads to the one directory the task has.
 * Nothing here reads the wall clock for an expectation or depends on the machine's time zone: stamps are checked for fixed
 * instants in explicit zones (a child process with `TZ`), and the CLI children run in `Asia/Kolkata` (UTC+05:30, no DST).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  renameSync,
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync, utimesSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { applyPlan, planInit } from "../../src/installer.js";
import { createLocalAuthority } from "../../src/ui/authority-local.js";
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
  assert.throws(() => createTask(state, { id: "x", title: "X", dirName: "20261201-1015-x" }), /is ambiguous with task 20261201-1015-x/);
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

// --- The plain folder holds a file that is not the task's: a blocking diagnostic, never a move ------------------------

const INCOMPLETE_INTENT = INTENT.replace("## 🎯 Scope\nx\n", "");
const gateG0 = (run: Project["run"], id: string) => run("gate-check.mjs", [id, "--gate", "G0_confirm"]);
const plainPath = (root: string, id: string, file = "intent.md"): string => join(root, TASKS_REL, id, file);
const plainRel = (id: string, file = "intent.md"): string => `${TASKS_REL}/${id}/${file}`;
const setMtime = (path: string, secondsAgo: number): void => {
  const when = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(path, when, when);
};
const createTask = (run: Project["run"], id: string): void => {
  assert.equal(run("state.mjs", ["task", "create", id, "--title", "Inbox"]).status, 0);
};
const WORKPLAN_FILE = "workplan.md";
const misplacedInstruction = (id: string, recorded: string, file = "intent.md"): string => file === WORKPLAN_FILE
  ? `${recorded} is generated by the workflow; delete ${plainRel(id, file)}`
  : `put the text you intend in ${recorded}, then delete ${plainRel(id, file)}`;
const misplacedLine = (id: string, recorded: string, file = "intent.md"): string =>
  `ERROR ARTIFACT_MISPLACED: ${plainRel(id, file)} is not this task's file; ${misplacedInstruction(id, recorded, file)}`;
const outputLines = (result: { stdout: string; stderr: string }): string[] => `${result.stdout}\n${result.stderr}`.split("\n").map((line) => line.trim());

/** Every entry under the tasks directory with its bytes (files) or kind, so a before/after comparison catches any move, write or delete. */
const snapshot = (root: string, rel = TASKS_REL): string[] => readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
  const path = `${rel}/${entry.name}`;
  if (entry.isDirectory()) return [`${path}/`, ...snapshot(root, path)];
  if (entry.isSymbolicLink()) return [`${path} -> ${readlinkSync(join(root, path))}`];
  if (entry.isFile()) return [`${path}: ${readFileSync(join(root, path), "utf8")}`];
  return [`${path} (special)`];
});

test("an intent at the plain path blocks the gate check with an instruction and moves nothing; following it passes", withProject(async ({ root, run }) => {
  createTask(run, "mis-a");
  createTask(run, "mis-b");
  const recorded = stateTask(root, "mis-a").artifacts.intent;
  mkdirSync(join(root, TASKS_REL, "mis-a"));
  writeFileSync(plainPath(root, "mis-a"), INTENT);
  const before = snapshot(root);

  const failed = gateG0(run, "mis-a");
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  const lines = outputLines(failed);
  const at = lines.indexOf(misplacedLine("mis-a", recorded));
  assert.ok(at >= 0, failed.stdout);
  assert.equal(lines[at + 1], `ERROR ARTIFACT_MISSING: ${recorded} does not exist`, "the existing wording follows the instruction");
  assert.deepEqual(snapshot(root), before, "nothing moved, was written or deleted");

  writeFileSync(join(root, recorded), INTENT);
  rmSync(plainPath(root, "mis-a"));
  rmdirSync(join(root, TASKS_REL, "mis-a"));
  writeFileSync(join(root, stateTask(root, "mis-b").artifacts.intent), INTENT);
  const passed = gateG0(run, "mis-a");
  const clean = gateG0(run, "mis-b");
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.equal(passed.stdout.replaceAll("mis-a", "ID"), clean.stdout.replaceAll("mis-b", "ID"), "identical to a run that never had a twin");
}));

test("a revision written to the plain path while the task waits at the gate blocks the view and the approval", withProject(async ({ root, run }) => {
  createTask(run, "mis-c");
  const recorded = stateTask(root, "mis-c").artifacts.intent;
  writeFileSync(join(root, recorded), INTENT);
  assert.equal(gateG0(run, "mis-c").status, 0);
  const waiting = run("state.mjs", ["task", "status", "mis-c", "--status", "blocked_on_user"]);
  assert.equal(waiting.status, 0, waiting.stdout + waiting.stderr);

  mkdirSync(join(root, TASKS_REL, "mis-c"));
  writeFileSync(plainPath(root, "mis-c"), `${INTENT}\nRevised.\n`);
  const before = snapshot(root);
  const view = run("gate-view.mjs", ["mis-c"]);
  assert.notEqual(view.status, 0, view.stdout);
  assert.ok(`${view.stdout}${view.stderr}`.includes(`${plainRel("mis-c")} is not this task's file; ${misplacedInstruction("mis-c", recorded)}`), view.stdout + view.stderr);
  const approved = run("state.mjs", ["gate", "approve", "mis-c", "--gate", "G0_confirm", "--source", "ok"]);
  assert.notEqual(approved.status, 0, approved.stdout);
  assert.match(approved.stderr + approved.stdout, /mis-c\/intent\.md is not this task's file/);
  assert.equal(stateTask(root, "mis-c").gate, "G0_confirm", "the task did not advance");
  assert.equal(stateTask(root, "mis-c").phase, "clarify");
  assert.deepEqual(snapshot(root), before);
  assert.equal(readFileSync(join(root, recorded), "utf8"), INTENT, "the recorded file is unchanged");
}));

test("marking the task as waiting for the user is refused while a plain twin exists", withProject(async ({ root, run }) => {
  createTask(run, "mis-d");
  writeFileSync(join(root, stateTask(root, "mis-d").artifacts.intent), INTENT);
  mkdirSync(join(root, TASKS_REL, "mis-d"));
  writeFileSync(plainPath(root, "mis-d"), INTENT);
  const refused = run("state.mjs", ["task", "status", "mis-d", "--status", "blocked_on_user"]);
  assert.notEqual(refused.status, 0, refused.stdout);
  assert.match(refused.stderr + refused.stdout, /mis-d\/intent\.md is not this task's file/);
  assert.notEqual(stateTask(root, "mis-d").status, "blocked_on_user");
}));

test("the error does not depend on mtimes: an older twin and a twin with a preserved old mtime both block", withProject(async ({ root, run }) => {
  createTask(run, "mis-e");
  const recorded = stateTask(root, "mis-e").artifacts.intent;
  writeFileSync(join(root, recorded), INTENT);
  mkdirSync(join(root, TASKS_REL, "mis-e"));
  writeFileSync(plainPath(root, "mis-e"), "older");
  setMtime(plainPath(root, "mis-e"), 600);
  setMtime(join(root, recorded), 10);
  const older = gateG0(run, "mis-e");
  assert.equal(older.status, 1, older.stdout);
  assert.ok(outputLines(older).includes(misplacedLine("mis-e", recorded)), older.stdout);
  assert.ok(!older.stdout.includes("ARTIFACT_MISSING"), "the recorded file exists: only the instruction is reported");

  setMtime(join(root, recorded), 900);
  setMtime(plainPath(root, "mis-e"), 600);
  const newer = gateG0(run, "mis-e");
  assert.equal(newer.status, 1);
  assert.ok(outputLines(newer).includes(misplacedLine("mis-e", recorded)));
  assert.equal(readFileSync(plainPath(root, "mis-e"), "utf8"), "older");
}));

test("a plain workplan.md twin blocks as well, and each of the three artifact names is checked", withProject(async ({ root, run }) => {
  createTask(run, "mis-f");
  const artifacts = stateTask(root, "mis-f").artifacts;
  mkdirSync(join(root, TASKS_REL, "mis-f"));
  writeFileSync(plainPath(root, "mis-f", "workplan.md"), "plan");
  writeFileSync(join(root, artifacts.intent), INTENT);
  assert.equal(gateG0(run, "mis-f").status, 0, "the confirmation gate checks the intent only");
  editState(root, (state) => Object.assign(state.tasks["mis-f"], { phase: "plan", gate: "G1_review" }));
  const checked = run("gate-check.mjs", ["mis-f", "--gate", "G1_review"]);
  assert.equal(checked.status, 1, checked.stdout + checked.stderr);
  assert.ok(outputLines(checked).includes(misplacedLine("mis-f", artifacts.workplan, "workplan.md")), checked.stdout);
  assert.equal(checked.stdout.match(/ARTIFACT_MISPLACED/g)?.length, 1, "one line per misplaced artifact");
  writeFileSync(plainPath(root, "mis-f", "intent.md"), "i");
  writeFileSync(plainPath(root, "mis-f", "design.md"), "d");
  assert.equal(run("gate-check.mjs", ["mis-f", "--gate", "G1_review"]).stdout.match(/ARTIFACT_MISPLACED/g)?.length, 3);
}));

test("a symlinked plain folder, and a symlink, directory or FIFO twin, are ignored and never followed", withProject(async ({ root, run }) => {
  createTask(run, "mis-g");
  const recorded = stateTask(root, "mis-g").artifacts.intent;
  writeFileSync(join(root, recorded), INTENT);
  const outside = scratch();
  try {
    writeFileSync(join(outside, "intent.md"), "outside");
    symlinkSync(outside, join(root, TASKS_REL, "mis-g"));
    assert.equal(gateG0(run, "mis-g").status, 0, "a symlinked plain folder is ignored");
    rmSync(join(root, TASKS_REL, "mis-g"));

    mkdirSync(join(root, TASKS_REL, "mis-g"));
    symlinkSync(join(outside, "intent.md"), plainPath(root, "mis-g"));
    assert.equal(gateG0(run, "mis-g").status, 0, "a symlink twin is ignored");
    rmSync(plainPath(root, "mis-g"));

    mkdirSync(plainPath(root, "mis-g"));
    assert.equal(gateG0(run, "mis-g").status, 0, "a directory twin is ignored");
    rmdirSync(plainPath(root, "mis-g"));

    execFileSync("mkfifo", [plainPath(root, "mis-g")]);
    const fifo = gateG0(run, "mis-g");
    assert.equal(fifo.status, 0, "a FIFO twin is ignored (and never opened)");
    assert.ok(!fifo.stdout.includes("ARTIFACT_MISPLACED"));
    assert.deepEqual(readdirSync(outside), ["intent.md"]);
    assert.equal(readFileSync(join(outside, "intent.md"), "utf8"), "outside");
  } finally { rmSync(outside, { recursive: true, force: true }); }
}));

test("a stray plain folder with only other files never blocks, never gets runtime files and keeps its own files", withProject(async ({ root, run }) => {
  createTask(run, "inbox-c");
  const dir = stateTask(root, "inbox-c").artifacts.intent.split("/")[3];
  mkdirSync(join(root, TASKS_REL, "inbox-c/runtime"), { recursive: true });
  writeFileSync(plainPath(root, "inbox-c", "notes.txt"), "keep");
  writeFileSync(join(root, stateTask(root, "inbox-c").artifacts.intent), INTENT);
  assert.equal(gateG0(run, "inbox-c").status, 0, "only the three artifact names count");
  rmdirSync(join(root, TASKS_REL, "inbox-c/runtime"));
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

test("an old-style task (plain recorded folder) is checked exactly as before", withProject(async ({ root, run }) => {
  const id = "plain-old";
  mkdirSync(join(root, TASKS_REL, id), { recursive: true });
  const names = ["intent", "design", "workplan"];
  editState(root, (state) => {
    state.tasks[id] = {
      id, title: "Old", type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—",
      artifacts: Object.fromEntries(names.map((name) => [name, `${TASKS_REL}/${id}/${name}.md`])),
      decisions: [], tasks: [], evidence: [], createdAt: "2026-01-02T03:04:05.000Z", updatedAt: "2026-01-02T03:04:05.000Z",
    };
  });
  const missing = gateG0(run, id);
  assert.equal(missing.status, 1);
  assert.ok(missing.stdout.includes(`ERROR ARTIFACT_MISSING: ${TASKS_REL}/${id}/intent.md does not exist`));
  assert.ok(!missing.stdout.includes("ARTIFACT_MISPLACED"));
  writeFileSync(plainPath(root, id), INTENT);
  assert.equal(gateG0(run, id).status, 0);
  assert.deepEqual(tasksOf(root), [id]);
}));

test("a recorded folder replaced by a symlink is reported unsafe after the instruction and nothing is written through it", withProject(async ({ root, run }) => {
  createTask(run, "inbox-d");
  const recorded = stateTask(root, "inbox-d").artifacts.intent;
  const dir = recorded.split("/")[3];
  const outside = scratch();
  try {
    rmSync(join(root, TASKS_REL, dir), { recursive: true, force: true });
    symlinkSync(outside, join(root, TASKS_REL, dir));
    mkdirSync(join(root, TASKS_REL, "inbox-d"));
    writeFileSync(plainPath(root, "inbox-d"), INTENT);

    const checked = gateG0(run, "inbox-d");
    assert.equal(checked.status, 1, checked.stdout + checked.stderr);
    assert.match(checked.stdout, /ERROR ARTIFACT_UNSAFE/);
    assert.ok(outputLines(checked).includes(misplacedLine("inbox-d", recorded)));
    assert.deepEqual(readdirSync(outside), [], "nothing was written through the symlink");
    assert.equal(readFileSync(plainPath(root, "inbox-d"), "utf8"), INTENT, "the plain file is still in place");
  } finally { rmSync(outside, { recursive: true, force: true }); }
}));

test("the dashboard reads of a gate and an artifact never change the filesystem, even with a twin present", withProject(async ({ root, run }) => {
  createTask(run, "mis-h");
  const recorded = stateTask(root, "mis-h").artifacts.intent;
  writeFileSync(join(root, recorded), INTENT);
  mkdirSync(join(root, TASKS_REL, "mis-h"));
  writeFileSync(plainPath(root, "mis-h"), "twin");
  const before = snapshot(root);
  const served = artifactPayload(root, "mis-h", "intent");
  assert.equal(served.ok, true);
  assert.equal(served.content, INTENT, "the recorded file is served, not the twin");
  const authority = createLocalAuthority(root);
  const state = await authority.readState(0);
  const task = authority.readTask("mis-h", state);
  assert.ok(task);
  await assert.rejects(authority.gate(task, state, 0), /mis-h\/intent\.md is not this task's file/);
  assert.deepEqual(snapshot(root), before);
}));

// --- Ambiguous ids ---------------------------------------------------------------------------------------------

const withTask = (state: any, id: string, dir: string, archived = false): void => {
  const names = ["intent", "design", "workplan"];
  (archived ? state.archive : state.tasks)[id] = { id, artifacts: Object.fromEntries(names.map((name) => [name, `${TASKS_REL}/${dir}/${name}.md`])) };
};
const AMBIGUOUS = (id: string, other: string, dir: string): string => `Task id ${id} is ambiguous with task ${other} (folder ${dir}); choose another id`;

test("an id that is another task's recorded folder name, or looks like its stamped folder, is rejected at create", async () => {
  const { createTask: create } = await mutations();
  const state = emptyState();
  withTask(state, "foo", "20260101-0101-foo");
  assert.throws(() => create(state, { id: "20260101-0101-foo", title: "T" }), { message: AMBIGUOUS("20260101-0101-foo", "foo", "20260101-0101-foo") });
  assert.throws(() => create(state, { id: "20990101-0101-foo", title: "T" }), { message: AMBIGUOUS("20990101-0101-foo", "foo", "20260101-0101-foo") });
  withTask(state, "20200101-0000-bar", "20200101-0000-bar");
  assert.throws(() => create(state, { id: "bar", title: "T" }), { message: AMBIGUOUS("bar", "20200101-0000-bar", "20200101-0000-bar") });
  assert.equal(create(state, { id: "baz", title: "T" }).task.id, "baz", "an unrelated id still works beside a stamp-shaped old id");
  assert.equal(create(state, { id: "foo-2", title: "T" }).task.id, "foo-2");
});

test("the same rules hold against an archived task", async () => {
  const { createTask: create } = await mutations();
  const state = emptyState();
  withTask(state, "gone", "20260101-0101-gone", true);
  assert.throws(() => create(state, { id: "20260101-0101-gone", title: "T" }), { message: AMBIGUOUS("20260101-0101-gone", "gone", "20260101-0101-gone") });
  assert.throws(() => create(state, { id: "20990101-0101-gone", title: "T" }), /is ambiguous with task gone/);
  assert.throws(() => create(state, { id: "gone", title: "T" }), /Task already exists: gone/);
  withTask(state, "20200101-0000-old", "20200101-0000-old", true);
  assert.throws(() => create(state, { id: "old", title: "T" }), /is ambiguous with task 20200101-0000-old/);
});

test("a task whose recorded folder is another task's id is rejected, and a folder on disk recorded by another task counts", async () => {
  const { createTask: create } = await mutations();
  const state = emptyState();
  withTask(state, "owner", "shared");
  assert.throws(() => create(state, { id: "shared", title: "T" }), { message: AMBIGUOUS("shared", "owner", "shared") });
  const root = scratch();
  try {
    mkdirSync(join(root, TASKS_REL, "20260101-0101-disk"), { recursive: true });
    const disk = emptyState();
    withTask(disk, "someone", "20260101-0101-disk");
    assert.throws(() => create(disk, { id: "disk", title: "T", root }), { message: AMBIGUOUS("disk", "someone", "20260101-0101-disk") });
    const other = create(structuredClone(disk), { id: "20990101-0101-disk", title: "T", root }).task;
    assert.equal(other.id, "20990101-0101-disk", "a different stamp-shaped id with the same slug cannot be taken for that folder");
    mkdirSync(join(root, TASKS_REL, "20260101-0101-free"), { recursive: true });
    assert.equal(create(disk, { id: "free", title: "T", root }).task.id, "free", "an unrecorded leftover folder is not ambiguous");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the CLI rejects an ambiguous id with the exact message and leaves state alone", withProject(async ({ root, run }) => {
  createTask(run, "amb");
  const dir = stateTask(root, "amb").artifacts.intent.split("/")[3];
  const rejected = run("state.mjs", ["task", "create", dir, "--title", "Clash"]);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr + rejected.stdout, new RegExp(AMBIGUOUS(dir, "amb", dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(stateTask(root, dir), undefined);
  assert.equal(run("state.mjs", ["task", "create", "amb2", "--title", "Fine"]).status, 0);
}));

test("the coordination service copy still creates plain folders for ordinary ids", async () => {
  const { createTask: create } = await load(`${SERVICE_CORE}/mutations.mjs`);
  assert.equal(create(emptyState(), { id: "svc-task", title: "Service" }).task.artifacts.intent, `${TASKS_REL}/svc-task/intent.md`);
});

test("a stamp-shaped old id keeps its own plain folder; its stripped id is rejected for a new task and another id works", withProject(async ({ root, run }) => {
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
  const rejected = run("state.mjs", ["task", "create", "x", "--title", "X"]);
  assert.notEqual(rejected.status, 0, "x is the stamp-stripped form of the old id");
  assert.match(rejected.stderr + rejected.stdout, /Task id x is ambiguous with task 20200101-0000-x \(folder 20200101-0000-x\); choose another id/);
  createTask(run, "y");
  const created = stateTask(root, "y").artifacts.intent.split("/")[3];
  assert.notEqual(created, oldId, "the new task gets a folder of its own");
  assert.ok(created.endsWith("-y") && created !== "y");
  assert.equal(resolveTaskDirName(root, "y"), created);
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

test("a second stamped folder an agent made for the task blocks the gate with the way out, and never captures a lookup silently", withProject(
  async ({ root, run }) => {
    createTask(run, "ws");
    const recorded = stateTask(root, "ws").artifacts.intent;
    const recordedDir = recorded.split("/")[3];
    const wrong = "20991231-2359-ws";
    mkdirSync(join(root, TASKS_REL, wrong), { recursive: true });
    writeFileSync(join(root, TASKS_REL, wrong, "intent.md"), INTENT);
    const expected = `ERROR ARTIFACT_MISPLACED: ${TASKS_REL}/${wrong} is a second folder for this task; `
      + `move what you need into ${TASKS_REL}/${recordedDir}, then delete it`;
    const blocked = run("gate-check.mjs", ["ws", "--gate", "G0_confirm"]);
    assert.equal(blocked.status, 1);
    assert.ok(outputLines(blocked).includes(expected), blocked.stdout);

    renameSync(join(root, TASKS_REL, wrong, "intent.md"), join(root, recorded));
    assert.equal(run("gate-check.mjs", ["ws", "--gate", "G0_confirm"]).status, 1, "the empty second folder still wins lookups, so it still blocks");
    rmSync(join(root, TASKS_REL, wrong), { recursive: true });
    const passed = run("gate-check.mjs", ["ws", "--gate", "G0_confirm"]);
    assert.equal(passed.status, 0, passed.stdout);
    assert.deepEqual(tasksOf(root), [recordedDir]);
  }
));

test("a stamp-shaped id from before the stamp does not make a later id with the same slug ambiguous", async () => {
  const { ambiguousTaskId } = await mutations();
  const root = scratch();
  try {
    mkdirSync(join(root, TASKS_REL, "20261201-0001-fix"), { recursive: true });
    const old = { id: "20261201-0001-fix", artifacts: { intent: `${TASKS_REL}/20261201-0001-fix/intent.md` } };
    const state = { ...emptyState(), tasks: { [old.id]: old } };
    assert.equal(ambiguousTaskId(state, "20261202-0001-fix", root), undefined);
    assert.equal(ambiguousTaskId(state, "fix", root)?.id, old.id, "the plain slug is still ambiguous with it");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
