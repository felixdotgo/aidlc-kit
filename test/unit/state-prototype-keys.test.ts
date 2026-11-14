import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

/**
 * Every user-keyed lookup in the lifecycle CLIs must treat a name that is an Object.prototype member exactly like any other
 * unknown name: the same status, stdout and stderr (modulo the name itself) as for a plain unknown name.
 */
const SCRIPTS = resolve("dist/assets/.agents/aidlc/scripts");
const PROTOTYPE_NAMES = ["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "toLocaleString", "__proto__"];
const PLAIN_NAME = "zzabsent";
/** A plain name that, like "__proto__", is not a valid task id (ids start with a letter or digit). */
const PLAIN_INVALID_NAME = "_zzabsent";
const REAL_TASK = "real-one";
const AUDIT = ["--reason", "r", "--source", "s"];

/** Command templates: `{N}` is the name under test, placed in one user-keyed position per template. */
const TEMPLATES: Array<{ position: string; argv: string[] }> = [
  { position: "gate-check task id", argv: ["gate-check.mjs", "{N}"] },
  { position: "gate-check --gate value", argv: ["gate-check.mjs", REAL_TASK, "--gate", "{N}"] },
  { position: "gate-check unknown task with --gate", argv: ["gate-check.mjs", "{N}", "--gate", "G0_confirm"] },
  { position: "gate-view task id", argv: ["gate-view.mjs", "{N}"] },
  { position: "task-next task id", argv: ["task-next.mjs", "{N}"] },
  { position: "context task id", argv: ["context.mjs", "{N}"] },
  { position: "render task id", argv: ["render.mjs", "{N}"] },
  { position: "state task show id", argv: ["state.mjs", "task", "show", "{N}"] },
  { position: "state task next id", argv: ["state.mjs", "task", "next", "{N}"] },
  { position: "state task ready id", argv: ["state.mjs", "task", "ready", "{N}"] },
  { position: "state task status id", argv: ["state.mjs", "task", "status", "{N}", "--status", "paused", ...AUDIT] },
  { position: "state task item id", argv: ["state.mjs", "task", "item", "{N}", "i1", "--status", "pending", "--label", "x"] },
  { position: "state task transition id", argv: ["state.mjs", "task", "transition", "{N}", "--to", "plan", "--mode", "audited", ...AUDIT] },
  { position: "state task archive id", argv: ["state.mjs", "task", "archive", "{N}", ...AUDIT] },
  { position: "state task handoff id", argv: ["state.mjs", "task", "handoff", "{N}", "--kind", "blocked", ...AUDIT] },
  { position: "state task close id", argv: ["state.mjs", "task", "close", "{N}", ...AUDIT] },
  { position: "state task reopen id", argv: ["state.mjs", "task", "reopen", "{N}", "--to", "clarify", ...AUDIT] },
  { position: "state task supersede id", argv: ["state.mjs", "task", "supersede", "{N}", "--successor", REAL_TASK, ...AUDIT] },
  { position: "state task supersede --successor", argv: ["state.mjs", "task", "supersede", REAL_TASK, "--successor", "{N}", ...AUDIT] },
  { position: "state decision set id", argv: ["state.mjs", "decision", "set", "{N}", "d1", "--status", "resolved", "--label", "x"] },
  { position: "state evidence add id", argv: ["state.mjs", "evidence", "add", "{N}", "--kind", "test", "--result", "pass", "--source", "s"] },
  { position: "state lesson none id", argv: ["state.mjs", "lesson", "none", "{N}", ...AUDIT] },
  { position: "state gate approve id", argv: ["state.mjs", "gate", "approve", "{N}", "--gate", "G0_confirm", "--source", "s"] },
  { position: "state gate approve --gate", argv: ["state.mjs", "gate", "approve", REAL_TASK, "--gate", "{N}", "--source", "s"] },
  { position: "state feature link task id", argv: ["state.mjs", "feature", "link", "feat", "{N}"] },
  { position: "state command group", argv: ["state.mjs", "{N}", "show"] },
  { position: "state command action", argv: ["state.mjs", "task", "{N}", REAL_TASK] },
  { position: "state task create --switch-from", argv: ["state.mjs", "task", "create", "fresh-id", "--title", "t", "--switch-from", "{N}"] }
];

const scratchRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-proto-"));
  mkdirSync(join(root, ".agents"));
  return root;
};
const run = (root: string, argv: string[]) => {
  const [script = "", ...rest] = argv;
  const result = spawnSync(process.execPath, [join(SCRIPTS, script), ...rest, "--root", root], { cwd: root, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};
const substitute = (argv: string[], name: string) => argv.map((arg) => arg.replace("{N}", name));
/** Output with the probed name replaced so two names compare equal; stack traces are never expected. */
const normalized = (result: ReturnType<typeof run>, name: string) => {
  const mask = (text: string) => text.split(name).join("<N>");
  return { status: result.status, stdout: mask(result.stdout), stderr: mask(result.stderr) };
};

test("a prototype member name behaves exactly like any unknown name in every user-keyed CLI position", () => {
  const root = scratchRoot();
  try {
    const created = run(root, ["state.mjs", "task", "create", REAL_TASK, "--title", "Real task", "--base-commit", "abcdef1"]);
    assert.equal(created.status, 0, created.stderr);
    for (const { position, argv } of TEMPLATES) {
      for (const name of PROTOTYPE_NAMES) {
        const reference = name.startsWith("_") ? PLAIN_INVALID_NAME : PLAIN_NAME;
        const plain = normalized(run(root, substitute(argv, reference)), reference);
        assert.doesNotMatch(plain.stderr, /\n\s+at /, `${position}: plain name must not crash`);
        const actual = normalized(run(root, substitute(argv, name)), name);
        assert.doesNotMatch(actual.stderr, /\n\s+at |TypeError/, `${position} / ${name}: no crash`);
        assert.deepEqual(actual, plain, `${position} / ${name}`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("gate-check --gate with a prototype member name prints the same diagnostics as an unknown gate name", () => {
  const root = scratchRoot();
  try {
    assert.equal(run(root, ["state.mjs", "task", "create", REAL_TASK, "--title", "Real task", "--base-commit", "abcdef1"]).status, 0);
    const plain = normalized(run(root, ["gate-check.mjs", REAL_TASK, "--gate", PLAIN_NAME]), PLAIN_NAME);
    for (const name of PROTOTYPE_NAMES) {
      const actual = normalized(run(root, ["gate-check.mjs", REAL_TASK, "--gate", name]), name);
      assert.deepEqual(actual, plain, name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a task named like a prototype member can be created and found, and __proto__ is rejected as an invalid id", () => {
  const root = scratchRoot();
  try {
    for (const name of PROTOTYPE_NAMES.filter((candidate) => candidate !== "__proto__")) {
      const created = run(root, ["state.mjs", "task", "create", name, "--title", `Task ${name}`, "--base-commit", "abcdef1"]);
      assert.equal(created.status, 0, `${name}: ${created.stderr}`);
      const shown = JSON.parse(run(root, ["state.mjs", "task", "show", name]).stdout);
      assert.equal(shown.result.id, name);
    }
    const rejected = run(root, ["state.mjs", "task", "create", "__proto__", "--title", "x", "--base-commit", "abcdef1"]);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /Invalid task id: __proto__/);
    assert.equal(JSON.parse(run(root, ["state.mjs", "task", "show", "__proto__"]).stdout).result, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a prototype member name used as a verification area counts as an ordinary area", async () => {
  const { repairBounds } = await import(resolve("dist/assets/.agents/aidlc/scripts/lib/store.mjs"));
  const failure = (area: string) => ({ kind: "test", result: "fail", area, source: "s", recordedAt: new Date().toISOString() });
  const approval = { kind: "approval", gate: "G1_review", result: "pass", source: "s", recordedAt: new Date().toISOString() };
  const failures = ["constructor", "constructor", "constructor", "__proto__", "__proto__", "__proto__"].map(failure);
  const task = { areas: ["root"], evidence: [approval, ...failures] };
  const bounds = repairBounds(task);
  assert.equal(bounds.verifyFailures["constructor"], 3);
  assert.equal(Object.hasOwn(bounds.verifyFailures, "__proto__"), true);
  assert.deepEqual(bounds.exhaustedAreas, ["__proto__", "constructor"]);
});
