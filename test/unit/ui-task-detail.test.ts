import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GATE, PHASE, type TaskState } from "../../src/model.js";
import { emptyState, saveState } from "../../src/state.js";
import { GATE_ARTIFACT, GATE_LABELS, gateLabel, HUMAN_GATES, PHASE_GATE } from "../../src/ui/gate-info.js";
import { artifactSubpath, containerLogSubpath, gateSubpath, taskSubpath } from "../../src/ui/routing.js";
import { loadTaskDetail, type TaskDetailModel } from "../../src/ui/task-detail.js";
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
