import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TaskState, WorkflowState } from "../../src/model.js";
import { validateState } from "../../src/state.js";
// @ts-ignore -- dependency-free canonical implementation, typed here as untyped.
import * as canonicalModule from "../../assets/aidlc/scripts/lib/store.mjs";

const {
  acknowledgeSwitch, addEvidence, assertFeaturePrerequisites, completeItem, createTask, linkFeatureTask, setDecision, setItem, setTaskStatus, splitCsv,
  upsertFeatureMember
}: any = canonicalModule;

const AT = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const emptyState = (): WorkflowState => ({ schemaVersion: 4, tasks: {}, archive: {} });
const created = (state: WorkflowState, id: string, extra: Record<string, unknown> = {}): TaskState =>
  createTask(state, { id, title: `Task ${id}`, baseCommit: undefined, ...extra }, AT).task;
const evidence = (kind: string, result = "pass", extra: Record<string, unknown> = {}) => ({ kind, result, source: "test", ...extra }) as any;

test("splitCsv trims, drops empties and keeps undefined", () => {
  assert.equal(splitCsv(undefined), undefined);
  assert.deepEqual(splitCsv(" a, b ,,c"), ["a", "b", "c"]);
  assert.deepEqual(splitCsv(""), []);
});

test("createTask builds the default task, normalises the title and adds it to the state", () => {
  const state = emptyState();
  const { task, acknowledged } = createTask(state, { id: "alpha", title: "## **Add** the thing\nsecond line" }, AT);
  assert.equal(task.title, "Add the thing");
  assert.equal(state.tasks.alpha, task);
  assert.deepEqual(acknowledged, []);
  assert.deepEqual(
    { phase: task.phase, gate: task.gate, status: task.status, type: task.type, language: task.language, risk: task.risk, areas: task.areas, branch: task.branch },
    { phase: "clarify", gate: "G0_confirm", status: "active", type: "infra", language: "vi", risk: "normal", areas: ["root"], branch: "—" }
  );
  assert.deepEqual(task.artifacts, {
    intent: ".agents/data/tasks/alpha/intent.md", design: ".agents/data/tasks/alpha/design.md", workplan: ".agents/data/tasks/alpha/workplan.md"
  });
  assert.equal(task.createdAt, AT);
  assert.equal(task.updatedAt, AT);
  assert.equal("featureId" in task, false);
  assert.equal("track" in task, false, "a standard task carries no track field");
  assert.doesNotThrow(() => validateState(state));
});

const GIT_IDENTITY = ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false"];
const git = (root: string, ...args: string[]): string =>
  execFileSync("git", [...GIT_IDENTITY, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
/** Commit everything in `root` and return the new HEAD. */
const commitAll = (root: string): string => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", "fixture");
  return git(root, "rev-parse", "HEAD");
};

test("createTask --small needs the enabled config, local authority and low or normal risk, naming each unmet condition", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-small-create-"));
  const enable = (smallChange: unknown) => writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ schemaVersion: 2, smallChange }));
  try {
    mkdirSync(join(root, ".agents"));
    git(root, "init", "-q");
    const state = emptyState();
    let baseCommit = commitAll(root);
    const small = (id: string, extra: Record<string, unknown> = {}) => createTask(state, { id, title: "T", small: true, root, baseCommit, ...extra }, AT);
    assert.throws(() => small("s0"), /task create --small is not allowed: smallChange\.enabled is not true/, "no config");
    enable({ enabled: false });
    baseCommit = commitAll(root);
    assert.throws(() => small("s0"), /smallChange\.enabled is not true/, "disabled");
    enable({ enabled: true });
    baseCommit = commitAll(root);
    assert.throws(() => small("s0", { risk: "high" }), /risk high is above low\/normal/);
    assert.throws(() => small("s0", { risk: "regulated" }), /risk regulated/);
    const previous = process.env.AIDLC_FLEET_URL;
    process.env.AIDLC_FLEET_URL = "https://fleet.example/mcp";
    try {
      assert.throws(() => small("s0"), /lifecycle authority is fleet/);
    } finally {
      if (previous === undefined) delete process.env.AIDLC_FLEET_URL; else process.env.AIDLC_FLEET_URL = previous;
    }
    assert.equal(state.tasks.s0, undefined, "a refused create writes nothing");
    assert.equal(small("s1", { risk: "low" }).task.track, "small");
    assert.equal(small("s2").task.track, "small");
    assert.equal("track" in createTask(state, { id: "s3", title: "T", root }, AT).task, false);
    assert.doesNotThrow(() => validateState(state));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("createTask --small needs a resolvable base commit and a clean working tree outside lifecycle data", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-small-clean-"));
  try {
    mkdirSync(join(root, ".agents"));
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ schemaVersion: 2, smallChange: { enabled: true } }));
    const state = emptyState();
    const small = (id: string, baseCommit: string | undefined) => createTask(state, { id, title: "T", small: true, root, baseCommit }, AT);
    assert.throws(() => small("n0", undefined), /the project has no base commit \(not a git repository, or no commits yet\)/, "not a git repository");
    git(root, "init", "-q");
    assert.throws(() => small("n0", undefined), /no base commit/, "a repository without commits has no HEAD");
    const base = commitAll(root);
    assert.throws(() => small("n0", "f".repeat(40)), /base commit f{40} does not resolve to a commit/);
    writeFileSync(join(root, "stray.txt"), "untracked\n");
    assert.throws(() => small("n0", base), /working tree is not clean outside \.agents\/data\/ \(stray\.txt\); commit or stash first/, "untracked file");
    rmSync(join(root, "stray.txt"));
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ schemaVersion: 2, smallChange: { enabled: true, maxFiles: 9 } }));
    assert.throws(() => small("n0", base), /not clean outside .*\.agents\/config\.json/, "uncommitted change");
    git(root, "checkout", "--", ".agents/config.json");
    writeFileSync(join(root, ".gitignore"), "ignored.log\n");
    const ignoredBase = commitAll(root);
    writeFileSync(join(root, "ignored.log"), "noise\n");
    mkdirSync(join(root, ".agents/data/state"), { recursive: true });
    writeFileSync(join(root, ".agents/data/state/aidlc-state.json"), "{}\n");
    assert.equal(small("n1", ignoredBase).task.track, "small", "ignored files and lifecycle data do not make the tree dirty");
    assert.throws(() => small("n2", base), /not clean outside .*\.gitignore/, "a base commit behind the working tree is refused");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("createTask applies explicit fields, the feature id and the base commit", () => {
  const state = emptyState();
  const { task } = createTask(state, { id: "beta", title: "T", type: "feature", language: "en", risk: "high", areas: ["a", "b"], featureId: "feat", baseCommit: "abcdef1" }, AT);
  assert.deepEqual([task.type, task.language, task.risk, task.areas, task.featureId, task.baseCommit], ["feature", "en", "high", ["a", "b"], "feat", "abcdef1"]);
});

test("createTask rejects missing fields, duplicates, case collisions, unknown features and bad commits", () => {
  const state = emptyState();
  assert.throws(() => createTask(state, { id: "", title: "T" }), /task create requires <task-id> and --title/);
  assert.throws(() => createTask(state, { id: "x", title: "" }), /task create requires <task-id> and --title/);
  created(state, "Alpha");
  assert.throws(() => createTask(state, { id: "Alpha", title: "T" }), /Task already exists: Alpha; use task next Alpha to resume it/);
  assert.throws(() => createTask(state, { id: "alpha", title: "T" }), /Task id collides case-insensitively with existing task: Alpha/);
  state.archive!.Done = { id: "Done" } as any;
  assert.throws(() => createTask(state, { id: "Done", title: "T" }), /Task already exists: Done/);
  assert.throws(() => createTask(state, { id: "done", title: "T" }), /collides case-insensitively with existing task: Done/);
  assert.throws(() => createTask(state, { id: "gamma", title: "T", featureId: "f", featureExists: false }), /Unknown feature: f/);
  assert.throws(() => createTask(state, { id: "gamma", title: "T", baseCommit: "nope" }), /Invalid baseCommit/);
  assert.equal(state.tasks.gamma, undefined);
});

test("acknowledgeSwitch accepts only actionable tasks, case-insensitively, without duplicates", () => {
  const state = emptyState();
  created(state, "Alpha");
  created(state, "beta");
  setTaskStatus(state, "beta", { status: "paused", mode: "audited", reason: "r", source: "s" }, AT);
  assert.deepEqual(acknowledgeSwitch(state, ["alpha", "ALPHA", " Alpha "]), ["Alpha"]);
  assert.deepEqual(acknowledgeSwitch(state, []), []);
  assert.deepEqual(acknowledgeSwitch(state), []);
  assert.throws(() => acknowledgeSwitch(state, ["beta", "ghost"]), /--switch-from must name only actionable task\(s\); not actionable: beta, ghost/);
});

test("createTask records the switch diagnostic on every acknowledged task", () => {
  const state = emptyState();
  created(state, "Alpha");
  const { task, acknowledged } = createTask(state, { id: "next", title: "T", switchFrom: ["alpha"] }, LATER);
  assert.deepEqual(acknowledged.map((entry: TaskState) => entry.id), ["Alpha"]);
  const prior = state.tasks.Alpha!;
  assert.equal(prior.updatedAt, LATER);
  assert.deepEqual(prior.evidence.at(-1), {
    kind: "diagnostic", result: "pass", source: "task create next", recordedAt: LATER,
    detail: "Switch acknowledged: created next while Alpha was actionable; Alpha keeps its state — resume with task next Alpha"
  });
  assert.equal(task.evidence.length, 0);
  assert.throws(() => createTask(state, { id: "other", title: "T", switchFrom: ["ghost"] }, LATER), /not actionable: ghost/);
  assert.equal(state.tasks.other, undefined);
});

test("setTaskStatus pauses with audit, resumes, and rejects invalid input", () => {
  const state = emptyState();
  created(state, "t");
  assert.throws(() => setTaskStatus(state, "missing", { status: "paused" }), /task status requires an active task id and --status active\|blocked_on_user\|paused/);
  assert.throws(() => setTaskStatus(state, "t", { status: "done" }), /task status requires an active task id/);
  assert.throws(() => setTaskStatus(state, "t", { status: "paused" }), /Pausing an active task requires --mode audited, --reason, and --source/);
  assert.throws(() => setTaskStatus(state, "t", { status: "paused", mode: "audited", reason: " ", source: "s" }), /Pausing an active task requires/);
  const task = setTaskStatus(state, "t", { status: "paused", mode: "audited", reason: "lunch", source: "user" }, LATER);
  assert.equal(task.status, "paused");
  assert.equal(task.updatedAt, LATER);
  assert.deepEqual(task.evidence.at(-1), { kind: "diagnostic", result: "pass", source: "user", detail: "Paused while active: lunch", recordedAt: LATER });
  setTaskStatus(state, "t", { status: "active" }, LATER);
  assert.equal(state.tasks.t!.status, "active");
});

test("setTaskStatus rejects blocked_on_user at a gateless phase and when the gate is not ready", () => {
  const state = emptyState();
  const wrap = created(state, "wrap");
  Object.assign(wrap, { phase: "wrap", gate: "none" });
  assert.throws(
    () => setTaskStatus(state, "wrap", { status: "blocked_on_user" }),
    /Phase wrap has no human gate; continue wrap and finish with task transition --to done or task archive/
  );
  created(state, "gated");
  assert.throws(
    () => setTaskStatus(state, "gated", { status: "blocked_on_user", root: "/nonexistent-aidlc-root" }),
    /Gate is not ready: ARTIFACT_MISSING: .*intent\.md does not exist/
  );
});

test("setTaskStatus requires an audited cancel to leave a gate wait but recovers a gateless wrap freely", () => {
  const state = emptyState();
  const gated = created(state, "gated");
  Object.assign(gated, { status: "blocked_on_user", legacyG2Wait: { migratedAt: AT, source: "x" } });
  assert.throws(() => setTaskStatus(state, "gated", { status: "active" }), /Cancelling a human-gate wait requires --mode audited, --reason, and --source/);
  setTaskStatus(state, "gated", { status: "active", mode: "audited", reason: "rejected", source: "user" }, LATER);
  assert.equal(gated.status, "active");
  assert.equal("legacyG2Wait" in gated, false);
  assert.equal(gated.evidence.at(-1)!.detail, "Cancelled gate wait at G0_confirm: rejected");
  const wrap = created(state, "wrap");
  Object.assign(wrap, { phase: "wrap", gate: "none", status: "blocked_on_user" });
  setTaskStatus(state, "wrap", { status: "active" }, LATER);
  assert.equal(wrap.status, "active");
  assert.equal(wrap.evidence.length, 0);
});

test("setItem creates and updates items with dependencies and owned paths", () => {
  const state = emptyState();
  const task = created(state, "t");
  setItem(task, "a", { status: "todo" }, LATER);
  setItem(task, "b", { status: "todo", label: "Second", dependsOn: ["a"], ownedPaths: ["src"] }, LATER);
  assert.deepEqual(task.tasks, [
    { id: "a", label: "a", status: "todo" },
    { id: "b", label: "Second", status: "todo", dependsOn: ["a"], ownedPaths: ["src"] }
  ]);
  assert.equal(task.updatedAt, LATER);
  setItem(task, "b", { status: "in_progress" }, LATER);
  assert.deepEqual(task.tasks[1], { id: "b", label: "Second", status: "in_progress", dependsOn: ["a"], ownedPaths: ["src"] });
  setItem(task, "b", { status: "in_progress", label: "Renamed", dependsOn: [], ownedPaths: ["lib"] }, LATER);
  assert.deepEqual(task.tasks[1], { id: "b", label: "Renamed", status: "in_progress", dependsOn: [], ownedPaths: ["lib"] });
});

test("setItem rejects bad input and dependency errors", () => {
  const state = emptyState();
  const task = created(state, "t");
  assert.throws(() => setItem(undefined, "a", { status: "todo" }), /task item requires active task id, item id, and valid --status/);
  assert.throws(() => setItem(task, "", { status: "todo" }), /task item requires/);
  assert.throws(() => setItem(task, "a", { status: "bogus" }), /task item requires/);
  assert.throws(() => setItem(task, "a", { status: "todo", dependsOn: ["ghost"] }), /Unknown execution dependency: t\/a\/ghost/);
});

test("completeItem marks the item done with integration evidence and is idempotent", () => {
  const state = emptyState();
  const task = created(state, "t");
  setItem(task, "a", { status: "in_progress" }, AT);
  assert.throws(() => completeItem(task, "ghost", { integrationCommit: "i", commitSha: "c" }), /Unknown canonical item ghost/);
  assert.throws(() => completeItem(task, "a", { commitSha: "c" }), /Missing verified integration commit/);
  assert.throws(() => completeItem(task, "a", { integrationCommit: "i" }), /Missing verified integration commit/);
  const result = completeItem(task, "a", { integrationCommit: "int1", commitSha: "work1", assignmentId: "job-9" }, LATER);
  assert.equal(result.alreadyDone, false);
  assert.equal(task.tasks[0]!.status, "done");
  assert.equal(task.updatedAt, LATER);
  assert.deepEqual(task.evidence.at(-1), {
    kind: "diagnostic", result: "pass", source: "Git integration int1 for job-9; worker commit work1", recordedAt: LATER
  });
  const again = completeItem(task, "a", {}, "2026-02-01T00:00:00.000Z");
  assert.equal(again.alreadyDone, true);
  assert.equal(task.evidence.length, 1);
  assert.equal(task.updatedAt, LATER);
});

test("setDecision creates and updates decisions, leaving absent fields untouched", () => {
  const state = emptyState();
  const task = created(state, "t");
  assert.throws(() => setDecision(undefined, "d", { status: "approved" }), /decision set requires active task id, decision id, and valid --status/);
  assert.throws(() => setDecision(task, "", { status: "approved" }), /decision set requires/);
  assert.throws(() => setDecision(task, "d", { status: "bogus" }), /decision set requires/);
  setDecision(task, "d1", { status: "unresolved" }, LATER);
  assert.deepEqual(task.decisions, [{ id: "d1", label: "d1", status: "unresolved", resolution: undefined }]);
  setDecision(task, "d1", { status: "changed", label: "Use X", resolution: "because" }, LATER);
  setDecision(task, "d1", { status: "approved" }, LATER);
  assert.deepEqual(task.decisions, [{ id: "d1", label: "Use X", status: "approved", resolution: "because" }]);
  assert.equal(task.updatedAt, LATER);
});

test("addEvidence appends non-approval evidence and enforces the area rules", () => {
  const state = emptyState();
  const task = created(state, "t", { areas: ["a", "b"] });
  assert.throws(() => addEvidence(undefined, evidence("test")), /evidence add requires active task id, non-approval --kind, and valid --result; approvals use gate approve/);
  assert.throws(() => addEvidence(task, evidence("approval")), /non-approval --kind/);
  assert.throws(() => addEvidence(task, evidence("bogus")), /non-approval --kind/);
  assert.throws(() => addEvidence(task, evidence("test", "maybe")), /valid --result/);
  assert.throws(() => addEvidence(task, evidence("test", "pass", { area: "zzz" })), /Evidence area must belong to task\.areas: zzz/);
  assert.throws(() => addEvidence(task, evidence("lint")), /Test and lint evidence for multi-area tasks requires --area/);
  addEvidence(task, evidence("review"), LATER);
  addEvidence(task, evidence("test", "fail", { area: "a", gate: "G2_codereview", detail: "d", source: "ci" }), LATER);
  assert.deepEqual(task.evidence.at(-1), { kind: "test", gate: "G2_codereview", area: "a", result: "fail", source: "ci", detail: "d", recordedAt: LATER });
  assert.equal(task.updatedAt, LATER);
  const single = created(state, "single");
  assert.doesNotThrow(() => addEvidence(single, evidence("test"), LATER));
});

test("upsertFeatureMember adds then updates a manifest entry", () => {
  const feature = { id: "f", tasks: [] as Array<{ id: string; dependsOn: string[] }> };
  upsertFeatureMember(feature, "a", []);
  upsertFeatureMember(feature, "b", ["a"]);
  upsertFeatureMember(feature, "b", []);
  assert.deepEqual(feature.tasks, [{ id: "a", dependsOn: [] }, { id: "b", dependsOn: [] }]);
});

test("linkFeatureTask links a task and enforces the one-feature rule lazily", () => {
  const state = emptyState();
  const task = created(state, "t");
  const feature = { id: "f", tasks: [] as Array<{ id: string; dependsOn: string[] }> };
  const input = { featureId: "f", taskId: "t", dependsOn: ["x"] };
  assert.throws(() => linkFeatureTask(undefined, task, () => [], input), /Unknown feature or active task: f\/t/);
  assert.throws(() => linkFeatureTask(feature, undefined, () => assert.fail("must not list features"), input), /Unknown feature or active task: f\/t/);
  task.featureId = "other";
  assert.throws(() => linkFeatureTask(feature, task, () => assert.fail("must not list features"), input), /Task belongs to another feature: t/);
  delete task.featureId;
  assert.throws(() => linkFeatureTask(feature, task, () => [{ id: "g", tasks: [{ id: "t", dependsOn: [] }] }], input), /Task belongs to another feature: t/);
  assert.equal(linkFeatureTask(feature, task, () => [feature], input, LATER), task);
  assert.deepEqual(feature.tasks, [{ id: "t", dependsOn: ["x"] }]);
  assert.equal(task.featureId, "f");
  assert.equal(task.updatedAt, LATER);
});

test("assertFeaturePrerequisites needs a manifest entry and finished prerequisites", () => {
  const state = emptyState();
  const task = created(state, "t", { featureId: "f" });
  created(state, "pre");
  assert.throws(() => assertFeaturePrerequisites(state, undefined, undefined), /Unknown active task/);
  assert.doesNotThrow(() => assertFeaturePrerequisites(state, created(state, "plain"), undefined));
  assert.throws(() => assertFeaturePrerequisites(state, task, undefined), /Task is missing from feature manifest: t/);
  const feature = { id: "f", tasks: [{ id: "t", dependsOn: ["pre", "gone"] }] };
  assert.throws(() => assertFeaturePrerequisites(state, task, feature), /Feature prerequisites incomplete for t: pre, gone/);
  state.tasks.pre!.status = "done";
  state.archive!.gone = { id: "gone", status: "done" } as any;
  assert.doesNotThrow(() => assertFeaturePrerequisites(state, task, feature));
});

// --- Item and decision ids are stored exactly as written ----------------------------------------------------------

// @ts-ignore -- dependency-free canonical implementation, typed here as untyped.
import * as commandsModule from "../../assets/aidlc/scripts/lib/core/commands.mjs";
import { existsSync } from "node:fs";

const { commandDescriptor, formatCommand, formatRemoteCommand, rewriteLocalCommandsInText, LIFECYCLE_COMMAND, COMMAND_PLACEHOLDER }: any = commandsModule;

const MISSING_ITEM_MESSAGE = /task item requires active task id, item id, and valid --status/;
const MISSING_DECISION_MESSAGE = /decision set requires active task id, decision id, and valid --status/;

test("setItem keeps the id an agent wrote, in any script, and never merges two different ids", () => {
  const state = emptyState();
  const task = created(state, "t1");
  const ids = ["T1", "1: setup db", "Sửa", "Sữa", "Cấu hình", "Cầu hình", "数据库", "a b", "a/b", "Đặt", "x; rm -rf /"];
  for (const id of ids) setItem(task, id, { status: "todo" }, AT);
  assert.deepEqual(task.tasks.map((item: any) => item.id), ids, "every id is its own item, unchanged");
  assert.deepEqual(task.tasks.map((item: any) => item.label), ids, "the default label is the id as written");

  setItem(task, "Sữa", { status: "done", label: "Milk" }, LATER);
  assert.deepEqual(task.tasks.filter((item: any) => item.status === "done").map((item: any) => [item.id, item.label]), [["Sữa", "Milk"]]);
  assert.equal(task.tasks.find((item: any) => item.id === "Sửa")?.status, "todo", "a near-identical id is a different item");

  setItem(task, "phụ thuộc", { status: "todo", dependsOn: ["1: setup db", "数据库"] }, LATER);
  assert.deepEqual(task.tasks.at(-1)?.dependsOn, ["1: setup db", "数据库"]);
  validateState(state);

  assert.throws(() => setItem(task, "", { status: "todo" }, LATER), MISSING_ITEM_MESSAGE);
  assert.throws(() => setItem(task, "ok", { status: "finished" }, LATER), MISSING_ITEM_MESSAGE);
  assert.throws(() => setItem(task, "T2", { status: "todo", dependsOn: ["T9"] }, LATER), /Unknown execution dependency: t1\/T2\/T9/);
});

test("setDecision keeps the id an agent wrote", () => {
  const state = emptyState();
  const task = created(state, "t1");
  setDecision(task, "Quyết định 1: lưu trữ?", { status: "unresolved" }, AT);
  setDecision(task, "決定", { status: "unresolved", label: "Storage" }, AT);
  setDecision(task, "Quyết định 1: lưu trữ?", { status: "approved", resolution: "sqlite" }, LATER);
  assert.deepEqual(task.decisions, [
    { id: "Quyết định 1: lưu trữ?", label: "Quyết định 1: lưu trữ?", status: "approved", resolution: "sqlite" },
    { id: "決定", label: "Storage", status: "unresolved", resolution: undefined },
  ]);
  assert.throws(() => setDecision(task, "", { status: "approved" }, LATER), MISSING_DECISION_MESSAGE);
  validateState(state);
});

test("validateState keeps accepting every loosely typed record it accepted before", () => {
  // State written by hand, by an older writer or by an agent in native-mutation mode can hold these values. A record
  // that loaded before must keep loading: one rejected task would stop every command for every task.
  const loose = (mutate: (task: any) => void): WorkflowState => {
    const state = emptyState();
    mutate(created(state, "t1"));
    return state;
  };
  const variants: Array<[string, (task: any) => void]> = [
    ["numeric title", (task) => { task.title = 123; }],
    ["array title", (task) => { task.title = ["a"]; }],
    ["numeric createdAt", (task) => { task.createdAt = 1700000000000; }],
    ["missing timestamps and branch", (task) => { delete task.createdAt; task.updatedAt = null; task.branch = null; }],
    ["numeric branch", (task) => { task.branch = 7; }],
    ["artifacts as an array", (task) => { task.artifacts = []; }],
    ["artifacts null", (task) => { task.artifacts = null; }],
    ["artifact path false", (task) => { task.artifacts = { intent: false }; }],
    ["numeric item id and label", (task) => { task.tasks.push({ id: 1, label: 1, status: "todo" }); }],
    ["numeric decision id and label", (task) => { task.decisions.push({ id: 1, label: 2, status: "approved" }); }],
    ["whitespace-only labels", (task) => { task.tasks.push({ id: "T1", label: " ", status: "todo" }); task.title = " "; }],
  ];
  for (const [name, mutate] of variants) assert.doesNotThrow(() => validateState(loose(mutate)), name);
  // What was rejected before is still rejected, with the same message.
  assert.throws(() => validateState(loose((task) => { task.title = ""; })), /Invalid task fields: t1/);
  assert.throws(() => validateState(loose((task) => { task.tasks.push({ id: "", label: "x", status: "todo" }); })), /Invalid execution tasks: t1/);
  assert.throws(() => validateState(loose((task) => { task.artifacts = { intent: "../outside.md" }; })), /Invalid artifact path for t1/);
});

// --- Follow-up commands are safe to run in a shell ---------------------------------------------------------------

const SHELL_ROOT = "/golden/root";
const contextCommand = (itemId: string, root: string = SHELL_ROOT): string =>
  formatCommand(commandDescriptor(LIFECYCLE_COMMAND.PHASE_CONTEXT, "t1", { phase: "build", itemId }), { root });
const relativeContextCommand = (itemId: string): string =>
  formatCommand(commandDescriptor(LIFECYCLE_COMMAND.PHASE_CONTEXT, "t1", { phase: "build", itemId }));

test("formatCommand leaves ordinary values unquoted and quotes anything a shell would interpret", () => {
  assert.equal(contextCommand("T1"), `node "${SHELL_ROOT}/.agents/aidlc/scripts/context.mjs" t1 --phase build --item T1 --root "${SHELL_ROOT}"`);
  assert.equal(relativeContextCommand("s2-item.ids_9"), "node .agents/aidlc/scripts/context.mjs t1 --phase build --item s2-item.ids_9");
  assert.match(contextCommand("x; touch pwned"), / --item 'x; touch pwned' /);
  assert.match(contextCommand("$(touch pwned)"), / --item '\$\(touch pwned\)' /);
  assert.match(contextCommand("it's"), / --item 'it'\\''s' /);
  assert.match(contextCommand("Sửa lỗi"), / --item 'Sửa lỗi' /, "a non-ASCII id with a space is one quoted word");
  // Written exactly as before: none of these is touched by a shell, so the command text does not change.
  for (const id of ["Sửa", "Sữa", "数据库", "Đặt", "thiết-kế_2", "a/b", "item#1", "a%b", "a~b", "a^b", "a!b", "a{b}", "a·b", "a—b", "🙂", "v1.2+rc=3,x@y:z"]) {
    assert.ok(contextCommand(id).includes(` --item ${id} --root `), `${id} stays unquoted`);
  }
  // Quoted, because a shell would act on them: comment, home directory, brace list, glob, redirection, empty word.
  for (const id of ["#1", "~user", "a{b,c}", "x{1..3}", "a*b", "a?b", "a[b]", "a>b", "a\\b", 'a"b', "a\tb"]) {
    assert.ok(contextCommand(id).includes(` --item '${id}' --root `), `${id} is quoted`);
  }
  assert.match(contextCommand(COMMAND_PLACEHOLDER.REASON), / --item '<reason>' /, "an item id is data, never a placeholder");

  const approve = formatCommand(commandDescriptor(LIFECYCLE_COMMAND.GATE_APPROVE, "t1", { gate: "G1_review", source: COMMAND_PLACEHOLDER.USER_APPROVAL_SOURCE }));
  assert.equal(approve, "node .agents/aidlc/scripts/state.mjs gate approve t1 --gate G1_review --source <explicit-user-approval>", "placeholders stay as written");
  const remote = formatRemoteCommand(commandDescriptor(LIFECYCLE_COMMAND.PHASE_CONTEXT, "t1", { phase: "build", itemId: "a b" }), { root: SHELL_ROOT });
  assert.match(remote, / --item 'a b'$/);
});

test("formatCommand keeps the double-quoted path form it always had, except where double quotes are not enough", () => {
  const spaced = "/home/me/my project";
  assert.equal(contextCommand("T1", spaced), `node "${spaced}/.agents/aidlc/scripts/context.mjs" t1 --phase build --item T1 --root "${spaced}"`);
  const quoted = '/home/me/it"s';
  assert.equal(contextCommand("T1", quoted), `node ${JSON.stringify(`${quoted}/.agents/aidlc/scripts/context.mjs`)} t1 --phase build --item T1 --root ${JSON.stringify(quoted)}`);
  const backslashed = "/srv/back\\slash";
  assert.match(contextCommand("T1", backslashed), / --root "\/srv\/back\\\\slash"$/, "a backslash stays inside double quotes, as on Windows paths");

  const banged = "/home/me/wow!";
  assert.match(contextCommand("T1", banged), / --root "\/home\/me\/wow!"$/, "an exclamation mark is not expanded by a non-interactive shell");

  const hostileRoot = "/tmp/pro$(touch pwned)ject";
  assert.equal(
    contextCommand("T1", hostileRoot),
    `node '${hostileRoot}/.agents/aidlc/scripts/context.mjs' t1 --phase build --item T1 --root '${hostileRoot}'`,
    "a path with a character double quotes do not neutralise is single-quoted"
  );
});

test("rewriteLocalCommandsInText turns every local command form into its fleet form", () => {
  const fleet = (root: string): string => rewriteLocalCommandsInText(contextCommand("T1", root));
  assert.equal(fleet(SHELL_ROOT), `node "${SHELL_ROOT}/.agents/aidlc/scripts/remote-state.mjs" phase context t1 --phase build --item T1`);
  assert.equal(fleet("/home/me/my project"), `node "/home/me/my project/.agents/aidlc/scripts/remote-state.mjs" phase context t1 --phase build --item T1`);
  const dollar = "/tmp/pro$j ect";
  assert.equal(fleet(dollar), `node '${dollar}/.agents/aidlc/scripts/remote-state.mjs' phase context t1 --phase build --item T1`);
  assert.equal(rewriteLocalCommandsInText(relativeContextCommand("T1")), "node .agents/aidlc/scripts/remote-state.mjs phase context t1 --phase build --item T1");
});

test("a hostile item id or project root never executes when the follow-up command is run by a shell", { skip: process.platform === "win32" }, () => {
  const sandbox = mkdtempSync(join(tmpdir(), "aidlc-shell-word-"));
  try {
    const marker = join(sandbox, "pwned");
    const hostileIds = [`x; touch ${marker}`, `$(touch ${marker})`, `\`touch ${marker}\``, `a' ; touch ${marker} ; '`, `x\ntouch ${marker}`, `x && touch ${marker}`, `x | touch ${marker}`, "Sửa lỗi", "Sửa", "数据库",
      "item#1", "a%b", "a~b", "a^b", "a!b", "a{b}", "🙂", "#1", "~user", "a{b,c}", "x{1..3}", "a*b", "a?b", "a[b]", "a>b"];
    const roots = [join(sandbox, "pro$(touch pwned)`touch pwned`ject"), join(sandbox, 'pro"ject \\ with spaces')];
    for (const root of roots) for (const itemId of hostileIds) {
      // Run the exact command string through a shell with `node` replaced by a function that prints its arguments.
      const command = contextCommand(itemId, root);
      const output = execFileSync("sh", ["-c", `node() { for word in "$@"; do printf '%s\\0' "$word"; done; }; ${command}`], { cwd: sandbox, encoding: "utf8" });
      const words = output.split("\0").slice(0, -1);
      assert.equal(words.length, 8, `eight words for ${JSON.stringify(itemId)}`);
      assert.equal(words[0], `${root}/.agents/aidlc/scripts/context.mjs`, "the script path arrives unchanged");
      assert.equal(words[5], itemId, "the item id arrives as one unchanged argument");
      assert.equal(words[7], root, "the root arrives unchanged");
      assert.equal(existsSync(marker), false, `nothing ran for ${JSON.stringify(itemId)}`);
      assert.equal(existsSync(join(sandbox, "pwned")), false);
    }
  } finally { rmSync(sandbox, { recursive: true, force: true }); }
});
