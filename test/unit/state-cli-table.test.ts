/** The lifecycle CLI's option table, stdin options, error codes and the `gate present` command. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repoPath } from "./guard-support.js";

const SCRIPTS = repoPath("assets/aidlc/scripts");
const TASK_ID = "demo";
const ENV_PREFIX_TO_DROP = "AIDLC_";
const INTENT = "# Intent\n\n## 📋 Problem\nx\n## 🗺️ Affected areas\nx\n## 💭 Assumptions\nx\n## ❓ Open questions\nnone\n## 🎯 Scope\nx\n";

/** The option names `state.mjs` accepted when the list was written by hand (before it was derived from the command table). */
const HAND_WRITTEN_VALUE_OPTIONS = [
  "--root", "--status", "--limit", "--cursor", "--query", "--title", "--type", "--language", "--risk", "--area", "--mode", "--reason", "--source",
  "--to", "--kind", "--successor", "--label", "--resolution", "--result", "--gate", "--detail", "--summary", "--prevention", "--example",
  "--promotion", "--guidance", "--phase", "--priority", "--source-task", "--source-lesson", "--approved-by", "--switch-from", "--feature",
  "--depends-on", "--branch", "--owns", "--requires", "--base-commit", "--final-commit"
];
const HAND_WRITTEN_BOOLEAN_OPTIONS = ["--include-archive", "--small", "--standard"];

interface CliResult { status: number | null; stdout: string; stderr: string }
type Cli = (script: string, args: string[], input?: string) => CliResult;

const withProject = (body: (cli: Cli, root: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-cli-table-"));
  mkdirSync(join(root, ".agents/data/tasks", TASK_ID), { recursive: true });
  writeFileSync(join(root, ".agents/data/tasks", TASK_ID, "intent.md"), INTENT);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith(ENV_PREFIX_TO_DROP)));
  try {
    body((script, args, input) => {
      const result = spawnSync(process.execPath, [join(SCRIPTS, script), ...args, "--root", root], { cwd: root, encoding: "utf8", env, input: input ?? "" });
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    }, root);
  } finally { rmSync(root, { recursive: true, force: true }); }
};

const errorOf = (result: CliResult): { message: string; code?: string } => JSON.parse(result.stderr).error;
const taskOf = (cli: Cli): any => JSON.parse(cli("state.mjs", ["task", "show", TASK_ID]).stdout).result;

test("the global option list is the union of the command schemas and equals the hand-written one", async () => {
  const { commandOptionNames, commands } = await import(pathToFileURL(join(SCRIPTS, "lib/state-commands.mjs")).href) as {
    commandOptionNames: (table?: Record<string, unknown>) => { valueOptions: string[]; booleanOptions: string[] };
    commands: Record<string, { schema: { valueOptions?: string[]; booleanOptions?: string[] } }>;
  };
  const names = commandOptionNames();
  assert.deepEqual([...names.valueOptions].sort(), [...HAND_WRITTEN_VALUE_OPTIONS].sort(), "no option was added or removed, so every parse error reads as before");
  assert.deepEqual([...names.booleanOptions].sort(), [...HAND_WRITTEN_BOOLEAN_OPTIONS].sort());
  const extended = commandOptionNames({ ...commands, "x y": { schema: { valueOptions: ["--brand-new"], booleanOptions: ["--flag-new"] } } });
  assert.ok(extended.valueOptions.includes("--brand-new") && extended.booleanOptions.includes("--flag-new"), "declaring an option in a schema is enough");
});

test("gate present checks, sets the wait and prints exactly what gate-view prints", () => {
  withProject((cli) => {
    assert.equal(cli("state.mjs", ["task", "create", TASK_ID, "--title", "Demo"]).status, 0);
    const presented = cli("state.mjs", ["gate", "present", TASK_ID]);
    assert.equal(presented.status, 0, presented.stderr);
    assert.equal(taskOf(cli).status, "blocked_on_user");
    const viewed = cli("gate-view.mjs", [TASK_ID]);
    assert.equal(viewed.status, 0, viewed.stderr);
    assert.equal(presented.stdout, viewed.stdout);
    assert.equal(cli("state.mjs", ["gate", "present", TASK_ID]).stdout, viewed.stdout, "presenting again is idempotent");
    assert.equal(presented.stderr, "", "no warning when the artifact refresh worked");
    assert.equal(errorOf(cli("state.mjs", ["task", "show", TASK_ID, "--format", "json"])).message, "Unknown option: --format", "an option of another script is still unknown here");
  });
});

test("gate present fails like task status when the gate is not ready, with a code added", () => {
  withProject((cli, root) => {
    assert.equal(cli("state.mjs", ["task", "create", TASK_ID, "--title", "Demo"]).status, 0);
    rmSync(join(root, ".agents/data/tasks", TASK_ID, "intent.md"));
    const viaStatus = cli("state.mjs", ["task", "status", TASK_ID, "--status", "blocked_on_user"]);
    const viaPresent = cli("state.mjs", ["gate", "present", TASK_ID]);
    assert.equal(viaPresent.status, 1);
    assert.equal(viaPresent.stdout, "");
    assert.equal(errorOf(viaPresent).message, errorOf(viaStatus).message);
    assert.equal(errorOf(viaPresent).code, "GATE_NOT_READY");
    assert.equal(errorOf(viaStatus).code, undefined, "existing errors keep their exact shape");
    assert.equal(taskOf(cli).status, "active", "a failed presentation changes nothing");

    const unknown = cli("state.mjs", ["gate", "present", "missing"]);
    assert.deepEqual(errorOf(unknown), { message: "Unknown active task: missing", code: "UNKNOWN_TASK" });
    // An error raised by Node itself carries its own `code` (here ENOENT); it must not leak into the output.
    const nodeError = cli("context.mjs", [TASK_ID, "--phase", "clarify"]);
    assert.notEqual(nodeError.status, 0);
    assert.match(errorOf(nodeError).message, /ENOENT/);
    assert.equal(errorOf(nodeError).code, undefined);
  });
});

test("--source-stdin and --reason-stdin supply the option from standard input", () => {
  withProject((cli) => {
    assert.equal(cli("state.mjs", ["task", "create", TASK_ID, "--title", "Demo"]).status, 0);
    assert.equal(cli("state.mjs", ["gate", "present", TASK_ID]).status, 0);

    const feedback = cli("state.mjs", ["task", "status", TASK_ID, "--status", "active", "--mode", "audited", "--source", "user", "--reason-stdin"], "please add `x; rm -rf /` to scope\n");
    assert.equal(feedback.status, 0, feedback.stderr);
    assert.match(taskOf(cli).evidence.at(-1).detail, /please add `x; rm -rf \/` to scope$/);

    assert.equal(cli("state.mjs", ["gate", "present", TASK_ID]).status, 0);
    const approved = cli("state.mjs", ["gate", "approve", TASK_ID, "--gate", "G0_confirm", "--source-stdin"], "ok, duyệt nhé\n");
    assert.equal(approved.status, 0, approved.stderr);
    const approval = taskOf(cli).evidence.find((entry: any) => entry.kind === "approval");
    assert.equal(approval.source, "ok, duyệt nhé", "one trailing newline is removed, the text is otherwise unchanged");
  });
});

test("stdin options are rejected where they make no sense, with the existing messages", () => {
  withProject((cli) => {
    assert.equal(cli("state.mjs", ["task", "create", TASK_ID, "--title", "Demo"]).status, 0);
    assert.equal(cli("state.mjs", ["gate", "present", TASK_ID]).status, 0);
    const approve = ["gate", "approve", TASK_ID, "--gate", "G0_confirm"];
    assert.equal(errorOf(cli("state.mjs", [...approve, "--source-stdin"], "")).message, "--source requires a value");
    assert.equal(errorOf(cli("state.mjs", [...approve, "--source", "a", "--source-stdin"], "b")).message, "Duplicate option: --source (also given as --source-stdin)");
    assert.equal(errorOf(cli("state.mjs", [...approve, "--reason-stdin"], "x")).message, "--reason-stdin is not valid for this command");
    assert.equal(errorOf(cli("state.mjs", ["task", "list", "--source-stdin"], "x")).message, "--source-stdin is not valid for this command");
    const both = cli("state.mjs", ["task", "status", TASK_ID, "--status", "active", "--mode", "audited", "--source-stdin", "--reason-stdin"], "x");
    assert.equal(errorOf(both).code, "STDIN_OPTION_CONFLICT");
    assert.equal(taskOf(cli).status, "blocked_on_user", "nothing was changed by the rejected commands");
    assert.match(errorOf(cli("state.mjs", approve)).message, /--source is required$/, "the option is still required when no stdin flag is given");
  });
});

test("assignment claim from a directory that is not a project says so and creates nothing", async () => {
  const { existsSync, readdirSync } = await import("node:fs");
  const notProject = mkdtempSync(join(tmpdir(), "aidlc-not-a-project-"));
  const nested = join(notProject, "nested");
  mkdirSync(join(nested, ".agents"), { recursive: true }); // a directory with its own .agents but no installed workflow
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith(ENV_PREFIX_TO_DROP)));
  try {
    for (const action of ["claim", "reconcile"]) for (const root of [notProject, join(notProject, "missing"), nested]) {
      const args = action === "claim" ? ["claim", TASK_ID, "A", "--worker", "w1", "--paths", "src/a"] : ["reconcile", TASK_ID];
      const result = spawnSync(process.execPath, [join(SCRIPTS, "assignment.mjs"), ...args, "--root", root], { cwd: notProject, encoding: "utf8", env });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Not an AI-DLC project root \(no \.agents\/aidlc\): .*; run from the project root or pass --root/);
      assert.doesNotMatch(result.stderr, /Unknown canonical task/);
    }
    assert.deepEqual(readdirSync(notProject), ["nested"], "nothing is created in a directory that is not a project");
    assert.deepEqual(readdirSync(join(nested, ".agents")), [], "no state directory appears under a foreign .agents");
    assert.equal(existsSync(join(notProject, "missing")), false);
  } finally { rmSync(notProject, { recursive: true, force: true }); }
});

test("gate present gives the gate code only to the gate's own refusal, never to a programming error", async () => {
  const { saveState } = await import(pathToFileURL(join(SCRIPTS, "lib/store.mjs")).href) as { saveState: (root: string, state: unknown) => unknown };
  withProject((cli, root) => {
    assert.equal(cli("state.mjs", ["task", "create", TASK_ID, "--title", "Demo"]).status, 0);
    const state = { schemaVersion: 4, archive: {}, tasks: { [TASK_ID]: { ...taskOf(cli), title: 123 } } };
    saveState(root, state); // loosely typed state, as a hand edit or an older writer may leave it
    const result = cli("state.mjs", ["gate", "present", TASK_ID]);
    assert.notEqual(result.status, 0);
    assert.equal(errorOf(result).code, undefined, "an internal error is not reported as a gate that is not ready");
  });
});
