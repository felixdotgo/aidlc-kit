import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/task-runtime.mjs"));
const loadMigrate = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/task-runtime-migrate.mjs"));

const fixture = (): string => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-task-runtime-"));
  mkdirSync(join(root, ".agents", "data"), { recursive: true });
  return root;
};

test("runtime paths live under .agents/data/tasks/<id>/runtime and map every legacy location", async () => {
  const { taskRuntimeDir, taskRuntimePath, legacyTaskRuntimePath, TASK_RUNTIME_FILES, MIGRATED_TASK_RUNTIME_FILES, isTaskId } = await load();
  const root = fixture();
  try {
    assert.equal(taskRuntimeDir(root, "task-a"), join(root, ".agents/data/tasks/task-a/runtime"));
    assert.equal(taskRuntimePath(root, "task-a", "assignments.json"), join(root, ".agents/data/tasks/task-a/runtime/assignments.json"));
    assert.equal(legacyTaskRuntimePath(root, "task-a", "assignments.json"), join(root, ".agents/data/loop/assignments/task-a.json"));
    assert.equal(legacyTaskRuntimePath(root, "task-a", "assignments.lock"), join(root, ".agents/data/loop/assignments/task-a.lock"));
    assert.equal(legacyTaskRuntimePath(root, "task-a", "events.jsonl"), join(root, ".agents/data/loop/events/task-a.jsonl"));
    assert.equal(legacyTaskRuntimePath(root, "task-a", "events.jsonl.1"), join(root, ".agents/data/loop/events/task-a.jsonl.1"));
    assert.equal(legacyTaskRuntimePath(root, "task-a", "run.json"), join(root, ".agents/data/loop/task-a.json"));
    assert.equal(legacyTaskRuntimePath(root, "task-a", "intake.json"), join(root, ".agents/data/tasks/task-a/loop-intake.json"));
    assert.equal(legacyTaskRuntimePath(root, "task-a", "requirement.md"), join(root, ".agents/data/tasks/task-a/requirement.md"));
    assert.deepEqual(Object.keys(TASK_RUNTIME_FILES).sort(), ["assignments.json", "assignments.lock", "events.jsonl", "events.jsonl.1", "intake.json", "requirement.md", "run.json"]);
    assert.deepEqual([...MIGRATED_TASK_RUNTIME_FILES].sort(), ["assignments.json", "events.jsonl", "events.jsonl.1", "intake.json", "requirement.md", "run.json"], "locks are never migrated");
    for (const bad of ["../x", ".hidden", "a/b", "", "x".repeat(129), 42, null]) {
      assert.equal(isTaskId(bad), false);
      assert.throws(() => taskRuntimePath(root, bad, "run.json"), /Invalid task id/);
    }
    assert.throws(() => taskRuntimePath(root, "task-a", "other.json"), /Unknown task runtime file/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reads resolve to the runtime file only (legacy data is invisible until migrated) and refuse symlinked components", { skip: process.platform === "win32" }, async () => {
  const { resolveTaskRuntimeRead, taskRuntimePath, legacyTaskRuntimePath, ensureTaskRuntimeDir } = await load();
  const root = fixture();
  try {
    const current = taskRuntimePath(root, "t", "run.json"), legacy = legacyTaskRuntimePath(root, "t", "run.json");
    assert.equal(resolveTaskRuntimeRead(root, "t", "run.json"), current, "nothing exists: the current path (for a clean ENOENT)");
    mkdirSync(join(root, ".agents/data/loop"), { recursive: true });
    writeFileSync(legacy, "{}");
    assert.equal(resolveTaskRuntimeRead(root, "t", "run.json"), current, "a legacy-only file is not consulted");
    const dir = ensureTaskRuntimeDir(root, "t");
    assert.equal(dir, join(root, ".agents/data/tasks/t/runtime"));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    writeFileSync(current, "{}");
    assert.equal(resolveTaskRuntimeRead(root, "t", "run.json"), current, "the runtime file is read when it exists");
    // A symlinked runtime directory fails closed for reads and writes.
    rmSync(dir, { recursive: true });
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, dir);
    assert.throws(() => taskRuntimePath(root, "t", "run.json"), /symlink/);
    assert.throws(() => resolveTaskRuntimeRead(root, "t", "run.json"), /symlink/);
    assert.throws(() => ensureTaskRuntimeDir(root, "t"), /symlink/);
    rmSync(dir);
    // A planted legacy link is never consulted by reads.
    rmSync(legacy);
    symlinkSync(join(root, "missing"), legacy);
    mkdirSync(dir, { recursive: true });
    assert.equal(resolveTaskRuntimeRead(root, "t", "run.json"), current, "legacy locations are not read, so a link there is irrelevant");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("migration moves every legacy file once, skips existing destinations, never deletes, and reports dry runs", { skip: process.platform === "win32" }, async () => {
  const { migrateTaskRuntime, migrateAllTaskRuntime, legacyTaskRuntimeIds } = await loadMigrate();
  const { taskRuntimePath } = await load();
  const root = fixture();
  try {
    const data = join(root, ".agents/data");
    mkdirSync(join(data, "loop/assignments"), { recursive: true });
    mkdirSync(join(data, "loop/events"), { recursive: true });
    mkdirSync(join(data, "tasks/alpha"), { recursive: true });
    mkdirSync(join(data, "tasks/beta/runtime"), { recursive: true });
    writeFileSync(join(data, "loop/assignments/alpha.json"), "assignments");
    writeFileSync(join(data, "loop/assignments/alpha.lock"), "lock");
    writeFileSync(join(data, "loop/events/alpha.jsonl"), "events");
    writeFileSync(join(data, "loop/events/alpha.jsonl.1"), "rotated");
    writeFileSync(join(data, "loop/alpha.json"), "run");
    writeFileSync(join(data, "tasks/alpha/loop-intake.json"), "intake");
    writeFileSync(join(data, "tasks/alpha/requirement.md"), "requirement");
    writeFileSync(join(data, "tasks/alpha/intent.md"), "review artifact");
    // beta: a run record already under runtime/ and a legacy copy that must not overwrite it.
    writeFileSync(join(data, "loop/beta.json"), "old run");
    writeFileSync(join(data, "tasks/beta/runtime/run.json"), "new run");
    // Never task run records: lead checkpoint, obsolete gate receipt from earlier versions, dashboard/CLI records, the daemon lock and global sidecar.
    for (const name of ["alpha.supervisor.json", "alpha.gate-receipt.json", "ui.json", "cli.json", "daemon.lock", "ui-events.jsonl", "alpha.lease"]) writeFileSync(join(data, "loop", name), name);
    assert.deepEqual(legacyTaskRuntimeIds(root), ["alpha", "beta"]);

    const preview = migrateAllTaskRuntime(root, { dryRun: true });
    assert.equal(preview.dryRun, true);
    assert.deepEqual(preview.entries.map((entry: any) => [entry.taskId, entry.name, entry.action]), [
      ["alpha", "assignments.json", "would-move"], ["alpha", "events.jsonl", "would-move"], ["alpha", "events.jsonl.1", "would-move"], ["alpha", "run.json", "would-move"], ["alpha", "intake.json", "would-move"], ["alpha", "requirement.md", "would-move"],
      ["beta", "run.json", "skipped"],
    ]);
    assert.ok(existsSync(join(data, "loop/assignments/alpha.json")), "a dry run moves nothing");

    const result = migrateAllTaskRuntime(root);
    assert.equal(result.moved, 6);
    assert.equal(result.skipped, 1);
    assert.equal(result.entries.find((entry: any) => entry.taskId === "beta").reason, "destination already exists");
    assert.equal(readFileSync(taskRuntimePath(root, "alpha", "assignments.json"), "utf8"), "assignments");
    assert.equal(readFileSync(taskRuntimePath(root, "alpha", "events.jsonl"), "utf8"), "events");
    assert.equal(readFileSync(taskRuntimePath(root, "alpha", "events.jsonl.1"), "utf8"), "rotated");
    assert.equal(readFileSync(taskRuntimePath(root, "alpha", "run.json"), "utf8"), "run");
    assert.equal(readFileSync(taskRuntimePath(root, "alpha", "intake.json"), "utf8"), "intake");
    assert.equal(readFileSync(taskRuntimePath(root, "alpha", "requirement.md"), "utf8"), "requirement");
    assert.equal(readFileSync(join(data, "tasks/alpha/intent.md"), "utf8"), "review artifact", "review artifacts stay at the task root");
    assert.equal(readFileSync(join(data, "tasks/beta/runtime/run.json"), "utf8"), "new run");
    assert.ok(existsSync(join(data, "loop/beta.json")), "a skipped source is left for inspection");
    assert.ok(existsSync(join(data, "loop/assignments/alpha.lock")), "locks stay (they expire on their own)");
    for (const name of ["alpha.supervisor.json", "alpha.gate-receipt.json", "ui.json", "cli.json", "daemon.lock", "ui-events.jsonl", "alpha.lease"]) assert.ok(existsSync(join(data, "loop", name)), `${name} stays in the loop directory`);
    assert.equal(existsSync(join(data, "tasks/alpha.supervisor")), false);
    for (const gone of ["loop/assignments/alpha.json", "loop/events/alpha.jsonl", "loop/events/alpha.jsonl.1", "loop/alpha.json", "tasks/alpha/loop-intake.json", "tasks/alpha/requirement.md"]) assert.equal(existsSync(join(data, gone)), false, `${gone} moved`);

    // Idempotent: a second run finds nothing for alpha and still skips beta.
    const again = migrateAllTaskRuntime(root);
    assert.equal(again.moved, 0);
    assert.deepEqual(legacyTaskRuntimeIds(root), ["beta"]);
    assert.deepEqual(migrateTaskRuntime(root, "alpha"), []);

    // A symlinked legacy file is skipped, never followed.
    symlinkSync(join(root, "outside.json"), join(data, "loop/gamma.json"));
    const gamma = migrateTaskRuntime(root, "gamma");
    assert.equal(gamma[0].action, "skipped");
    assert.match(gamma[0].reason, /symlink/);
    assert.equal(existsSync(join(data, "tasks/gamma")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop-entry migrate-data and aidlc-kit loop migrate-data report and move; --dry-run previews", async () => {
  const { spawnSync } = await import("node:child_process");
  const { applyPlan, planInit } = await import("../../src/installer.js");
  const root = mkdtempSync(join(tmpdir(), "aidlc-migrate-cli-"));
  try {
    applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false }));
    const data = join(root, ".agents/data");
    mkdirSync(join(data, "loop/assignments"), { recursive: true });
    writeFileSync(join(data, "loop/assignments/task-a.json"), "{}");
    const entry = join(root, ".agents/aidlc/scripts/loop-entry.mjs");
    const preview = spawnSync(process.execPath, [entry, "migrate-data", root, "--dry-run", "--json"], { encoding: "utf8" });
    assert.equal(preview.status, 0, preview.stderr);
    const previewReport = JSON.parse(preview.stdout);
    assert.equal(previewReport.schemaVersion, 1);
    assert.equal(previewReport.dryRun, true);
    assert.deepEqual(previewReport.entries.map((item: any) => [item.taskId, item.name, item.action]), [["task-a", "assignments.json", "would-move"]]);
    assert.ok(existsSync(join(data, "loop/assignments/task-a.json")));
    const bad = spawnSync(process.execPath, [entry, "migrate-data", root, "--force"], { encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Unknown migrate-data option: --force/);
    const cli = resolve("dist/src/cli.js");
    const viaCli = spawnSync(process.execPath, [cli, "loop", "migrate-data", "--root", root], { encoding: "utf8" });
    assert.equal(viaCli.status, 0, viaCli.stderr);
    assert.match(viaCli.stdout, /moved: .*task-a\.json -> .*runtime\/assignments\.json/);
    assert.match(viaCli.stdout, /Moved 1 file\(s\), skipped 0\./);
    assert.equal(readFileSync(join(data, "tasks/task-a/runtime/assignments.json"), "utf8"), "{}");
    const nothing = spawnSync(process.execPath, [cli, "loop", "migrate-data", "--root", root], { encoding: "utf8" });
    assert.equal(nothing.status, 0, nothing.stderr);
    assert.match(nothing.stdout, /Nothing to migrate/);
    const badCli = spawnSync(process.execPath, [cli, "loop", "migrate-data", "--root", root, "--task-id", "x"], { encoding: "utf8" });
    assert.notEqual(badCli.status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("read-only commands (loop status, assignment show, context) migrate the one task they are asked about", async () => {
  const { spawnSync } = await import("node:child_process");
  const { applyPlan, planInit } = await import("../../src/installer.js");
  const root = mkdtempSync(join(tmpdir(), "aidlc-migrate-read-"));
  try {
    applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false, loop: { mode: "local", lead: { provider: "codex" }, workers: { w1: { provider: "codex" } } } }));
    const scripts = join(root, ".agents/aidlc/scripts");
    const run = (script: string, args: string[]) => spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: "utf8", cwd: root });
    const created = run("state.mjs", ["task", "create", "task-a", "--title", "Task A"]);
    assert.equal(created.status, 0, created.stderr);
    const data = join(root, ".agents/data");
    const dirA = readdirSync(join(data, "tasks")).find((name) => name.endsWith("-task-a")) ?? "task-a"; // the stamped folder task state records
    const runtime = (name: string) => join(data, `tasks/${dirA}/runtime`, name);
    const claim = JSON.stringify({ schemaVersion: 1, taskId: "task-a", assignments: [] });
    mkdirSync(join(data, "loop/assignments"), { recursive: true });
    mkdirSync(join(data, "tasks/task-a"), { recursive: true }); // pre-runtime layout: the plain folder
    writeFileSync(join(data, "loop/assignments/task-a.json"), claim);
    writeFileSync(join(data, "tasks/task-a/requirement.md"), "Legacy requirement text");
    writeFileSync(join(data, "loop/task-a.json"), JSON.stringify({ schemaVersion: 1, taskId: "task-a", runId: "run-1", agent: "codex", status: "gate", iteration: 0, stallTurns: 0, sessionId: null, limits: {}, updatedAt: new Date().toISOString(), pausedByLoop: false, stopReason: null, checkpoint: null, lastFingerprint: null }));

    const context = run("context.mjs", ["task-a", "--root", root]);
    assert.equal(context.status, 0, context.stderr);
    assert.equal(context.stderr, "");
    assert.match(context.stdout, /Legacy requirement text/);
    assert.equal(readFileSync(runtime("requirement.md"), "utf8"), "Legacy requirement text");
    assert.equal(existsSync(join(data, "tasks/task-a/requirement.md")), false);

    const show = run("assignment.mjs", ["show", "task-a", "--root", root]);
    assert.equal(show.status, 0, show.stderr);
    assert.equal(show.stderr, "");
    assert.equal(readFileSync(runtime("assignments.json"), "utf8"), claim);
    assert.equal(existsSync(join(data, "loop/assignments/task-a.json")), false);

    const status = run("loop-entry.mjs", ["status", "task-a", root]);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.stderr, "");
    assert.ok(existsSync(runtime("run.json")));
    assert.equal(existsSync(join(data, "loop/task-a.json")), false);

    // A second run changes nothing and stays quiet.
    const before = readFileSync(runtime("assignments.json"), "utf8");
    for (const [script, args] of [["context.mjs", ["task-a", "--root", root]], ["assignment.mjs", ["show", "task-a", "--root", root]], ["loop-entry.mjs", ["status", "task-a", root]]] as const) {
      const again = run(script, [...args]);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(again.stderr, "");
    }
    assert.equal(readFileSync(runtime("assignments.json"), "utf8"), before);

    // A refused migration (symlinked legacy file) warns on stderr, names the task and the fix, and still reads.
    assert.equal(run("state.mjs", ["task", "create", "task-b", "--title", "Task B"]).status, 0);
    writeFileSync(join(root, "outside.json"), "{}");
    symlinkSync(join(root, "outside.json"), join(data, "loop/task-b.json"));
    for (const [script, args] of [["context.mjs", ["task-b", "--root", root]], ["assignment.mjs", ["show", "task-b", "--root", root]], ["loop-entry.mjs", ["status", "task-b", root]]] as const) {
      const warned = run(script, [...args]);
      assert.equal(warned.status, 0, warned.stderr);
      assert.match(warned.stderr, /warning: older data of task task-b could not be moved .*loop-entry\.mjs migrate-data --dry-run --json/);
      assert.equal(warned.stderr.trim().split("\n").length, 1);
      assert.doesNotMatch(warned.stdout, /warning/);
    }

    // Unknown or invalid tasks behave as before and create nothing.
    const tasksBefore = readdirSync(join(data, "tasks")).sort();
    const unknown = run("context.mjs", ["task-zzz", "--root", root]);
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr, /Unknown task: task-zzz/);
    const unknownShow = run("assignment.mjs", ["show", "task-zzz", "--root", root]);
    assert.equal(unknownShow.stderr.includes("warning"), false);
    const invalidShow = run("assignment.mjs", ["show", "../bad", "--root", root]);
    assert.notEqual(invalidShow.status, 0);
    assert.equal(invalidShow.stderr.includes("warning"), false);
    const invalidStatus = run("loop-entry.mjs", ["status", "bad id", root]);
    assert.notEqual(invalidStatus.status, 0);
    assert.deepEqual(readdirSync(join(data, "tasks")).sort(), tasksBefore);
    assert.equal(existsSync(join(data, "tasks/task-zzz")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("read-only migration stays silent when the runtime copy exists or a refused path holds nothing", async () => {
  const { spawnSync } = await import("node:child_process");
  const { applyPlan, planInit } = await import("../../src/installer.js");
  const root = mkdtempSync(join(tmpdir(), "aidlc-migrate-quiet-"));
  try {
    applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false }));
    const scripts = join(root, ".agents/aidlc/scripts");
    const run = (script: string, args: string[]) => spawnSync(process.execPath, [join(scripts, script), ...args], { encoding: "utf8", cwd: root });
    assert.equal(run("state.mjs", ["task", "create", "task-a", "--title", "Task A"]).status, 0);
    const data = join(root, ".agents/data");
    const dirA = readdirSync(join(data, "tasks")).find((name) => name.endsWith("-task-a")) ?? "task-a"; // the stamped folder task state records
    const reads = [["context.mjs", ["task-a", "--root", root]], ["assignment.mjs", ["show", "task-a", "--root", root]]] as const;

    // Both the older file and the runtime copy exist: readers use the runtime copy, so every read is silent.
    mkdirSync(join(data, `tasks/${dirA}/runtime`), { recursive: true });
    mkdirSync(join(data, "tasks/task-a"), { recursive: true }); // pre-runtime layout: the plain folder
    writeFileSync(join(data, "tasks/task-a/requirement.md"), "old");
    writeFileSync(join(data, `tasks/${dirA}/runtime/requirement.md`), "current");
    for (let round = 0; round < 2; round += 1) for (const [script, args] of reads) {
      const result = run(script, [...args]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
    }
    assert.equal(readFileSync(join(data, "tasks/task-a/requirement.md"), "utf8"), "old");

    // A symlinked .agents/data/loop with nothing to migrate is silent.
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(data, "loop"));
    for (const [script, args] of reads) {
      const result = run(script, [...args]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
