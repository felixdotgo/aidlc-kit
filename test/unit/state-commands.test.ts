import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const scriptPath = resolve("dist/assets/.agents/aidlc/scripts/state.mjs");
const load = () => import(resolve("dist/assets/.agents/aidlc/scripts/lib/state-commands.mjs"));
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), "state-commands-"));
  mkdirSync(join(root, ".agents"));
  return root;
};
const run = (root: string, args: string[]) => {
  const result = spawnSync(process.execPath, [scriptPath, ...args, "--root", root], { cwd: root, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};
const ok = (root: string, args: string[]) => {
  const result = run(root, args);
  assert.equal(result.status, 0, `${args.join(" ")}: ${result.stdout}${result.stderr}`);
  return JSON.parse(result.stdout);
};

test("every command table entry has a schema, a lock flag and a handler", async () => {
  const { commands } = await load();
  const keys = Object.keys(commands);
  assert.ok(keys.length >= 27);
  for (const key of keys) {
    const entry = commands[key];
    assert.equal(typeof entry.schema.minPositionals, "number", key);
    assert.equal(typeof entry.lock, "boolean", key);
    assert.equal(typeof entry.run, "function", key);
  }
});

test("commandKey joins group and action and tolerates missing parts", async () => {
  const { commandKey } = await load();
  assert.equal(commandKey("task", "create"), "task create");
  assert.equal(commandKey(undefined, undefined), " ");
});

test("an unknown command yields the usage error", async () => {
  const { USAGE } = await load();
  const root = scratch();
  try {
    for (const args of [["bogus", "thing"], ["task"], []]) {
      const result = run(root, args);
      assert.notEqual(result.status, 0);
      assert.ok(`${result.stdout}${result.stderr}`.includes(USAGE), args.join(" "));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("one round trip per command group", () => {
  const root = scratch();
  const id = "2026-0001-table";
  try {
    assert.equal(ok(root, ["state", "migrate"]).ok, true);
    assert.equal(ok(root, ["task", "create", id, "--title", "Table task"]).result.task.id, id);
    assert.equal(ok(root, ["task", "show", id]).result.id, id);
    assert.equal(ok(root, ["task", "find", "--query", "table"]).result.total, 1);
    assert.equal(ok(root, ["task", "item", id, "T1", "--status", "todo", "--label", "Work"]).result.task.tasks.length, 1);
    assert.equal(ok(root, ["decision", "set", id, "D1", "--status", "unresolved", "--label", "Shape"]).result.task.decisions.length, 1);
    assert.equal(ok(root, ["evidence", "add", id, "--kind", "test", "--result", "pass"]).result.task.evidence.length, 1);
    assert.equal(ok(root, ["feature", "create", "feat-1", "--branch", "feature/one"]).result.id, "feat-1");
    assert.equal(ok(root, ["feature", "show", "feat-1"]).result.id, "feat-1");
    assert.deepEqual(ok(root, ["lesson", "search", "--query", "none"]).result, []);
    assert.deepEqual(ok(root, ["memory", "list"]).result.entries, []);
    const refused = run(root, ["gate", "approve", id, "--gate", "G0_confirm", "--source", ""]);
    assert.notEqual(refused.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("task item --requires round-trips worker tags through the CLI and is validated", async () => {
  const { commands } = await load();
  assert.ok(commands["task item"].schema.valueOptions.includes("--requires"));
  const root = scratch();
  const id = "2026-0002-requires";
  try {
    ok(root, ["task", "create", id, "--title", "Requires task"]);
    const created = ok(root, ["task", "item", id, "T1", "--status", "todo", "--owns", "src", "--requires", "gpu, claude"]).result.task.tasks[0];
    assert.deepEqual(created.requires, ["gpu", "claude"]);
    assert.deepEqual(ok(root, ["task", "item", id, "T1", "--status", "todo"]).result.task.tasks[0].requires, ["gpu", "claude"], "an omitted flag keeps the tags");
    assert.deepEqual(ok(root, ["task", "show", id]).result.tasks[0].requires, ["gpu", "claude"]);
    const refused = run(root, ["task", "item", id, "T1", "--status", "todo", "--requires", "gpu,gpu"]);
    assert.notEqual(refused.status, 0);
    assert.match(`${refused.stdout}${refused.stderr}`, /Invalid required worker tags/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("task create --small and task track --standard round-trip through the CLI", async () => {
  const { commands } = await load();
  assert.ok(commands["task create"].schema.booleanOptions.includes("--small"));
  assert.ok(commands["task track"].schema.booleanOptions.includes("--standard"));
  const root = scratch();
  const id = "2026-0003-small";
  try {
    const disabled = run(root, ["task", "create", id, "--title", "Small task", "--small"]);
    assert.notEqual(disabled.status, 0);
    assert.match(`${disabled.stdout}${disabled.stderr}`, /task create --small is not allowed: smallChange\.enabled is not true/);
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ schemaVersion: 2, smallChange: { enabled: true } }));
    const risky = run(root, ["task", "create", id, "--title", "Small task", "--small", "--risk", "high"]);
    assert.notEqual(risky.status, 0);
    assert.match(`${risky.stdout}${risky.stderr}`, /risk high is above low\/normal/);
    assert.equal(ok(root, ["task", "create", id, "--title", "Small task", "--small"]).result.task.track, "small");
    assert.equal(ok(root, ["task", "show", id]).result.track, "small");
    const missingFlag = run(root, ["task", "track", id]);
    assert.notEqual(missingFlag.status, 0);
    assert.match(`${missingFlag.stdout}${missingFlag.stderr}`, /task track requires --standard/);
    const converted = ok(root, ["task", "track", id, "--standard"]);
    assert.equal("track" in converted.result.task, false);
    assert.equal(converted.nextAction.classification, "run_phase");
    assert.equal("track" in ok(root, ["task", "show", id]).result, false);
    assert.equal("track" in ok(root, ["task", "create", "2026-0004-standard", "--title", "Standard task"]).result.task, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
