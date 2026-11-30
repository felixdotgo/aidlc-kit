import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GATE, PHASE, type TaskState } from "../../src/model.js";
import { emptyState, saveState } from "../../src/state.js";
import type { ContainerEntry } from "../../src/ui/containers.js";
import { GATE_ARTIFACT, GATE_LABELS, gateLabel, HUMAN_GATES, PHASE_GATE } from "../../src/ui/gate-info.js";
import { artifactSubpath, containerLogSubpath, gateSubpath, taskSubpath } from "../../src/ui/routing.js";
import { buildTimeline, loadTaskDetail, TIMELINE_KIND, type TaskDetailModel } from "../../src/ui/task-detail.js";
import { isWaitingAtGate } from "../../src/ui/task-state.js";
import * as panels from "../../src/ui/views/task-panels.js";
import { renderTaskBody } from "../../src/ui/views/task.js";

const STAMP = "2026-01-01T00:00:00.000Z";

const makeTask = (overrides: Partial<TaskState> = {}): TaskState => ({
  id: "task-a", title: "Task <A>", type: "infra", phase: "build", gate: "G2_codereview", status: "blocked_on_user",
  language: "en", risk: "high", areas: ["root"], branch: "b",
  artifacts: { intent: ".agents/data/tasks/task-a/intent.md", workplan: ".agents/data/tasks/task-a/workplan.md" },
  decisions: [{ id: "d1", label: "L", status: "approved" }],
  tasks: [{ id: "i1", label: "I", status: "done" }, { id: "i2", label: "J", status: "todo" }],
  evidence: [{ kind: "test", result: "pass", source: "s", recordedAt: STAMP }],
  createdAt: STAMP, updatedAt: STAMP, ...overrides,
});

const makeModel = (overrides: Partial<TaskDetailModel> = {}): TaskDetailModel => ({
  task: makeTask(), fragment: false, fleet: false, approvalUnavailable: false, waiting: true,
  pending: [{ gate: "G2_codereview", text: "fix it", recordedAt: STAMP }],
  gate: { kind: "view", view: { title: "Gate", gate: "G2_codereview", action: "approve" } },
  artifacts: [{ name: "intent", path: "i.md", content: "# Hi" }, { name: "workplan", path: "w.md", error: "missing" }],
  containers: { entries: [], docker: "unavailable" },
  ...overrides,
});

test("GATE_INFO derives the label, artifact and phase tables; wrap and done have no human gate", () => {
  assert.deepEqual(HUMAN_GATES, [GATE.G0_CONFIRM, GATE.G1_REVIEW, GATE.G2_CODEREVIEW]);
  assert.equal(gateLabel(GATE.G1_REVIEW), "Approve plan");
  assert.equal(gateLabel("other"), "other");
  assert.deepEqual(Object.keys(GATE_LABELS), HUMAN_GATES);
  assert.deepEqual({ ...PHASE_GATE }, { [PHASE.CLARIFY]: GATE.G0_CONFIRM, [PHASE.PLAN]: GATE.G1_REVIEW, [PHASE.BUILD]: GATE.G2_CODEREVIEW });
  assert.equal((PHASE_GATE as Record<string, string>)[PHASE.WRAP], undefined);
  assert.deepEqual(GATE_ARTIFACT, { [GATE.G0_CONFIRM]: "intent", [GATE.G1_REVIEW]: "design", [GATE.G2_CODEREVIEW]: "workplan" });
});

test("isWaitingAtGate needs the blocked status and a real gate", () => {
  assert.equal(isWaitingAtGate({ status: "blocked_on_user", gate: "G0_confirm" }), true);
  assert.equal(isWaitingAtGate({ status: "blocked_on_user", gate: "none" }), false);
  assert.equal(isWaitingAtGate({ status: "active", gate: "G0_confirm" }), false);
});

test("every panel function is pure: the same model renders the same markup twice", () => {
  const model = makeModel();
  const fragment = makeModel({ fragment: true, containers: undefined });
  for (const [name, render] of Object.entries(panels)) {
    if (typeof render !== "function" || render.length !== 1 || name === "renderContainersPanel") continue;
    const panel = render as (value: TaskDetailModel) => string;
    assert.equal(panel(model), panel(model), `${name} (page)`);
    assert.equal(panel(fragment), panel(fragment), `${name} (fragment)`);
  }
  assert.equal(renderTaskBody(model), renderTaskBody(model));
  assert.equal(renderTaskBody(fragment), renderTaskBody(fragment));
});

test("panels render from the model alone", () => {
  const model = makeModel();
  assert.match(panels.gatePanel(model), /data-key="gate-view"/);
  assert.match(panels.pendingFeedbackPanel(model), /fix it/);
  assert.match(panels.approvePanel(model), /id="approve-button"/);
  assert.match(panels.approvePanel(makeModel({ approvalUnavailable: true })), /no fleet reviewer credential/);
  assert.equal(panels.approveModal(makeModel({ approvalUnavailable: true })), "");
  assert.equal(panels.feedbackPanel(makeModel({ waiting: false })), "");
  assert.equal(panels.feedbackPanel(makeModel({ fragment: true })), "");
  assert.match(panels.artifactsPanel(model), /data-key="artifact:intent"/);
  assert.match(panels.artifactsPanel(model), /data-key="artifact:workplan" open>/);
  assert.match(panels.artifactsPanel(model), /<p class="help is-danger px-5 pb-4">missing<\/p>/);
  assert.equal(panels.containersPanel(makeModel({ containers: undefined })), "");
  assert.match(panels.drawerCta(makeModel({ fragment: true })), /Open review/);
  assert.equal(panels.drawerCta(model), "");
});

test("gate panel shows the failing checks, the fleet notice and nothing for a missing gate", () => {
  assert.match(panels.gatePanel(makeModel({ gate: { kind: "failing", problems: ["a", "b"] } })), /gate check failing[\s\S]*<li>.*a<\/li><li>.*b<\/li>/);
  assert.match(panels.gatePanel(makeModel({ gate: { kind: "unavailable" } })), /No review snapshot yet/);
  assert.equal(panels.gatePanel(makeModel({ gate: { kind: "none" } })), "");
});

test("loadTaskDetail reads artifacts and the gate state once, without HTML", async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-ui-detail-"));
  try {
    const state = emptyState();
    const task = makeTask({ status: "active", gate: "G2_codereview", artifacts: { intent: ".agents/data/tasks/task-a/intent.md" } });
    state.tasks[task.id] = task;
    saveState(root, state);
    mkdirSync(join(root, ".agents", "data", "tasks", "task-a"), { recursive: true });
    writeFileSync(join(root, ".agents", "data", "tasks", "task-a", "intent.md"), "# Intent");
    const model = await loadTaskDetail({ root, host: "127.0.0.1", port: 0 }, state, "task-a", true);
    assert.ok(model);
    assert.equal(model.waiting, false);
    assert.deepEqual(model.gate, { kind: "none" });
    assert.deepEqual(model.artifacts, [{ name: "intent", path: ".agents/data/tasks/task-a/intent.md", content: "# Intent" }]);
    assert.equal(model.containers, undefined);
    assert.equal(await loadTaskDetail({ root, host: "127.0.0.1", port: 0 }, state, "missing", false), undefined);
    const full = await loadTaskDetail({ root, host: "127.0.0.1", port: 0 }, state, "task-a", false);
    assert.deepEqual(full?.containers?.entries, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("route matchers extract decoded params", () => {
  assert.deepEqual(taskSubpath("/api/tasks/", "/changes")("/api/tasks/a%20b/changes"), { id: "a b" });
  assert.equal(taskSubpath("/api/tasks/", "/changes")("/api/tasks/a/b/changes"), undefined);
  assert.deepEqual(gateSubpath("/api/tasks/t-1/gate"), { id: "t-1" });
  assert.equal(gateSubpath("/api/tasks/t-1/other"), undefined);
  assert.deepEqual(artifactSubpath("/api/tasks/t-1/artifact/design"), { id: "t-1", name: "design" });
  assert.equal(artifactSubpath("/api/tasks/t-1/artifact/nope"), undefined);
  assert.deepEqual(containerLogSubpath("/api/tasks/t-1/containers/a%201/log"), { id: "t-1", assignment: "a 1" });
  assert.equal(containerLogSubpath("/api/tasks/t-1/containers/log"), undefined);
});

const at = (seconds: number): string => new Date(Date.parse(STAMP) + seconds * 1000).toISOString();
type Evidence = TaskState["evidence"][number];
const ev = (overrides: Partial<Evidence>): Evidence => ({ kind: "diagnostic", result: "pass", source: "src", recordedAt: STAMP, ...overrides });

test("buildTimeline starts at creation, sorts ascending with a stable tie-break and computes elapsed", () => {
  const task = makeTask({ evidence: [
    ev({ kind: "test", area: "root", detail: "late", recordedAt: at(90) }),
    ev({ kind: "lint", detail: "first tie", recordedAt: at(30) }),
    ev({ kind: "review", detail: "second tie", recordedAt: at(30) }),
  ] });
  const entries = buildTimeline(task);
  assert.deepEqual(entries.map((e) => e.description), ["", "first tie", "second tie", "root · late"]);
  assert.equal(entries[0]?.kind, TIMELINE_KIND.CREATED);
  assert.equal(entries[0]?.elapsedMs, undefined);
  assert.deepEqual(entries.slice(1).map((e) => e.elapsedMs), [30000, 0, 60000]);
});

test("buildTimeline classifies approvals, feedback, reopen, verification, review, integration and pauses", () => {
  const task = makeTask({ evidence: [
    ev({ kind: "approval", gate: "G0_confirm", recordedAt: at(1) }),
    ev({ detail: "Cancelled gate wait at G1_review: please <fix>", recordedAt: at(2) }),
    ev({ kind: "approval", gate: "G1_review", result: "fail", detail: "Reopened G1: scope changed", recordedAt: at(3) }),
    ev({ kind: "test", area: "svc", recordedAt: at(4), result: "fail" }),
    ev({ kind: "lint", recordedAt: at(5) }),
    ev({ kind: "review", recordedAt: at(6) }),
    ev({ source: "Git integration abc123 for asg-1; worker commit def456", recordedAt: at(7) }),
    ev({ source: "loop run r1", detail: "Paused while active: transport failure", recordedAt: at(8) }),
    ev({ detail: "something else", recordedAt: at(9) }),
  ] });
  const kinds = buildTimeline(task).slice(1).map((e) => e.kind);
  assert.deepEqual(kinds, [
    TIMELINE_KIND.GATE_APPROVED, TIMELINE_KIND.GATE_FEEDBACK, TIMELINE_KIND.PLAN_REOPENED, TIMELINE_KIND.VERIFICATION,
    TIMELINE_KIND.VERIFICATION, TIMELINE_KIND.CODE_REVIEW, TIMELINE_KIND.INTEGRATED, TIMELINE_KIND.PAUSED, TIMELINE_KIND.NOTE,
  ]);
  const entries = buildTimeline(task);
  assert.equal(entries[1]?.label, "Confirm requirements approved");
  assert.equal(entries[2]?.label, "Feedback at Approve plan");
  assert.equal(entries[2]?.description, "please <fix>");
  assert.equal(entries[4]?.result, "fail");
  assert.match(entries[4]?.description ?? "", /svc/);
});

test("buildTimeline merges container turns and puts undated entries last without elapsed", () => {
  const task = makeTask({ evidence: [ev({ kind: "test", recordedAt: "not a date" }), ev({ kind: "lint", recordedAt: at(10) })] });
  const containers: ContainerEntry[] = [
    { name: "n1", assignmentId: "a1", itemId: "i1", agent: "claude", mode: "local" as const, turn: 2, startedAt: at(5), endedAt: at(65), exitCode: 0, running: false, local: true },
    { name: "n2", assignmentId: "a2", startedAt: "", running: true, local: true },
  ];
  const entries = buildTimeline(task, containers);
  assert.deepEqual(entries.map((e) => e.kind), [
    TIMELINE_KIND.CREATED, TIMELINE_KIND.WORKER_TURN, TIMELINE_KIND.VERIFICATION, TIMELINE_KIND.VERIFICATION, TIMELINE_KIND.WORKER_TURN,
  ]);
  assert.equal(entries[1]?.description, "i1 · claude · local · turn 2 · exit 0");
  assert.equal(entries[3]?.elapsedMs, undefined);
  assert.equal(entries[4]?.elapsedMs, undefined);
  assert.equal(entries[4]?.description, "running");
  assert.doesNotThrow(() => buildTimeline({ createdAt: "", evidence: [null as never, {} as never] }));
});

test("timelinePanel caps to the most recent entries, escapes text and shows an empty state", () => {
  const empty = panels.timelinePanel(makeModel({ task: makeTask({ evidence: [] }) }));
  assert.match(empty, /Nothing has happened/);
  assert.match(empty, /data-key="panel:Timeline"/);
  const many = makeTask({ evidence: Array.from({ length: panels.TIMELINE_LIMIT + 4 }, (_, n) => ev({ detail: `entry ${n}`, recordedAt: at(n + 1) })) });
  const html = panels.timelinePanel(makeModel({ task: many }));
  assert.match(html, /5 earlier entries hidden/);
  assert.equal((html.match(/ad-timeline-item/g) ?? []).length, panels.TIMELINE_LIMIT);
  assert.ok(!html.includes("entry 0<"));
  assert.ok(html.includes("entry 53"));
  const hostile = panels.timelinePanel(makeModel({ task: makeTask({ evidence: [ev({ detail: "<img onerror=x>", recordedAt: at(1) })] }) }));
  assert.ok(!hostile.includes("<img"));
  assert.ok(hostile.includes("&lt;img"));
});

test("the timeline renders on the full page only", () => {
  assert.match(renderTaskBody(makeModel()), /id="task-timeline"|Nothing has happened|ad-timeline/);
  assert.ok(!renderTaskBody(makeModel({ fragment: true, containers: undefined })).includes("panel:Timeline"));
});

test("taskContainers and containerLog use the state they are given instead of reading it again", async () => {
  const { taskContainers, containerLog } = await import("../../src/ui/containers.js");
  const root = mkdtempSync(join(tmpdir(), "aidlc-ui-detail-known-"));
  try {
    // Nothing is saved under `root`: the task is found only through the passed state.
    const state = emptyState();
    state.tasks["task-a"] = makeTask({ status: "active", artifacts: {} });
    const options = { root, host: "127.0.0.1", port: 0 };
    assert.equal((await taskContainers(options, "task-a")).status, 404, "without known state the unsaved task is unknown");
    assert.equal((await taskContainers(options, "task-a", state)).status, 200);
    assert.equal((await containerLog(options, "task-a", "a-1")).body, "Task not found: task-a");
    const log = await containerLog(options, "task-a", "a-1", undefined, state);
    assert.equal(log.body, "Container log not found", "the task was found, only the log is missing");
    const full = await loadTaskDetail(options, state, "task-a", false);
    assert.deepEqual(full?.containers?.entries, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("artifact content and rendered HTML are memoized per file version", async () => {
  const { artifactHtml, artifactRenderCount } = await import("../../src/ui/task-detail.js");
  const root = mkdtempSync(join(tmpdir(), "aidlc-ui-detail-memo-"));
  try {
    const path = ".agents/data/tasks/task-a/intent.md";
    const file = join(root, path);
    mkdirSync(join(root, ".agents", "data", "tasks", "task-a"), { recursive: true });
    writeFileSync(file, "# One");
    const state = emptyState();
    state.tasks["task-a"] = makeTask({ id: "task-a", status: "active", artifacts: { intent: path } });
    const options = { root, host: "127.0.0.1", port: 0 };
    const load = async (): Promise<string> => {
      const model = await loadTaskDetail(options, state, "task-a", true);
      return artifactHtml(model!.artifacts[0]!);
    };
    const renders = artifactRenderCount();
    assert.match(await load(), /One/);
    assert.equal(artifactRenderCount(), renders + 1);
    await load();
    await load();
    assert.equal(artifactRenderCount(), renders + 1, "an unchanged file is not rendered again");
    writeFileSync(file, "# Two!");
    assert.match(await load(), /Two!/);
    assert.equal(artifactRenderCount(), renders + 2, "a changed file (size and mtime) is rendered again");
    // Same size, later mtime: still seen as changed.
    writeFileSync(file, "# Tre!!");
    const later = new Date(Date.now() + 60_000);
    utimesSync(file, later, later);
    assert.match(await load(), /Tre!!/);
    assert.equal(artifactRenderCount(), renders + 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
