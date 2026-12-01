import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
// @ts-ignore -- dependency-free canonical implementation, typed here as untyped.
import { saveState as saveStateWith } from "../../assets/aidlc/scripts/lib/core/persist.mjs";
// @ts-ignore -- dependency-free canonical implementation, typed here as untyped.
import { requiredEvidence } from "../../assets/aidlc/scripts/lib/context-runtime.mjs";
import type { TaskState, WorkflowState } from "../../src/model.js";
import { listTaskSummaries, loadState, rebuildLessonIndex, saveState } from "../../src/state.js";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const assignmentScript = join(scripts, "assignment.mjs");
const assignmentStoreSource = resolve("assets/aidlc/scripts/lib/assignment-store.mjs");
const STATE_SCHEMA = 4;
const DONE_AT = "2026-02-01T00:00:00.000Z";
const PATH_WITHOUT_NODE = "/nonexistent-path-without-node";
const NO_CALLS = 0;

const activeTask = (id: string): TaskState => ({
  id, title: id, type: "infra", phase: "build", gate: "G2_codereview", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—",
  artifacts: { intent: `.agents/data/tasks/${id}/intent.md` }, decisions: [], tasks: [{ id: "api", label: "API", area: "root", status: "todo" }], evidence: [],
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
} as unknown as TaskState);

const terminal = (id: string, withLesson: boolean): TaskState => {
  const task: any = activeTask(id);
  task.phase = "done"; task.gate = "none"; task.status = "done"; task.updatedAt = DONE_AT;
  task.lessonDisposition = withLesson
    ? { status: "captured", source: "fixture", recordedAt: DONE_AT }
    : { status: "none", reason: "No durable lesson", source: "fixture", recordedAt: DONE_AT };
  if (withLesson) task.lessons = [{ id: `lesson-${id}`, taskId: id, areas: ["root"], summary: "Summary", prevention: "Prevent", example: "ex", promotion: "orchestrator", source: "fixture", recordedAt: DONE_AT }];
  return task;
};

const rootWith = () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-persist-perf-"));
  mkdirSync(join(root, ".agents/data/state"), { recursive: true });
  return root;
};
const stateOf = (...tasks: TaskState[]): WorkflowState => ({ schemaVersion: STATE_SCHEMA, tasks: Object.fromEntries(tasks.map((task) => [task.id, task])), archive: {} } as WorkflowState);
const counting = () => {
  const calls = { count: 0 };
  return { calls, load: (root: string) => { calls.count += 1; return loadState(root); } };
};

test("a save loads the persisted state only for an orphan archive record, never for a plain save or archive", () => {
  const root = rootWith();
  try {
    saveState(root, stateOf(activeTask("alpha")));
    const plain = counting();
    saveStateWith(root, stateOf(activeTask("alpha"), activeTask("beta")), plain.load);
    assert.equal(plain.calls.count, NO_CALLS, "a save that archives nothing performs no full load");

    const archiving = counting();
    saveStateWith(root, stateOf(activeTask("alpha"), terminal("beta", false)), archiving.load);
    assert.equal(archiving.calls.count, NO_CALLS, "archiving without a conflicting record performs no full load");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the orphan-conflict branch still recovers a valid orphan and rejects a conflicting one, loading once", () => {
  const root = rootWith();
  try {
    saveState(root, stateOf(activeTask("alpha"), activeTask("gamma")));
    mkdirSync(join(root, ".agents/data/state/archive"), { recursive: true });
    for (const id of ["alpha", "gamma"]) writeFileSync(join(root, `.agents/data/state/archive/${id}.json`), `${JSON.stringify(terminal(id, false), null, 2)}\n`);
    const done: any = terminal("alpha", false);
    done.lessonDisposition.reason = "different bytes";
    const done2: any = terminal("gamma", false);
    done2.lessonDisposition.reason = "different bytes";
    const spy = counting();
    assert.deepEqual(saveStateWith(root, stateOf(done, done2), spy.load).sort(), ["alpha", "gamma"]);
    assert.equal(spy.calls.count, 1, "two orphans share one lazy load");
  } finally { rmSync(root, { recursive: true, force: true }); }

  const conflict = rootWith();
  try {
    saveState(conflict, stateOf(activeTask("alpha")));
    mkdirSync(join(conflict, ".agents/data/state/archive"), { recursive: true });
    writeFileSync(join(conflict, ".agents/data/state/archive/alpha.json"), "not-json\n");
    const spy = counting();
    assert.throws(() => saveStateWith(conflict, stateOf(terminal("alpha", false)), spy.load), /Archived task record conflicts: alpha/);
    assert.equal(spy.calls.count, NO_CALLS);
  } finally { rmSync(conflict, { recursive: true, force: true }); }
});

test("lesson index rebuild still loads zero-lesson archives, so it keeps verifying every archive record", () => {
  const root = rootWith();
  try {
    const state = stateOf(terminal("with-lesson", true), terminal("without-lesson", false));
    saveState(root, state);
    assert.deepEqual(rebuildLessonIndex(root, state).lessons.map((item: any) => item.id), ["lesson-with-lesson"]);
    const phantom = { ...state.archive!["without-lesson"]!, id: "phantom", record: ".agents/data/state/archive/phantom.json" };
    assert.throws(() => rebuildLessonIndex(root, { ...state, archive: { ...state.archive, phantom } } as WorkflowState), /missing/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("assignment claim reads the canonical task in-process: it works without node on PATH and keeps its error", () => {
  const root = rootWith();
  try {
    cpSync(resolve("dist/assets/.agents/aidlc"), join(root, ".agents/aidlc"), { recursive: true });
    saveState(root, stateOf(activeTask("task-a")));
    const run = (...args: string[]) => spawnSync(process.execPath, [assignmentScript, ...args, "--root", root], { encoding: "utf8", env: { ...process.env, PATH: PATH_WITHOUT_NODE } });
    const claimed = run("claim", "task-a", "api", "--worker", "w1", "--paths", "src/api");
    assert.equal(claimed.status, 0, claimed.stderr + claimed.stdout);
    const unknown = run("claim", "nope", "api", "--worker", "w1", "--paths", "src/x");
    assert.notEqual(unknown.status, 0);
    assert.match(unknown.stderr + unknown.stdout, /Unknown canonical task: nope/);
    assert.equal(readFileSync(assignmentStoreSource, "utf8").includes("child_process"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Reference implementations: the previous quadratic versions.
const requiredEvidenceReference = (task: any) => task.evidence.filter((item: any, index: number, entries: any[]) => {
  const key = `${item.kind}:${item.area ?? ""}:${item.gate ?? ""}`;
  return !entries.slice(index + 1).some((candidate) => `${candidate.kind}:${candidate.area ?? ""}:${candidate.gate ?? ""}` === key);
}).map(({ detail, ...item }: any) => item);

const lcg = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

test("requiredEvidence matches the quadratic reference on generated logs", () => {
  const rand = lcg(7);
  const pick = <T>(values: T[]): T => values[Math.floor(rand() * values.length)]!;
  for (let round = 0; round < 200; round += 1) {
    const evidence = Array.from({ length: Math.floor(rand() * 30) }, (_, index) => {
      const item: any = { kind: pick(["verification", "review", "approval", "a:b", "a"]), detail: `d${index}`, recordedAt: `t${index}` };
      const area = pick([undefined, "", "root", "b"]);
      const gate = pick([undefined, "", "G2_codereview", "G1"]);
      if (area !== undefined) item.area = area;
      if (gate !== undefined) item.gate = gate;
      return item;
    });
    assert.deepEqual(requiredEvidence({ evidence }), requiredEvidenceReference({ evidence }));
  }
});

const tokensReference = (value: string) => [...new Set(value.toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter((item) => item.length > 1))];
const listReference = (state: any, query: string) => {
  const queryTokens = tokensReference(query);
  return [...Object.values(state.tasks) as any[]]
    .filter((item) => !queryTokens.length || queryTokens.every((token) => tokensReference(`${item.id} ${item.title} ${item.areas.join(" ")}`).includes(token)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    .map((item) => item.id);
};

test("task list query matching equals the per-token tokenizing reference", () => {
  const rand = lcg(11);
  const words = ["alpha", "beta", "gamma", "root", "ui", "api", "x", "Über", "42"];
  const pick = () => words[Math.floor(rand() * words.length)]!;
  const tasks: TaskState[] = Array.from({ length: 40 }, (_, index) => {
    const task: any = activeTask(`t-${index}-${pick()}`);
    task.title = `${pick()} ${pick()} ${pick()}`;
    task.areas = [pick(), pick()];
    task.updatedAt = `2026-01-${String((index % 28) + 1).padStart(2, "0")}T00:00:00.000Z`;
    return task;
  });
  const state = stateOf(...tasks);
  for (let round = 0; round < 100; round += 1) {
    const query = Array.from({ length: Math.floor(rand() * 4) }, pick).join(" ");
    const actual = listTaskSummaries(state, { query, limit: 100 }).items.map((item: any) => item.id);
    assert.deepEqual(actual, listReference(state, query), `query "${query}"`);
  }
});
