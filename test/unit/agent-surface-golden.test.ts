/**
 * Golden tests for the agent-facing CLI surface: the strings an agent model reads and runs.
 *
 * Each surface is compared byte for byte with a file under `test/fixtures/golden`. A change that alters one of them
 * changes what every agent model sees, so it must be deliberate: regenerate with `UPDATE_GOLDEN=1 npm run test:fast`
 * and review the fixture diff.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { applyPlan, planInit } from "../../src/installer.js";
import type { InitOptions } from "../../src/model.js";
import { taskDirPath } from "../../src/task-dir.js";
import { repoPath } from "./guard-support.js";

const GOLDEN_DIR = "test/fixtures/golden";
const UPDATE_ENV = "UPDATE_GOLDEN";
const UPDATE_ENABLED = "1";
const ROOT_PLACEHOLDER = "<ROOT>";
const TIMESTAMP_PLACEHOLDER = "<TIMESTAMP>";
const TIMESTAMP_PATTERN = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;
const STAMP_PLACEHOLDER = "<STAMP>";
/** The `YYYYMMDD-HHmm-` prefix a new task's directory carries (local time of the machine), masked like the root and timestamps. */
const DIR_STAMP_PATTERN = /(tasks\/)\d{8}-\d{4}-/g;
const SYNTHETIC_ROOT = "/golden/root";
const TASK_ID = "golden-task";
const STAMP = "2026-01-01T00:00:00.000Z";
const SCRIPTS_REL = ".agents/aidlc/scripts";
const ENV_PREFIX_TO_DROP = "AIDLC_";
const PACKET_START = "## Next action / stop contract";
const PACKET_END = "## Canonical task state";
const PACKET_PHASES = ["clarify", "plan", "build", "wrap", "done"] as const;
const INTENT = "# Intent\n\n## 📋 Problem\nx\n## 🗺️ Affected areas\nx\n## 💭 Assumptions\nx\n## ❓ Open questions\nnone\n## 🎯 Scope\nx\n";

type Descriptor = { op: string; taskId: string; args: Record<string, string> };
type Formatter = (descriptor: Descriptor, context?: { root?: string }) => string;
interface StoreModule {
  LIFECYCLE_COMMAND: Record<string, string>;
  commandDescriptor: (op: string, taskId: string, args?: Record<string, string>) => Descriptor;
  formatCommand: Formatter;
  formatRemoteCommand: Formatter;
  nextAction: (task: unknown, root?: string, options?: { format?: Formatter }) => unknown;
}

const loadStore = async (): Promise<StoreModule> => {
  const commands = await import(pathToFileURL(repoPath("assets/aidlc/scripts/lib/core/commands.mjs")).href) as Omit<StoreModule, "nextAction">;
  const next = await import(pathToFileURL(repoPath("assets/aidlc/scripts/lib/core/next-action.mjs")).href) as Pick<StoreModule, "nextAction">;
  return { ...commands, nextAction: next.nextAction };
};

/** Compare `actual` with the golden file `name`, or rewrite the file when `UPDATE_GOLDEN=1`. */
const expectGolden = (name: string, actual: string): void => {
  const path = repoPath(join(GOLDEN_DIR, name));
  if (process.env[UPDATE_ENV] === UPDATE_ENABLED) {
    mkdirSync(repoPath(GOLDEN_DIR), { recursive: true });
    writeFileSync(path, actual);
    return;
  }
  assert.ok(existsSync(path), `Missing golden file ${name}; generate it with ${UPDATE_ENV}=${UPDATE_ENABLED}`);
  assert.equal(actual, readFileSync(path, "utf8"), `Agent-facing surface changed: ${name}. If intended, regenerate with ${UPDATE_ENV}=${UPDATE_ENABLED} and review the diff.`);
};

const toJson = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

// --- Pure surfaces: nextAction and the command formatters -------------------------------------------------------

const approval = (gate: string) => ({ kind: "approval", gate, source: "user", result: "pass", recordedAt: STAMP });
const evidence = (kind: string, result: string) => ({ kind, area: "root", source: "golden", result, recordedAt: STAMP });
const item = (id: string, status: string, dependsOn?: string[]) => ({ id, label: `Item ${id}`, status, ...(dependsOn ? { dependsOn } : {}) });
const handoff = { kind: "structural_change", reason: "Design no longer fits", source: "agent", recordedAt: STAMP };

const baseTask = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  id: TASK_ID, title: "Golden task", type: "feature", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal",
  areas: ["root"], branch: "—", artifacts: {}, decisions: [], tasks: [], evidence: [], createdAt: STAMP, updatedAt: STAMP, ...overrides,
});

const BUILD = { phase: "build", gate: "G2_codereview" };
const BUILT = [approval("G0_confirm"), approval("G1_review")];

/** One entry per branch of `nextAction`; the name states the lifecycle situation. */
const NEXT_ACTION_SCENARIOS: Record<string, Record<string, unknown>> = {
  "clarify-active": {},
  "clarify-await-user": { status: "blocked_on_user" },
  "plan-active": { phase: "plan", gate: "G1_review" },
  "plan-premature-wait-unresolved-decision": { phase: "plan", gate: "G1_review", status: "blocked_on_user", decisions: [{ id: "D1", label: "Choice", status: "unresolved" }] },
  "plan-await-user": { phase: "plan", gate: "G1_review", status: "blocked_on_user" },
  "build-first-ready-item": { ...BUILD, evidence: BUILT, tasks: [item("T1", "todo"), item("T2", "todo", ["T1"])] },
  "build-in-progress-item-first": { ...BUILD, evidence: BUILT, tasks: [item("T1", "todo"), item("T2", "in_progress")] },
  "build-no-dependency-ready-item": { ...BUILD, evidence: BUILT, tasks: [item("T1", "deferred"), item("T2", "todo", ["T1"])] },
  "build-items-finished": { ...BUILD, evidence: BUILT, tasks: [item("T1", "done")] },
  "build-premature-wait-open-item": { ...BUILD, status: "blocked_on_user", evidence: BUILT, tasks: [item("T1", "todo")] },
  "build-premature-wait-no-verification": { ...BUILD, status: "blocked_on_user", evidence: BUILT, tasks: [item("T1", "done")] },
  "build-await-user": { ...BUILD, status: "blocked_on_user", evidence: [...BUILT, evidence("test", "pass"), evidence("review", "pass")], tasks: [item("T1", "done")] },
  "build-verify-bound-exhausted": { ...BUILD, evidence: [...BUILT, evidence("test", "fail"), evidence("test", "fail"), evidence("test", "fail")], tasks: [item("T1", "done")] },
  "build-review-bound-exhausted": { ...BUILD, evidence: [...BUILT, evidence("review", "fail"), evidence("review", "fail")], tasks: [item("T1", "done")] },
  "wrap-active": { phase: "wrap", gate: "none" },
  "wrap-invalid-wait": { phase: "wrap", gate: "none", status: "blocked_on_user" },
  "paused": { phase: "plan", gate: "G1_review", status: "paused" },
  "handoff-in-plan": { phase: "plan", gate: "G1_review", handoff },
  "handoff-in-build": { ...BUILD, evidence: BUILT, handoff },
  "closed": { phase: "plan", gate: "G1_review", status: "closed", closure: { reason: "No longer needed", source: "user", recordedAt: STAMP } },
  "superseded": { phase: "plan", gate: "G1_review", status: "superseded", successorTaskId: "golden-successor", closure: { reason: "Replaced", source: "user", recordedAt: STAMP } },
  "done": { phase: "done", gate: "none", status: "done" },
};

test("golden: nextAction for every lifecycle situation, local and fleet command forms", async () => {
  const store = await loadStore();
  const actions = Object.fromEntries(Object.entries(NEXT_ACTION_SCENARIOS).map(([name, overrides]) => [name, {
    local: store.nextAction(baseTask(overrides), SYNTHETIC_ROOT),
    relative: store.nextAction(baseTask(overrides)),
    fleet: store.nextAction(baseTask(overrides), SYNTHETIC_ROOT, { format: store.formatRemoteCommand }),
  }]));
  expectGolden("next-action.json", toJson(actions));
});

/** Representative arguments for every follow-up command; the test fails when a command has no entry here. */
const COMMAND_ARGS: Record<string, { taskId: string; args: Record<string, string> }> = {
  phase_context: { taskId: TASK_ID, args: { phase: "build", itemId: "T1" } },
  gate_approve: { taskId: TASK_ID, args: { gate: "G1_review", source: "<explicit-user-approval>" } },
  task_status: { taskId: TASK_ID, args: { status: "active" } },
  task_reopen: { taskId: TASK_ID, args: { to: "plan", reason: "<reason>", source: "<explicit-user-request>" } },
  task_create: { taskId: "<new-task-id>", args: { title: "<title>" } },
  task_supersede: { taskId: TASK_ID, args: { successor: "<new-task-id>", reason: "<reason>", source: "<explicit-user-request>" } },
  task_close: { taskId: TASK_ID, args: { reason: "<reason>", source: "<explicit-user-request>" } },
  task_handoff: { taskId: TASK_ID, args: { kind: "<kind>", reason: "<reason>", source: "<source>" } },
};

test("golden: every follow-up command string, with and without a project root", async () => {
  const store = await loadStore();
  const operations = Object.values(store.LIFECYCLE_COMMAND);
  assert.deepEqual([...operations].sort(), Object.keys(COMMAND_ARGS).sort(), "COMMAND_ARGS must cover every LIFECYCLE_COMMAND");
  const commands = Object.fromEntries(operations.map((op) => {
    const sample = COMMAND_ARGS[op];
    assert.ok(sample);
    const descriptor = store.commandDescriptor(op, sample.taskId, sample.args);
    return [op, {
      relative: store.formatCommand(descriptor),
      rooted: store.formatCommand(descriptor, { root: SYNTHETIC_ROOT }),
      fleet: store.formatRemoteCommand(descriptor, { root: SYNTHETIC_ROOT }),
    }];
  }));
  expectGolden("commands.json", toJson(commands));
});

// --- Installed CLI surfaces: phase packets, gate view, continuation guard, error messages -----------------------

interface CliResult { status: number | null; stdout: string; stderr: string }

const initOptions = (root: string): InitOptions => ({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false });

const cleanEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith(ENV_PREFIX_TO_DROP)));

/** Install the workflow into a fresh directory and return a runner whose output has the root and timestamps masked. */
const withInstalledWorkflow = (body: (cli: (script: string, args: string[]) => CliResult, root: string) => void): void => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-golden-")));
  const mask = (text: string): string => text.replaceAll(root, ROOT_PLACEHOLDER).replace(TIMESTAMP_PATTERN, TIMESTAMP_PLACEHOLDER).replace(DIR_STAMP_PATTERN, `$1${STAMP_PLACEHOLDER}-`);
  try {
    applyPlan(root, planInit(initOptions(root)));
    body((script, args) => {
      const result = spawnSync(process.execPath, [join(root, SCRIPTS_REL, script), ...args], { cwd: root, encoding: "utf8", env: cleanEnv() });
      return { status: result.status, stdout: mask(result.stdout), stderr: mask(result.stderr) };
    }, root);
  } finally { rmSync(root, { recursive: true, force: true }); }
};

const succeed = (result: CliResult): CliResult => {
  assert.equal(result.status, 0, result.stderr);
  return result;
};

const packetContract = (packet: string): string => {
  const start = packet.indexOf(PACKET_START);
  const end = packet.indexOf(PACKET_END);
  assert.ok(start >= 0 && end > start, "phase packet must contain the next-action and phase-contract sections");
  return packet.slice(start, end);
};

test("golden: task create response, phase packets, gate view and continuation guard", () => {
  withInstalledWorkflow((cli, root) => {
    expectGolden("task-create-response.json", succeed(cli("state.mjs", ["task", "create", TASK_ID, "--title", "Golden task"])).stdout);
    for (const phase of PACKET_PHASES) {
      expectGolden(`phase-packet-${phase}.md`, packetContract(succeed(cli("context.mjs", [TASK_ID, "--phase", phase])).stdout));
    }
    expectGolden("task-next-continuation-required.json", toJson(cli("task-next.mjs", [TASK_ID, "--require-stop"])));

    // The agent writes the artifact where task state says it lives; the folder name carries a time stamp.
    const taskDir = taskDirPath(root, TASK_ID);
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, "intent.md"), INTENT);
    expectGolden("gate-check-g0.txt", succeed(cli("gate-check.mjs", [TASK_ID, "--gate", "G0_confirm"])).stdout);
    expectGolden("task-status-wait-response.json", succeed(cli("state.mjs", ["task", "status", TASK_ID, "--status", "blocked_on_user"])).stdout);
    expectGolden("gate-view-g0.md", succeed(cli("gate-view.mjs", [TASK_ID])).stdout);
    expectGolden("task-next-stop-allowed.json", toJson(cli("task-next.mjs", [TASK_ID, "--require-stop"])));
    expectGolden("gate-approve-response.json", succeed(cli("state.mjs", ["gate", "approve", TASK_ID, "--gate", "G0_confirm", "--source", "ok"])).stdout);
    expectGolden("task-item-response.json", succeed(cli("state.mjs", ["task", "item", TASK_ID, "T1", "--status", "todo", "--label", "First item", "--owns", "src/a.ts"])).stdout);
  });
});

/** Rejected invocations whose message an agent reads to correct itself; each runs against one existing clarify-phase task. */
const ERROR_CASES: Record<string, { script: string; args: string[] }> = {
  "create-duplicate": { script: "state.mjs", args: ["task", "create", TASK_ID, "--title", "Again"] },
  "create-missing-title": { script: "state.mjs", args: ["task", "create", "golden-other"] },
  "create-invalid-id": { script: "state.mjs", args: ["task", "create", "bad id!", "--title", "Bad"] },
  "next-unknown-task": { script: "state.mjs", args: ["task", "next", "golden-missing"] },
  "item-missing-status": { script: "state.mjs", args: ["task", "item", TASK_ID, "T1", "--label", "No status"] },
  "item-invalid-status": { script: "state.mjs", args: ["task", "item", TASK_ID, "T1", "--status", "finished", "--label", "Bad status"] },
  "item-unknown-dependency": { script: "state.mjs", args: ["task", "item", TASK_ID, "T1", "--status", "todo", "--label", "Bad dependency", "--depends-on", "T9"] },
  "status-invalid": { script: "state.mjs", args: ["task", "status", TASK_ID, "--status", "waiting"] },
  "status-wait-before-gate-check-passes": { script: "state.mjs", args: ["task", "status", TASK_ID, "--status", "blocked_on_user"] },
  "approve-without-wait": { script: "state.mjs", args: ["gate", "approve", TASK_ID, "--gate", "G0_confirm", "--source", "ok"] },
  "approve-missing-source": { script: "state.mjs", args: ["gate", "approve", TASK_ID, "--gate", "G0_confirm"] },
  "approve-wrong-gate": { script: "state.mjs", args: ["gate", "approve", TASK_ID, "--gate", "G2_codereview", "--source", "ok"] },
  "decision-invalid-status": { script: "state.mjs", args: ["decision", "set", TASK_ID, "D1", "--status", "maybe", "--label", "Choice"] },
  "evidence-invalid-kind": { script: "state.mjs", args: ["evidence", "add", TASK_ID, "--kind", "proof", "--result", "pass", "--source", "golden"] },
  "unknown-command": { script: "state.mjs", args: ["task", "frobnicate", TASK_ID] },
  "gate-check-missing-intent": { script: "gate-check.mjs", args: [TASK_ID, "--gate", "G0_confirm"] },
  "gate-view-unknown-task": { script: "gate-view.mjs", args: ["golden-missing"] },
  "context-unknown-task": { script: "context.mjs", args: ["golden-missing", "--phase", "clarify"] },
  "task-next-unknown-task": { script: "task-next.mjs", args: ["golden-missing"] },
};

test("golden: error output of rejected lifecycle commands", () => {
  withInstalledWorkflow((cli) => {
    succeed(cli("state.mjs", ["task", "create", TASK_ID, "--title", "Golden task"]));
    const errors = Object.fromEntries(Object.entries(ERROR_CASES).map(([name, { script, args }]) => {
      const result = cli(script, args);
      assert.notEqual(result.status, 0, `${name} was expected to be rejected`);
      return [name, result];
    }));
    expectGolden("cli-errors.json", toJson(errors));
  });
});
