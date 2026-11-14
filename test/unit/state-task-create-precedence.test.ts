import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

/**
 * Pins the order in which `state.mjs task create` reports problems, as it was before the refactor (commit 890ccdc):
 * missing arguments, duplicate id (active or archived), case-colliding id, --switch-from, the feature (invalid id, then unknown),
 * --base-commit, and last the state validation (invalid task id).
 */
const SCRIPT = resolve("dist/assets/.agents/aidlc/scripts/state.mjs");
const EXISTING = "dup";
const FEATURE = "feat";
const BASE_COMMIT = "abcdef1";

const DUPLICATE = /Task already exists: dup; use task next dup to resume it/;
const COLLISION = /Task id collides case-insensitively with existing task: dup/;
const SWITCH = /--switch-from must name only actionable task\(s\); not actionable: nope/;
const INVALID_FEATURE_ID = /Invalid feature\/task id: bad feat/;
const UNKNOWN_FEATURE = /Unknown feature: nofeat/;
const INVALID_BASE_COMMIT = /Invalid baseCommit: expected a lowercase hex git SHA/;
const INVALID_TASK_ID = /Invalid task id: bad id/;
const INVALID_FEATURE_TASK = /Invalid feature task: bad id/;

const CASES: Array<{ name: string; args: string[]; expected: RegExp }> = [
  { name: "duplicate id beats an unknown feature", args: [EXISTING, "--feature", "nofeat"], expected: DUPLICATE },
  { name: "duplicate id beats an invalid feature id", args: [EXISTING, "--feature", "bad feat"], expected: DUPLICATE },
  { name: "duplicate id beats a bad --switch-from", args: [EXISTING, "--switch-from", "nope"], expected: DUPLICATE },
  { name: "duplicate id beats everything else", args: [EXISTING, "--switch-from", "nope", "--feature", "nofeat", "--base-commit", "zz"], expected: DUPLICATE },
  { name: "duplicate id beats an invalid base commit", args: [EXISTING, "--base-commit", "zz"], expected: DUPLICATE },
  { name: "case collision beats an unknown feature", args: ["DUP", "--feature", "nofeat"], expected: COLLISION },
  { name: "case collision beats a bad --switch-from", args: ["DUP", "--switch-from", "nope"], expected: COLLISION },
  { name: "--switch-from beats an unknown feature", args: ["fresh", "--switch-from", "nope", "--feature", "nofeat"], expected: SWITCH },
  { name: "--switch-from beats an invalid feature id", args: ["fresh", "--switch-from", "nope", "--feature", "bad feat"], expected: SWITCH },
  { name: "an invalid feature id is reported for a new id", args: ["fresh", "--feature", "bad feat"], expected: INVALID_FEATURE_ID },
  { name: "an unknown feature is reported for a new id", args: ["fresh", "--feature", "nofeat"], expected: UNKNOWN_FEATURE },
  { name: "an unknown feature beats an invalid base commit", args: ["fresh", "--feature", "nofeat", "--base-commit", "zz"], expected: UNKNOWN_FEATURE },
  { name: "a valid --switch-from still reaches the unknown feature", args: ["fresh", "--switch-from", EXISTING, "--feature", "nofeat"], expected: UNKNOWN_FEATURE },
  { name: "an invalid base commit is reported for a new id", args: ["fresh", "--base-commit", "zz"], expected: INVALID_BASE_COMMIT },
  { name: "an invalid base commit beats an invalid task id", args: ["bad id", "--base-commit", "zz"], expected: INVALID_BASE_COMMIT },
  { name: "an unknown feature beats an invalid task id", args: ["bad id", "--feature", "nofeat"], expected: UNKNOWN_FEATURE },
  { name: "--switch-from beats an invalid task id", args: ["bad id", "--switch-from", "nope"], expected: SWITCH },
  { name: "an invalid task id alone is reported by validation", args: ["bad id"], expected: INVALID_TASK_ID },
  { name: "an invalid task id with an existing feature is rejected by the feature manifest", args: ["bad id", "--feature", FEATURE], expected: INVALID_FEATURE_TASK },
  { name: "a prototype member name is an ordinary new id", args: ["constructor", "--feature", "nofeat"], expected: UNKNOWN_FEATURE }
];

test("task create reports checks in the pre-refactor order", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-create-order-"));
  try {
    mkdirSync(join(root, ".agents"));
    const run = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args, "--root", root], { encoding: "utf8" });
    assert.equal(run(["task", "create", EXISTING, "--title", "Existing", "--base-commit", BASE_COMMIT]).status, 0);
    assert.equal(run(["feature", "create", FEATURE, "--branch", "main"]).status, 0);
    for (const { name, args, expected } of CASES) {
      const result = run(["task", "create", ...args.slice(0, 1), "--title", "T", ...args.slice(1)]);
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, expected, name);
    }
    const missingTitle = run(["task", "create", EXISTING]);
    assert.equal(missingTitle.status, 1);
    assert.match(missingTitle.stderr, /--title is required/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
