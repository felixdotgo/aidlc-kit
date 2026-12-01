/** The `taskArtifactExists` assertion follows the artifact path task state records, for tasks whose folder carries a time stamp. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadEvalSuite, runEvaluation } from "../../dev/evaluator/eval.js";

const STATE_PATH = ".agents/data/state/aidlc-state.json";
const STAMPED = ".agents/data/tasks/20261201-1015-eval-task/intent.md";
const OLD_STYLE = ".agents/data/tasks/eval-task/intent.md";

const stateWith = (intent: string): string => JSON.stringify({ schemaVersion: 4, tasks: { "eval-task": { id: "eval-task", artifacts: { intent } } }, archive: {} });

/** Run one scenario that seeds `files` and asserts the intent artifact of eval-task; returns whether the assertion passed. */
const assertionPassed = (files: Record<string, string>, taskId = "eval-task"): boolean => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-eval-artifact-"));
  try {
    const path = join(root, "suite.json");
    const assertion = { id: "intent", dimension: "artifact", severity: "critical", type: "taskArtifactExists", taskId, artifact: "intent" };
    writeFileSync(path, JSON.stringify({ schemaVersion: 2, suiteId: "task-artifact", version: "1", releaseEligible: false, scenarios: [
      { id: "scenario", category: "state", maxContextChars: 1000, setup: { files }, turns: [{ role: "user", input: "Inspect" }], assertions: [assertion] },
    ] }));
    const runner = { command: "node", args: [resolve("dev/evaluator/scripts/deterministic-eval-runner.mjs")], adapter: "codex", model: "fixture", version: "fixture", protocolVersion: 2 as const, evidenceKind: "simulated" as const };
    return runEvaluation("fixture", runner, process.cwd(), { suitePath: path }).results[0]!.assertions[0]!.passed;
  } finally { rmSync(root, { recursive: true, force: true }); }
};

test("taskArtifactExists passes for the folder task state records, stamped or not", () => {
  assert.equal(assertionPassed({ [STATE_PATH]: stateWith(STAMPED), [STAMPED]: "x" }), true);
  assert.equal(assertionPassed({ [STATE_PATH]: stateWith(OLD_STYLE), [OLD_STYLE]: "x" }), true);
});

test("taskArtifactExists fails when the file is not where state says, or state does not record the task or an artifact path", () => {
  assert.equal(assertionPassed({ [STATE_PATH]: stateWith(STAMPED), [OLD_STYLE]: "x" }), false, "written at the plain path while state records the stamped one");
  assert.equal(assertionPassed({ [STATE_PATH]: stateWith(STAMPED) }), false, "recorded but missing");
  assert.equal(assertionPassed({ [STATE_PATH]: stateWith(STAMPED), [STAMPED]: "x" }, "other-task"), false, "task not in state");
  assert.equal(assertionPassed({ [STATE_PATH]: stateWith("../outside.md"), "../outside.md": "x" }), false, "outside the tasks directory");
  assert.equal(assertionPassed({ "other.json": "{}" }), false, "no state file");
});

test("the bundled suite checks agent-created tasks through task state and keeps seeded tasks on plain paths", () => {
  const suite = loadEvalSuite();
  const created = suite.scenarios.flatMap((scenario) => scenario.assertions.filter((assertion) => assertion.type === "taskArtifactExists").map((assertion) => ({ scenario, assertion })));
  assert.deepEqual(created.map(({ scenario, assertion }) => `${scenario.id}:${assertion.taskId}:${assertion.artifact}`), ["clarify-new-task:eval-task:intent", "continuation-g0:eval-task:design"]);
  for (const scenario of suite.scenarios) {
    const seededTaskFiles = Object.keys(scenario.setup?.files ?? {}).filter((path) => path.startsWith(".agents/data/tasks/"));
    for (const assertion of scenario.assertions.filter((item) => item.type === "fileExists" && item.path?.startsWith(".agents/data/tasks/"))) {
      assert.ok(seededTaskFiles.includes(assertion.path!), `${scenario.id}: fileExists on a task path needs a seeded file`);
    }
  }
});
