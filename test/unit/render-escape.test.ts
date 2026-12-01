/**
 * The workplan is the document a human reviews at a gate: free text (labels, resolutions, reasons, titles) must stay on
 * its own line and never forge a heading, list entry or callout, while ordinary text renders exactly as before.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repoPath } from "./guard-support.js";

type Task = Record<string, unknown>;
interface RenderModule {
  renderWorkplan: (task: Task) => string;
}

const render = (await import(pathToFileURL(repoPath("assets/aidlc/scripts/lib/core/render.mjs")).href)) as RenderModule;

const LINE_BREAK = "\n";
const HEADING_MARK = "#";
const LIST_MARK = "- ";
const QUOTE_MARK = ">";
const FORGED_HEADING = "## Fake";
const FORGED_LIST = "- [x] fake";
const FORGED_CALLOUT = "> [!IMPORTANT]";
/** Lifecycle status, handoff and closure lines + one decision + one work item. */
const FORGED_TASK_LIST_ENTRIES = 5;
const FORGED_TASK_HEADINGS = 4;

const ordinaryTask = (): Task => ({
  id: "demo-task",
  title: "Demo task",
  status: "planning",
  handoff: { kind: "await_user", reason: "Needs approval of the plan." },
  decisions: [
    { id: "d1", label: "Use `node:test` for the my_suite", resolution: "Yes, *always*.", status: "approved" },
    { id: "d2", label: "Pick a store", status: "open" }
  ],
  tasks: [
    { id: "i1", label: "Add the parser (v1.2)", status: "done", ownedPaths: ["src/a.ts", "src/b.ts"], dependsOn: [] },
    { id: "i2", label: "Wire it up", status: "in_progress", ownedPaths: [], dependsOn: ["i1"] },
    { id: "i3", label: "Docs", status: "pending" }
  ]
});

const ORDINARY_EXPECTED = [
  "# Workplan — Demo task (`demo-task`)",
  "",
  "> Generated from canonical JSON state.",
  "",
  "## Lifecycle",
  "- Status: `planning`",
  "- Handoff: `await_user` — Needs approval of the plan.",
  "",
  "## 🧩 Decisions (Approve plan — before implementation)",
  "- [x] d1 — Use `node:test` for the my_suite — Yes, *always*.",
  "- [ ] d2 — Pick a store",
  "",
  "## 🧩 Tasks (Review implementation — work items)",
  "- [x] i1 — Add the parser (v1.2) — owns: src/a.ts, src/b.ts",
  "- [~] i2 — Wire it up — after: i1",
  "- [ ] i3 — Docs",
  ""
].join(LINE_BREAK);

const FORGERY = ["real", FORGED_HEADING, FORGED_LIST, FORGED_CALLOUT].join(LINE_BREAK) + `\r\n${FORGED_HEADING}`;

test("ordinary single-line values render exactly as before", () => {
  assert.equal(render.renderWorkplan(ordinaryTask()), ORDINARY_EXPECTED);
});

test("free text with embedded line breaks cannot forge headings, list entries or callouts", () => {
  const task = ordinaryTask();
  task.title = FORGERY;
  task.handoff = { kind: "await_user", reason: FORGERY };
  task.closure = { reason: FORGERY };
  task.decisions = [{ id: "d1", label: FORGERY, resolution: FORGERY, status: "approved" }];
  task.tasks = [{ id: "i1", label: FORGERY, status: "pending", ownedPaths: [FORGERY], dependsOn: [FORGERY] }];
  const output = render.renderWorkplan(task);
  const lines = output.split(LINE_BREAK);
  assert.ok(!output.includes("\r"));
  assert.ok(!lines.some((line) => line === FORGED_HEADING || line === FORGED_LIST || line === FORGED_CALLOUT));
  assert.equal(lines.filter((line) => line.startsWith(HEADING_MARK)).length, FORGED_TASK_HEADINGS);
  assert.equal(lines.filter((line) => line.startsWith(LIST_MARK)).length, FORGED_TASK_LIST_ENTRIES);
  // Quote lines: only the fixed generated banner.
  assert.equal(lines.filter((line) => line.startsWith(QUOTE_MARK)).length, 1);
});

test("a decision and an item with newlines stay on one line each", () => {
  const task = ordinaryTask();
  task.decisions = [{ id: "d1", label: `a${LINE_BREAK}${FORGED_LIST}`, resolution: `b${LINE_BREAK}${FORGED_HEADING}`, status: "open" }];
  task.tasks = [{ id: "i1", label: `x${LINE_BREAK}${FORGED_LIST}`, status: "done" }];
  const lines = render.renderWorkplan(task).split(LINE_BREAK);
  assert.ok(lines.includes("- [ ] d1 — a - [x] fake — b ## Fake"));
  assert.ok(lines.includes("- [x] i1 — x - [x] fake"));
});

test("a tab inside free text is kept: it cannot start a new line", () => {
  const task = { ...ordinaryTask(), title: "Demo\ttask" };
  assert.ok(render.renderWorkplan(task).includes("Demo\ttask"));
});
