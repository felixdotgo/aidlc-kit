import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import test from "node:test";
import { taskDirPath } from "../../src/task-dir.js";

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

const GIT_IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false"];
const git = (root: string, ...args: string[]): string =>
  execFileSync("git", [...GIT_IDENTITY, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** A scratch project in a git repository whose single commit holds a config with the small track enabled. */
const smallScratch = (): string => {
  const root = scratch();
  writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ schemaVersion: 2, smallChange: { enabled: true } }));
  git(root, "init", "-q");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
};
const INTENT_TEXT = "## 📋 Problem\nx\n## 🗺️ Affected areas\nx\n## 💭 Assumptions\nx\n## ❓ Open questions\nnone\n## 🎯 Scope\nx\n";
const DESIGN_TEXT = "## 🧩 Solution per affected area\nx\n## 📌 Spec traceability\nx\n## 🔗 Cross-service contracts\nnone\n## ⚠️ Risks / edge cases\nx\n";

test("task create --small and task track --standard round-trip through the CLI", async () => {
  const { commands } = await load();
  assert.ok(commands["task create"].schema.booleanOptions.includes("--small"));
  assert.ok(commands["task track"].schema.booleanOptions.includes("--standard"));
  const plain = scratch();
  const root = smallScratch();
  const id = "2026-0003-small";
  try {
    const disabled = run(plain, ["task", "create", id, "--title", "Small task", "--small"]);
    assert.notEqual(disabled.status, 0);
    assert.match(`${disabled.stdout}${disabled.stderr}`, /task create --small is not allowed: smallChange\.enabled is not true/);
    assert.match(`${disabled.stdout}${disabled.stderr}`, /the project has no base commit/, "a project outside git is refused");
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
    rmSync(plain, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("the combined small-track confirmation runs through the built state CLI", () => {
  const root = smallScratch();
  const id = "2026-0005-combined";
  try {
    ok(root, ["task", "create", id, "--title", "Combined task", "--small"]);
    const artifacts = taskDirPath(root, id);
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(join(artifacts, "intent.md"), INTENT_TEXT);
    writeFileSync(join(artifacts, "design.md"), DESIGN_TEXT);
    writeFileSync(join(artifacts, "workplan.md"), "# Workplan\n");
    ok(root, ["task", "item", id, "T1", "--status", "todo", "--label", "Edit", "--owns", "src"]);
    const early = run(root, ["gate", "approve", id, "--gate", "G0_confirm", "--source", "ok"]);
    assert.notEqual(early.status, 0, "approval needs the validated gate wait");
    assert.equal(ok(root, ["task", "status", id, "--status", "blocked_on_user"]).nextAction.classification, "await_user");
    const approved = ok(root, ["gate", "approve", id, "--gate", "G0_confirm", "--source", "ok"]);
    assert.equal(approved.result.idempotent, false);
    assert.deepEqual([approved.result.task.phase, approved.result.task.gate, approved.result.task.status], ["build", "G2_codereview", "active"]);
    const records = approved.result.task.evidence.filter((item: { kind: string }) => item.kind === "approval");
    assert.deepEqual(records.map((item: { gate: string; source: string }) => [item.gate, item.source]), [
      ["G0_confirm", "ok"], ["G1_review", "ok (small change: combined confirmation)"]
    ]);
    assert.equal(records[0].recordedAt, records[1].recordedAt);
    assert.equal(approved.nextAction.classification, "run_phase");
    const again = ok(root, ["gate", "approve", id, "--gate", "G0_confirm", "--source", "ok"]);
    assert.equal(again.result.idempotent, true);
    assert.equal(ok(root, ["task", "show", id]).result.evidence.filter((item: { kind: string }) => item.kind === "approval").length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
