import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LOOP_MODE, type TaskState, type WorkflowState } from "../../src/model.js";
import { emptyState, saveState } from "../../src/state.js";
import type { UiAuthority } from "../../src/ui/authority.js";
import { authorityOf, createUiAuthority, withAuthority } from "../../src/ui/authority-factory.js";
import { createUiHandler } from "../../src/ui/server.js";

const STAMP = "2026-01-01T00:00:00.000Z";
const REVIEWER_TOKEN = "r".repeat(32);
const INTENT = [
  "## 📋 Problem", "restate the problem", "## 🗺️ Affected areas", "- root", "## 💭 Assumptions", "- none",
  "## ❓ Open questions", "1. q — *default:* d", "## 🎯 Scope", "**In:** x **🚫 Out:** y",
].join("\n");

const makeTask = (id: string, overrides: Partial<TaskState> = {}): TaskState => ({
  id, title: `Task ${id}`, type: "infra", phase: "clarify", gate: "G0_confirm", status: "blocked_on_user", language: "en", risk: "normal",
  areas: ["root"], branch: "b", artifacts: { intent: `.agents/data/tasks/${id}/intent.md` }, decisions: [], tasks: [], evidence: [],
  createdAt: STAMP, updatedAt: STAMP, ...overrides,
});

interface Call { script: string; argv: string[]; input: string; reviewer: string | null }

interface Harness {
  name: string;
  root: string;
  authority: UiAuthority;
  calls: () => Call[];
  cleanup: () => void;
}

/** A fake installed script: records argv, stdin and whether it received the reviewer credential, then prints `reply`. */
const fakeScript = (log: string, name: string, reply: string): string => `import { appendFileSync, readFileSync } from "node:fs";
let input = ""; try { input = readFileSync(0, "utf8"); } catch { /* no stdin */ }
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ script: ${JSON.stringify(name)}, argv: process.argv.slice(2), input, reviewer: process.env.AIDLC_FLEET_REVIEWER_TOKEN ?? null }) + "\\n");
${reply}
`;

const readCalls = (log: string): Call[] => {
  try { return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Call); }
  catch { return []; }
};

const scriptsDir = (root: string): string => join(root, ".agents", "aidlc", "scripts");

const localHarness = (): Harness => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-ui-authority-local-"));
  const log = join(root, "calls.jsonl");
  const state = emptyState();
  state.tasks["task-gated"] = makeTask("task-gated");
  state.tasks["task-paused"] = makeTask("task-paused", { status: "paused" });
  saveState(root, state);
  mkdirSync(join(root, ".agents", "data", "tasks", "task-gated"), { recursive: true });
  writeFileSync(join(root, ".agents", "data", "tasks", "task-gated", "intent.md"), INTENT);
  mkdirSync(scriptsDir(root), { recursive: true });
  writeFileSync(join(scriptsDir(root), "state.mjs"), fakeScript(log, "state", "console.log(JSON.stringify({ ok: true }));"));
  const authority = createUiAuthority({ root, host: "127.0.0.1", port: 0, mode: LOOP_MODE.LOCAL });
  return { name: "local", root, authority, calls: () => readCalls(log), cleanup: () => rmSync(root, { recursive: true, force: true }) };
};

const fleetHarness = (reviewerToken?: string): Harness => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-ui-authority-fleet-"));
  const log = join(root, "calls.jsonl");
  mkdirSync(scriptsDir(root), { recursive: true });
  const tasks = [makeTask("task-gated"), makeTask("task-paused", { status: "paused" })];
  writeFileSync(join(scriptsDir(root), "loop-entry.mjs"), fakeScript(log, "loop-entry", `const action = process.argv[2];
if (action === "tasks") console.log(JSON.stringify({ ok: true, tasks: ${JSON.stringify(tasks)} }));
else if (action === "gate") console.log(JSON.stringify({ ok: true, snapshot: { id: "snap-1", reviewText: "body", integrationCommit: "abc1234" } }));
else console.log(JSON.stringify({ ok: true }));`));
  const options = { root, host: "127.0.0.1", port: 0, mode: LOOP_MODE.FLEET, ...(reviewerToken ? { reviewerToken } : {}) };
  const authority = createUiAuthority(options);
  return { name: "fleet", root, authority, calls: () => readCalls(log), cleanup: () => rmSync(root, { recursive: true, force: true }) };
};

const HARNESSES: Array<[string, () => Harness]> = [["local", localHarness], ["fleet", () => fleetHarness(REVIEWER_TOKEN)]];

for (const [name, make] of HARNESSES) {
  test(`UiAuthority contract (${name}): reads return the shapes the dashboard renders`, async () => {
    const harness = make();
    try {
      const { authority } = harness;
      assert.equal(authority.mode, name);
      assert.equal(typeof authority.liveMaxAgeMs, "number");
      assert.equal(authority.canApprove, true);
      const state = await authority.readState();
      assert.deepEqual(Object.keys(state.tasks).sort(), ["task-gated", "task-paused"]);
      assert.equal(authority.readTask("task-gated", state)?.id, "task-gated");
      assert.equal(authority.readTask("missing", state), undefined);
      const task = authority.readTask("task-gated", state) as TaskState;
      const gate = await authority.gate(task, state, 0);
      assert.equal(gate.ok, true);
      assert.equal(gate.gate, "G0_confirm");
      assert.ok(gate.view !== undefined || gate.snapshot !== undefined, "a gate payload carries a view or a snapshot");
      assert.equal(typeof authority.integrationCommit, name === "fleet" ? "function" : "undefined", "integrationCommit is a fleet-only capability");
    } finally { harness.cleanup(); }
  });

  test(`UiAuthority contract (${name}): actions resolve to the parsed child output`, async () => {
    const harness = make();
    try {
      const { authority } = harness;
      assert.deepEqual(await authority.resume("task-paused"), { ok: true });
      assert.deepEqual(await authority.feedback("task-gated", "split the plan", "reviewer note"), { ok: true });
      assert.deepEqual(await authority.approve("task-gated", "G0_confirm", "looks good"), { ok: true });
      const actions = harness.calls().filter((call) => call.script === "state" || (call.argv[0] !== "tasks" && call.argv[0] !== "gate"));
      assert.equal(actions.length, 3, "one child process per action");
    } finally { harness.cleanup(); }
  });
}

test("UiAuthority contract: the fleet authority without a reviewer credential cannot approve; the local one always can", () => {
  const fleet = fleetHarness();
  const local = localHarness();
  try {
    assert.equal(fleet.authority.canApprove, false);
    assert.equal(local.authority.canApprove, true);
    assert.equal(fleet.authority.remote, true);
    assert.equal(local.authority.remote, false);
    assert.equal(local.authority.liveMaxAgeMs, 0);
    assert.ok(fleet.authority.liveMaxAgeMs > 0);
  } finally { fleet.cleanup(); local.cleanup(); }
});

test("createUiAuthority selects the implementation from the mode (local unless fleet)", () => {
  const base = { root: "/nonexistent-root", host: "127.0.0.1", port: 0 };
  assert.equal(createUiAuthority(base).mode, LOOP_MODE.LOCAL);
  assert.equal(createUiAuthority({ ...base, mode: LOOP_MODE.LOCAL }).mode, LOOP_MODE.LOCAL);
  assert.equal(createUiAuthority({ ...base, mode: LOOP_MODE.FLEET }).mode, LOOP_MODE.FLEET);
  assert.equal(createUiAuthority({ ...base, mode: LOOP_MODE.FLEET }).canApprove, false);
  assert.equal(createUiAuthority({ ...base, mode: LOOP_MODE.FLEET, reviewerToken: REVIEWER_TOKEN }).canApprove, true);
});

test("an authority chosen once is carried on the options; direct callers get one chosen once per options object", () => {
  const options = { root: "/nonexistent-root", host: "127.0.0.1", port: 0, mode: LOOP_MODE.FLEET };
  assert.equal(authorityOf(options), authorityOf(options));
  const chosen = withAuthority(options);
  assert.equal(withAuthority(chosen), chosen, "already chosen: no second choice");
  assert.equal(authorityOf(chosen), chosen.authority);
});

test("the server uses the authority on its options and never re-derives it from the mode", async () => {
  const state = { schemaVersion: 1, tasks: { "fake-task": makeTask("fake-task") }, archive: {} } as unknown as WorkflowState;
  const authority: UiAuthority = {
    mode: LOOP_MODE.LOCAL, remote: false, liveMaxAgeMs: 0, canApprove: true,
    readState: async () => state,
    readTask: (id, known) => known.tasks[id],
    gate: async () => ({ ok: false, error: "none" }),
    approve: async () => ({}), feedback: async () => ({}), resume: async () => ({}),
  };
  // `mode: fleet` on the options must be ignored once an authority is present.
  const handler = createUiHandler({ root: "/nonexistent-root", host: "127.0.0.1", port: 0, mode: LOOP_MODE.FLEET, authority });
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  try {
    const tasks = await (await fetch(`${base}/api/tasks`)).text();
    assert.match(tasks, /fake-task/);
    const home = await (await fetch(`${base}/`)).text();
    assert.match(home, /data-authority="local"/);
  } finally { await new Promise<void>((done) => server.close(() => done())); }
});

test("fleet operations spawn loop-entry with the same positional arguments; the reviewer token is only ever in the approve child's environment", async () => {
  const harness = fleetHarness(REVIEWER_TOKEN);
  try {
    const { authority, root } = harness;
    const state = await authority.readState();
    const task = authority.readTask("task-gated", state) as TaskState;
    await authority.gate(task, state, 0);
    await authority.integrationCommit?.("task-gated");
    await authority.resume("task-paused");
    await authority.feedback("task-gated", "split the plan", "reviewer note");
    await authority.approve("task-gated", "G0_confirm", "looks good");
    const calls = harness.calls();
    const argvOf = (action: string, id: string): string[] => [action, id, root, "", "", "", ""];
    assert.deepEqual(calls.map((call) => call.argv), [
      argvOf("tasks", ""),
      argvOf("gate", "task-gated"),
      argvOf("gate", "task-gated"),
      argvOf("resume-task", "task-paused"),
      argvOf("feedback", "task-gated"),
      argvOf("approve", "task-gated"),
    ]);
    assert.deepEqual(calls.map((call) => call.input), ["", "", "", "", JSON.stringify({ reason: "split the plan", source: "reviewer note" }), "looks good"]);
    assert.deepEqual(calls.map((call) => call.reviewer), [null, null, null, null, null, REVIEWER_TOKEN]);
    assert.ok(calls.every((call) => !JSON.stringify(call.argv).includes(REVIEWER_TOKEN)), "the token never appears in argv");
  } finally { harness.cleanup(); }
});

test("local operations run state.mjs with the same arguments as before", async () => {
  const harness = localHarness();
  try {
    const { authority, root } = harness;
    await authority.resume("task-paused");
    await authority.feedback("task-gated", "split the plan", "reviewer note");
    await authority.approve("task-gated", "G0_confirm", "looks good");
    assert.deepEqual(harness.calls().map((call) => call.argv), [
      ["task", "status", "task-paused", "--status", "active", "--root", root],
      ["task", "status", "task-gated", "--status", "active", "--mode", "audited", "--reason", "split the plan", "--source", "reviewer note", "--root", root],
      ["gate", "approve", "task-gated", "--gate", "G0_confirm", "--source", "looks good", "--root", root],
    ]);
    assert.ok(harness.calls().every((call) => call.reviewer === null));
  } finally { harness.cleanup(); }
});
