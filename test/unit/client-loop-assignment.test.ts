import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { adapters } from "../../src/adapters.js";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const store = await import(pathToFileURL(join(scripts, "lib/assignment-store.mjs")).href);
const stateStore = await import(pathToFileURL(join(scripts, "lib/store.mjs")).href);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "aidlc-client-loop-"));
  cpSync(resolve("dist/assets/.agents/aidlc"), join(root, ".agents/aidlc"), { recursive: true });
  mkdirSync(join(root, ".agents/data/state"), { recursive: true });
  const taskId = "client-task";
  const task = { id: taskId, title: "Feature", type: "infra", phase: "build", gate: "G2_codereview", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—", artifacts: { intent: `.agents/data/tasks/${taskId}/intent.md`, design: `.agents/data/tasks/${taskId}/design.md`, workplan: `.agents/data/tasks/${taskId}/workplan.md` }, decisions: [], tasks: [{ id: "api", label: "API", area: "root", status: "todo" }, { id: "ui", label: "UI", area: "root", status: "todo", dependsOn: ["api"] }, { id: "docs", label: "Docs", area: "root", status: "todo" }], evidence: [], createdAt: "2026-10-22T00:00:00.000Z", updatedAt: "2026-10-22T00:00:00.000Z" };
  writeFileSync(join(root, ".agents/data/state/aidlc-state.json"), JSON.stringify({ schemaVersion: 4, tasks: { [taskId]: task }, archive: {} }));
  return { root, taskId };
}

test("client instructions keep gates in the conversation and use native workers", () => {
  for (const adapter of adapters) {
    const text = adapter.files().map((file) => file.content).join("\n");
    assert.match(text, /current client conversation/);
    assert.match(text, /native collaboration\/delegation/);
    assert.match(text, /assignment\.mjs reconcile/);
    assert.doesNotMatch(text, /loop\.mjs run/);
  }
});

test("local claims reject dependencies, overlap and duplicate dispatch; canonical completion reconciles", () => {
  const { root, taskId } = fixture();
  try {
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "ui", workerId: "worker-ui", ownedPaths: ["src/ui"] }), /prerequisite/);
    const api = store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "worker-api", ownedPaths: ["src/api"] });
    assert.equal(api.state, "leased");
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "worker-api-2", ownedPaths: ["src/other"] }), /already leased/);
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "docs", workerId: "worker-docs", ownedPaths: ["src/api/index.ts"] }), /overlaps/);
    const docs = store.claimLocalAssignment(root, { taskId, itemId: "docs", workerId: "worker-docs", ownedPaths: ["docs"] });
    assert.notEqual(api.id, docs.id);
    store.heartbeatLocalAssignment(root, taskId, api.id, 5000, "native-session");
    assert.throws(() => store.reportLocalAssignment(root, taskId, api.id, { changedPaths: ["src/ui/index.ts"] }), /outside assignment scope/);
    const reported = store.reportLocalAssignment(root, taskId, api.id, { checkpoint: "API built", changedPaths: ["src/api/index.ts"] });
    assert.equal(reported.state, "reported");
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "retry", ownedPaths: ["src/api"] }), /unresolved/);
    const raw = stateStore.loadState(root);
    raw.tasks[taskId].tasks[0].status = "done";
    stateStore.saveState(root, raw);
    assert.equal(store.reconcileLocalAssignments(root, taskId).assignments.find((entry: { id: string }) => entry.id === api.id).state, "integrated");
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "retry", ownedPaths: ["src/api"] }), /not dispatchable/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("claim errors name the blocking assignment, worker, paths, expiry, and the reconcile/release commands", () => {
  const { root, taskId } = fixture();
  try {
    const api = store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "worker-api", ownedPaths: ["src/api"] });
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "w2", ownedPaths: ["src/other"] }), (error: any) => {
      assert.match(error.message, new RegExp(`^Item already leased: api: claimed by assignment ${api.id} \\(item api, worker worker-api, paths src/api, state leased: claim held, claim expires ${api.leaseExpiresAt}\\)`));
      assert.match(error.message, new RegExp(`assignment\\.mjs release ${taskId} ${api.id} to drop the claim \\(discards`));
      return true;
    });
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "docs", workerId: "w3", ownedPaths: ["src/api/x"] }), new RegExp(`Owned path overlaps active assignment: src/api/x: held by assignment ${api.id} .*worker worker-api`));
    store.reportLocalAssignment(root, taskId, api.id, { changedPaths: ["src/api/a.ts"] });
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "w2", ownedPaths: ["src/api"] }), new RegExp(`Item has unresolved assignment; reconcile before retry: api: assignment ${api.id} .*state reported: worker reported; awaiting integration.*assignment\\.mjs reconcile ${taskId}`));
    assert.throws(() => store.heartbeatLocalAssignment(root, taskId, api.id, 5000), new RegExp(`Assignment is not leased: assignment ${api.id} .*state reported.*assignment\\.mjs reconcile ${taskId}`));
    assert.throws(() => store.reportLocalAssignment(root, taskId, "missing-id", {}), /Assignment is not leased; reconcile before reporting: assignment missing-id does not exist .*assignment\.mjs show client-task/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("show reports an overdue claim as expired without writing; a mutation persists it as uncertain", () => {
  const { root, taskId } = fixture();
  try {
    const api = store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "worker-api", ownedPaths: ["src/api"], leaseMs: 1000 });
    const path = store.assignmentPath(root, taskId);
    assert.equal(path, join(root, ".agents/data/tasks", taskId, "runtime", "assignments.json"));
    const raw = JSON.parse(readFileSync(path, "utf8"));
    raw.assignments[0].leaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(path, JSON.stringify(raw));
    const before = readFileSync(path, "utf8");
    const shown = store.showLocalAssignments(root, taskId).assignments[0];
    assert.equal(shown.state, "leased");
    assert.equal(shown.effectiveState, "expired");
    assert.equal(shown.stateLabel, "claim expired; needs reconcile");
    assert.equal(readFileSync(path, "utf8"), before);
    assert.throws(() => store.heartbeatLocalAssignment(root, taskId, api.id, 5000), /state uncertain: expired or outcome unknown/);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).assignments[0].state, "leased", "a failed mutation does not persist");
    store.reconcileLocalAssignments(root, taskId);
    assert.equal(store.showLocalAssignments(root, taskId).assignments[0].effectiveState, "uncertain");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("assignment lock is a v2 holder; a stale v1 lock is reclaimed and a recent corrupt one fails closed", () => {
  const { root, taskId } = fixture();
  try {
    const lock = store.assignmentPath(root, taskId, ".lock");
    mkdirSync(join(root, ".agents/data/tasks", taskId, "runtime"), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: "dead" }));
    store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "worker-api", ownedPaths: ["src/api"] });
    assert.equal(existsSync(lock), false, "the lock is released after the mutation");
    writeFileSync(lock, "{corrupt");
    assert.throws(() => store.reconcileLocalAssignments(root, taskId), /Corrupt lock file .*\.lock \(modified .* ago\); .*leases --clear-stale/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("integration commit is recorded only on reported or integrated claims and never changes state", () => {
  const { root, taskId } = fixture();
  try {
    const sha = "a".repeat(40);
    const api = store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "worker-api", ownedPaths: ["src/api"] });
    assert.throws(() => store.recordLocalIntegration(root, taskId, api.id, sha), /reported or integrated/);
    store.reportLocalAssignment(root, taskId, api.id, { commit: "b".repeat(40), changedPaths: ["src/api/index.ts"] });
    assert.throws(() => store.recordLocalIntegration(root, taskId, api.id, "HEAD"), /Invalid integration commit/);
    assert.throws(() => store.recordLocalIntegration(root, taskId, api.id, "--output=x"), /Invalid integration commit/);
    const recorded = store.recordLocalIntegration(root, taskId, api.id, sha);
    assert.equal(recorded.state, "reported");
    assert.equal(recorded.integrationCommit, sha);
    assert.equal(store.showLocalAssignments(root, taskId).assignments[0].integrationCommit, sha);
    assert.throws(() => store.recordLocalIntegration(root, taskId, "missing", sha), /reported or integrated/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("expired claim becomes uncertain and needs explicit release before retry", () => {
  const { root, taskId } = fixture();
  try {
    const claim = store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "worker-api", ownedPaths: ["src/api"] });
    const path = store.assignmentPath(root, taskId);
    const record = JSON.parse(readFileSync(path, "utf8"));
    record.assignments[0].leaseExpiresAt = "2020-01-01T00:00:00.000Z";
    writeFileSync(path, JSON.stringify(record));
    assert.equal(store.reconcileLocalAssignments(root, taskId).assignments[0].state, "uncertain");
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "retry", ownedPaths: ["src/api"] }), /unresolved/);
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "docs", workerId: "other", ownedPaths: ["src/api/index.ts"] }), /overlaps/);
    store.releaseLocalAssignment(root, taskId, claim.id);
    assert.equal(store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "retry", ownedPaths: ["src/api"] }).attempt, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("assignment command works on installed assets and symlink paths fail closed", () => {
  const { root, taskId } = fixture();
  try {
    const path = join(root, ".agents/data/tasks", taskId);
    mkdirSync(path, { recursive: true });
    symlinkSync(join(root, "missing"), join(path, "runtime"));
    assert.throws(() => store.showLocalAssignments(root, taskId), /symlink/);
    rmSync(join(path, "runtime"));
    const output = execFileSync(process.execPath, [join(scripts, "assignment.mjs"), "claim", taskId, "api", "--worker", "native-worker", "--paths", "src/api", "--root", root], { encoding: "utf8" });
    assert.equal(JSON.parse(output).result.itemId, "api");
    const result = spawnSync(process.execPath, [join(scripts, "assignment.mjs"), "claim", taskId, "api", "--worker", "other", "--paths", "src/api", "--root", root], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /already leased/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a pre-runtime assignments file is not read, and the first mutation moves it under runtime/", () => {
  const { root, taskId } = fixture();
  try {
    const legacy = join(root, ".agents/data/loop/assignments", `${taskId}.json`);
    const now = new Date().toISOString();
    mkdirSync(join(root, ".agents/data/loop/assignments"), { recursive: true });
    writeFileSync(legacy, JSON.stringify({ schemaVersion: 1, taskId, assignments: [{ id: "legacy-1", taskId, itemId: "api", workerId: "old", ownedPaths: ["src/api"], attempt: 1, state: "reported", leaseExpiresAt: now, createdAt: now, updatedAt: now }] }));
    assert.equal(store.assignmentReadPath(root, taskId), store.assignmentPath(root, taskId), "reads never consult the old location");
    assert.deepEqual(store.showLocalAssignments(root, taskId).assignments, [], "legacy-only data is invisible until migrated");
    assert.equal(existsSync(store.assignmentPath(root, taskId)), false, "a read never migrates");
    assert.throws(() => store.claimLocalAssignment(root, { taskId, itemId: "api", workerId: "worker-api", ownedPaths: ["src/api"] }), /unresolved assignment/);
    assert.equal(existsSync(legacy), false, "the mutation moved the record first");
    assert.equal(JSON.parse(readFileSync(store.assignmentPath(root, taskId), "utf8")).assignments[0].id, "legacy-1");
    assert.equal(store.assignmentReadPath(root, taskId), store.assignmentPath(root, taskId));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
