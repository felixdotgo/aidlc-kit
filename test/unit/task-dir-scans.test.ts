/** Scans and path checks that run without task state in hand must treat `<stamp>-<id>` directories as the task `<id>`. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const LIB = "dist/assets/.agents/aidlc/scripts/lib";
const TASKS_REL = ".agents/data/tasks";
const DEAD_PID = 2147483647;

const load = async (relative: string): Promise<any> => import(pathToFileURL(resolve(`${LIB}/${relative}`)).href);
const scratch = (): string => realpathSync(mkdtempSync(join(tmpdir(), "aidlc-task-dir-scan-")));

test("the lease scan finds a stamped task's assignment lock under the task id", async () => {
  const { collectLocalLeases } = await load("loop-leases.mjs");
  const root = scratch();
  try {
    const runtime = join(root, TASKS_REL, "20261201-1015-stamped-task/runtime");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "assignments.lock"), JSON.stringify({ pid: DEAD_PID, token: "lock" }));
    const scopes = (taskId?: string): string[] => collectLocalLeases(root, taskId === undefined ? {} : { taskId }).map((entry: any) => entry.scope);
    assert.ok(scopes().includes("assignments:stamped-task"));
    assert.ok(scopes("stamped-task").includes("assignments:stamped-task"));
    assert.equal(scopes("other-task").includes("assignments:stamped-task"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a lead artifact is read from the directory the task state records, and a path of another form is refused", async () => {
  const { leadArtifactDigest } = await load("loop-lead-artifacts.mjs");
  const root = scratch();
  try {
    mkdirSync(join(root, TASKS_REL, "20261201-1015-lead"), { recursive: true });
    writeFileSync(join(root, TASKS_REL, "20261201-1015-lead/intent.md"), "text");
    const stamped = { artifacts: { intent: `${TASKS_REL}/20261201-1015-lead/intent.md` } };
    assert.match(leadArtifactDigest({ root, taskId: "lead", task: stamped, name: "intent" }), /^[a-f0-9]{64}$/);
    const plain = { artifacts: { intent: `${TASKS_REL}/lead/intent.md` } };
    assert.throws(() => leadArtifactDigest({ root, taskId: "lead", task: plain, name: "intent" }), /Invalid canonical artifact path/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("intake does not pick an id that a stamped directory already carries", async () => {
  const { runIntake } = await load("loop-authority-shared.mjs");
  const root = scratch();
  try {
    mkdirSync(join(root, TASKS_REL, "20261201-1015-add-a-thing"), { recursive: true });
    const created: string[] = [];
    const primitives = {
      readTask: async (id: string) => (created.includes(id) ? { id, title: "Add a thing" } : null),
      createTask: async ({ taskId }: { taskId: string }) => { created.push(taskId); },
      listTakenIds: async () => [],
      assertIntakeAllowed: () => undefined,
    };
    const deriveIdentity = async () => ({ slug: "add-a-thing", title: "Add a thing" });
    const result = await runIntake({ root, mode: "local", deriveIdentity, primitives }, { requirement: "Add a thing" });
    assert.equal(result.taskId, "add-a-thing-2");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
