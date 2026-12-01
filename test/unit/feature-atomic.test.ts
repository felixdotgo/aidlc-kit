/** A task and the feature manifest that names it are validated before either is written. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repoPath } from "./guard-support.js";

const STATE_SCRIPT = repoPath("assets/aidlc/scripts/state.mjs");
const FEATURE_ID = "feature-a";
const ENV_PREFIX_TO_DROP = "AIDLC_";

interface CliResult { status: number | null; json: any; stderr: string }

const withProject = (body: (cli: (...args: string[]) => CliResult) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-feature-atomic-"));
  mkdirSync(join(root, ".agents"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith(ENV_PREFIX_TO_DROP)));
  try {
    body((...args) => {
      const result = spawnSync(process.execPath, [STATE_SCRIPT, ...args, "--root", root], { cwd: root, encoding: "utf8", env });
      let json: any;
      try { json = JSON.parse(result.stdout || result.stderr); } catch { json = undefined; }
      return { status: result.status, json, stderr: result.stderr };
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
};

const featureTasks = (cli: (...args: string[]) => CliResult): string[] => {
  const shown = cli("feature", "show", FEATURE_ID);
  assert.equal(shown.status, 0, shown.stderr);
  return shown.json.result.tasks.map((entry: { id: string }) => entry.id);
};

test("a task rejected by validation leaves the feature manifest untouched and readable", () => {
  withProject((cli) => {
    assert.equal(cli("feature", "create", FEATURE_ID, "--branch", "feat/a").status, 0);
    const rejected = cli("task", "create", "bad-type", "--title", "Bad", "--feature", FEATURE_ID, "--type", "bogus");
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.json.error.message, /Invalid task fields: bad-type/);
    assert.deepEqual(featureTasks(cli), [], "the manifest does not name the task that was never saved");
    assert.equal(cli("task", "show", "bad-type").json.result, null);

    const badArea = cli("task", "create", "bad-risk", "--title", "Bad", "--feature", FEATURE_ID, "--risk", "extreme");
    assert.notEqual(badArea.status, 0);
    assert.deepEqual(featureTasks(cli), []);
  });
});

test("a valid task is saved and named by its feature, and a dependency on a missing member writes nothing", () => {
  withProject((cli) => {
    assert.equal(cli("feature", "create", FEATURE_ID, "--branch", "feat/a").status, 0);
    const first = cli("task", "create", "first", "--title", "First", "--feature", FEATURE_ID);
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.json.result.task.featureId, FEATURE_ID);
    assert.deepEqual(featureTasks(cli), ["first"]);

    const orphan = cli("task", "create", "second", "--title", "Second", "--feature", FEATURE_ID, "--depends-on", "missing", "--switch-from", "first");
    assert.notEqual(orphan.status, 0);
    assert.match(orphan.json.error.message, /Unknown feature dependency: second\/missing/);
    assert.deepEqual(featureTasks(cli), ["first"]);
    assert.equal(cli("task", "show", "second").json.result, null, "the task is not saved when its manifest entry is invalid");

    const second = cli("task", "create", "second", "--title", "Second", "--feature", FEATURE_ID, "--depends-on", "first", "--switch-from", "first");
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(featureTasks(cli), ["first", "second"]);
  });
});

test("feature link validates before writing", () => {
  withProject((cli) => {
    assert.equal(cli("feature", "create", FEATURE_ID, "--branch", "feat/a").status, 0);
    assert.equal(cli("task", "create", "loose", "--title", "Loose").status, 0);
    const rejected = cli("feature", "link", FEATURE_ID, "loose", "--depends-on", "missing");
    assert.notEqual(rejected.status, 0);
    assert.deepEqual(featureTasks(cli), []);
    assert.equal(cli("task", "show", "loose").json.result.featureId, undefined, "the task keeps no link to the feature");

    assert.equal(cli("feature", "link", FEATURE_ID, "loose").status, 0);
    assert.deepEqual(featureTasks(cli), ["loose"]);
    assert.equal(cli("task", "show", "loose").json.result.featureId, FEATURE_ID);
  });
});
