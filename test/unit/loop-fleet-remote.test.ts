import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-fleet-remote.mjs"));

test("remote adapter maps fenced service revisions and job IDs", async () => {
  const { createFleetRemoteRepository } = await load();
  const calls: Array<{ name: string; args: any }> = [];
  let revision = 1;
  const fleet: any = { features: {}, leads: {}, jobs: {} };
  const callTool = async ({ name, args }: any) => {
    calls.push({ name, args });
    if (name === "fleet_get") return { workspace: "demo", revision, fleet };
    if (name === "task_get") return { task: { id: "task-a", tasks: [] }, nextAction: { classification: "run_phase" }, revision: 5 };
    assert.equal(args.expectedRevision, revision);
    revision++;
    if (name === "run_claim") fleet.leads[args.taskId] = { epoch: 3, expiresAt: "2030-01-01T00:00:00Z" };
    if (name === "job_schedule") fleet.jobs[args.jobId] = { id: args.jobId, taskId: args.taskId, itemId: args.itemId, workerId: args.workerId, attempt: args.attempt, state: "ready" };
    if (name === "job_claim") { fleet.jobs[args.jobId].state = "leased"; fleet.jobs[args.jobId].epoch = 4; }
    return { workspace: "demo", revision, fleet };
  };
  const repo = createFleetRemoteRepository({ callTool, url: "http://service/mcp", token: "token", workspace: "demo", root: "/tmp/project", workerId: "worker-a" });
  const snapshot = await repo.readTask({ taskId: "task-a" });
  assert.equal(snapshot.revision, 5);
  const lead = await repo.claimLead({ taskId: "task-a", leaseMs: 300000, idempotencyKey: "claim-a" });
  assert.equal(lead.epoch, 3);
  const ownerToken = calls.find((call) => call.name === "run_claim")?.args.ownerToken;
  assert.ok(typeof ownerToken === "string" && ownerToken.length >= 32);
  const job = await repo.scheduleJob({ taskId: "task-a", itemId: "T1", workerId: "worker-a", leadEpoch: 3, baseCommit: "a".repeat(40), branch: "aidlc/task-a/T1", ownedPaths: ["src/a.ts"], agent: "codex", idempotencyKey: "job-a" });
  assert.equal(job.assignmentId, job.id);
  assert.equal(calls.find((call) => call.name === "job_schedule")?.args.ownerToken, ownerToken);
  const claimed = await repo.claimJob({ workerId: "worker-a", leaseMs: 300000, idempotencyKey: "claim-job" });
  assert.equal(claimed.epoch, 4);
  assert.equal(calls.find((call) => call.name === "task_get")?.args.clientProjectRoot, "/tmp/project");
  assert.ok(calls.every((call) => call.args.workspace === "demo"));
});

test("remote adapter uses fenced upsert after Git integration without approval", async () => {
  const { createFleetRemoteRepository } = await load();
  let sent: any;
  const callTool = async ({ name, args }: any) => {
    if (name === "fleet_get") return { revision: 1, fleet: { leads: {} } };
    if (name === "run_claim") return { fleet: { leads: { "task-a": { epoch: 3, expiresAt: "2030-01-01T00:00:00Z" } } } };
    if (name === "state_apply") { sent = args; return { revision: 9 }; }
    throw new Error(`Unexpected ${name}`);
  };
  const repo = createFleetRemoteRepository({ callTool, url: "http://service/mcp", token: "token", workspace: "demo", root: "/tmp/project" });
  await repo.claimLead({ taskId: "task-a", leaseMs: 300000 });
  const task = { id: "task-a", tasks: [{ id: "T1", status: "in_progress" }], evidence: [] };
  await repo.completeItem({ taskId: "task-a", itemId: "T1", job: { assignmentId: "job-a" }, integrated: { integrationCommit: "a".repeat(40), commitSha: "b".repeat(40) }, snapshot: { task, revision: 8 }, leadEpoch: 3 });
  assert.equal(sent.leadEpoch, 3); assert.equal(sent.expectedRevision, 8);
  assert.equal(sent.leadOwnerToken, repo.leadOwnerToken());
  assert.equal(sent.command.task.tasks[0].status, "done");
  assert.match(sent.command.task.evidence[0].source, /Git integration/);
  assert.ok(!sent.command.task.evidence.some((entry: any) => entry.kind === "approval"));
});

test("supervised run claim binds ownership and approved checkpoint", async () => {
  const { createFleetRemoteRepository } = await load();
  let revision = 0; const calls: Array<{ name: string; args: any }> = [];
  const fleet: any = { supervisors: {}, leads: {} };
  const callTool = async ({ name, args }: any) => {
    calls.push({ name, args });
    if (name === "fleet_get") return { revision, fleet };
    if (name === "supervisor_claim") fleet.supervisors[args.taskId] = { epoch: 7, expiresAt: "2030-01-01" };
    if (name === "run_claim") fleet.leads[args.taskId] = { epoch: 3, expiresAt: "2030-01-01" };
    revision++; return { revision, fleet };
  };
  const repo = createFleetRemoteRepository({ callTool, url: "http://service/mcp", token: "token", workspace: "demo", root: "/tmp/project" });
  await repo.claimSupervisor({ taskId: "task-a", leaseMs: 60000 });
  await repo.claimLead({ taskId: "task-a", leaseMs: 60000, expectedStateRevision: 4, expectedTaskDigest: "a".repeat(64), checkpoint: { status: "approved", snapshotId: "snap", approvalRevision: 4 } });
  const supervisor = calls.find((c) => c.name === "supervisor_claim")!.args;
  const run = calls.find((c) => c.name === "run_claim")!.args;
  assert.equal(run.supervisorEpoch, 7); assert.equal(run.supervisorOwnerToken, supervisor.ownerToken);
  assert.notEqual(run.ownerToken, supervisor.ownerToken); assert.equal(run.checkpointSnapshotId, "snap");
  assert.equal(run.checkpointApprovalRevision, 4); assert.equal(run.expectedStateRevision, 4);
});

test("listTasks reads every canonical task from the workspace state", async () => {
  const { createFleetRemoteRepository } = await load();
  const calls: Array<{ name: string; args: any }> = [];
  const callTool = async ({ name, args }: any) => {
    calls.push({ name, args });
    if (name === "state_get") return { workspace: "demo", revision: 4, state: { tasks: { "task-a": { id: "task-a" }, "task-b": { id: "task-b" } } } };
    throw new Error(`Unexpected ${name}`);
  };
  const repo = createFleetRemoteRepository({ callTool, url: "http://service/mcp", token: "token", workspace: "demo", root: "/tmp/project" });
  const tasks = await repo.listTasks();
  assert.deepEqual(tasks.map((entry: any) => entry.id).sort(), ["task-a", "task-b"]);
  assert.deepEqual(calls, [{ name: "state_get", args: { workspace: "demo" } }]);
  const broken = createFleetRemoteRepository({ callTool: async () => ({ state: {} }), url: "http://service/mcp", token: "token", workspace: "demo", root: "/tmp/project" });
  await assert.rejects(broken.listTasks(), /Invalid remote workspace state/);
});

test("remote adapter explains lease/claim FleetConflicts but keeps code, current, and the original text", async () => {
  const { createFleetRemoteRepository } = await load();
  const conflict = (message: string) => Object.assign(new Error(message), { code: "FLEET_CONFLICT", current: { revision: 9 } });
  let fail: Error | null = conflict("lead claim is held");
  const callTool = async ({ name }: any) => {
    if (name === "fleet_get") return { workspace: "demo", revision: 1, fleet: { features: {}, leads: {}, jobs: {} } };
    if (fail) throw fail;
    return { workspace: "demo", revision: 2, fleet: { features: {}, leads: { "task-a": { epoch: 1 } }, jobs: {} } };
  };
  const repo = createFleetRemoteRepository({ callTool, url: "http://service/mcp", token: "token", workspace: "demo", root: "/tmp/project" });
  await assert.rejects(repo.claimLead({ taskId: "task-a", leaseMs: 300000, idempotencyKey: "k" }), (error: any) => {
    assert.equal(error.code, "FLEET_CONFLICT");
    assert.equal(error.current.revision, 9);
    assert.match(error.message, /^Fleet conflict: another lead holds the lead lease \(run_claim\)/);
    assert.match(error.message, /Inspect: node \.agents\/aidlc\/scripts\/loop-entry\.mjs leases \(lead claim is held\)$/);
    return true;
  });
  // Non-lease conflicts and non-conflict errors pass through unchanged.
  fail = conflict("fleet revision conflict");
  await assert.rejects(repo.claimLead({ taskId: "task-a", leaseMs: 300000, idempotencyKey: "k2" }), (error: any) => error.message === "fleet revision conflict");
  fail = Object.assign(new Error("stale or expired lead claim"), { code: "OTHER" });
  await assert.rejects(repo.claimLead({ taskId: "task-a", leaseMs: 300000, idempotencyKey: "k3" }), (error: any) => error.message === "stale or expired lead claim");
});

const conflictError = () => Object.assign(new Error("revision moved"), { code: "FLEET_CONFLICT", current: { revision: 2 } });

/** A repository whose mutating tool always conflicts; `attempts` counts the conflicting calls. */
async function conflictingRepository(options: Record<string, unknown>) {
  const { createFleetRemoteRepository } = await load();
  const state = { attempts: 0, sleeps: [] as number[] };
  const callTool = async ({ name }: any) => {
    if (name === "fleet_get") return { revision: 1, fleet: { leads: {}, jobs: {} } };
    state.attempts++;
    throw conflictError();
  };
  const repo = createFleetRemoteRepository({ callTool, url: "http://service/mcp", token: "token", workspace: "demo", root: "/tmp/project", sleep: async (ms: number) => { state.sleeps.push(ms); }, ...options });
  return { repo, state };
}

test("revision retries are configurable, default to three attempts, and back off linearly", async () => {
  const { repo, state } = await conflictingRepository({ revisionRetries: 4 });
  await repo.claimLead({ taskId: "task-a", leaseMs: 60000 }).catch(() => {});
  assert.equal(state.attempts, 1, "claims are not retried");
  await assert.rejects(() => repo.renewJob({ assignmentId: "job", epoch: 1, leaseMs: 1000 }), /revision moved/);
  assert.equal(state.attempts, 1 + 5, "four retries after the first attempt");
  assert.deepEqual(state.sleeps, [50, 100, 150, 200]);
  const none = await conflictingRepository({ revisionRetries: 0 });
  await assert.rejects(() => none.repo.renewJob({ assignmentId: "job", epoch: 1, leaseMs: 1000 }), /revision moved/);
  assert.equal(none.state.attempts, 1);
  assert.deepEqual(none.state.sleeps, []);
  const standard = await conflictingRepository({});
  await assert.rejects(() => standard.repo.renewJob({ assignmentId: "job", epoch: 1, leaseMs: 1000 }), /revision moved/);
  assert.equal(standard.state.attempts, 3, "today's behaviour: three attempts in total");
  assert.deepEqual(standard.state.sleeps, [50, 100]);
});

test("resolveRevisionRetries reads AIDLC_FLEET_REVISION_RETRIES with a clear error", async () => {
  const { resolveRevisionRetries } = await load();
  assert.equal(resolveRevisionRetries({}), 2);
  assert.equal(resolveRevisionRetries({ AIDLC_FLEET_REVISION_RETRIES: "0" }), 0);
  assert.equal(resolveRevisionRetries({ AIDLC_FLEET_REVISION_RETRIES: "10" }), 10);
  for (const bad of ["11", "-1", "x", "1.5", " "]) {
    if (bad === " ") { assert.equal(resolveRevisionRetries({ AIDLC_FLEET_REVISION_RETRIES: bad }), 2); continue; }
    assert.throws(() => resolveRevisionRetries({ AIDLC_FLEET_REVISION_RETRIES: bad }), /AIDLC_FLEET_REVISION_RETRIES must be an integer from 0 to 10/, bad);
  }
});

type ToolCall = { name: string; args: any };
const waitRepo = async (handler: (name: string, args: any) => Promise<any>): Promise<{ repo: any; calls: ToolCall[] }> => {
  const { createFleetRemoteRepository } = await load();
  const calls: ToolCall[] = [];
  const callTool = async ({ name, args }: any) => {
    calls.push({ name, args });
    if (name === "fleet_get") return { revision: 7, fleet: { features: {}, leads: {}, jobs: {} } };
    return handler(name, args);
  };
  const repo = createFleetRemoteRepository({ callTool, url: "http://service/mcp", token: "token", workspace: "demo", root: "/tmp/project", workerId: "worker-a" });
  return { repo, calls };
};
const waitCalls = (calls: ToolCall[]) => calls.filter((call) => call.name === "workspace_wait");

test("waitForChange wakes on a reported change and defaults sinceRevision to the last observed read", async () => {
  const { repo, calls } = await waitRepo(async (_name, args) => ({ revision: args.sinceRevision + 1, changed: true }));
  await repo.listAllJobs();
  const started = Date.now();
  assert.deepEqual(await repo.waitForChange({ scope: "fleet", timeoutMs: 60000 }), { changed: true, revision: 8 });
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(waitCalls(calls).map((call) => call.args), [{ workspace: "demo", scope: "fleet", sinceRevision: 7, waitMs: 15000 }]);
});

test("waitForChange bounds each call by the remaining time and reports no change once it is used up", async () => {
  const { repo, calls } = await waitRepo(async (_name, args) => {
    await new Promise((done) => setTimeout(done, args.waitMs));
    return { revision: 3, changed: false };
  });
  const started = Date.now();
  assert.deepEqual(await repo.waitForChange({ scope: "state", sinceRevision: 3, timeoutMs: 120 }), { changed: false });
  assert.ok(Date.now() - started >= 110);
  const sent = waitCalls(calls);
  assert.ok(sent.length >= 1);
  assert.equal(sent[0]?.args.waitMs, 120);
  assert.ok(sent.every((call) => call.args.waitMs <= 120 && call.args.scope === "state" && call.args.sinceRevision === 3));
});

test("waitForChange falls back to sleeping on a service without workspace_wait, and stops asking", async () => {
  const { repo, calls } = await waitRepo(async (name) => { throw new Error(`Remote coordination RPC -32602: Tool ${name} not found`); });
  for (let round = 0; round < 2; round++) {
    const started = Date.now();
    assert.deepEqual(await repo.waitForChange({ scope: "state", sinceRevision: 1, timeoutMs: 80 }), { changed: false });
    assert.ok(Date.now() - started >= 70, "the remaining time is slept");
  }
  assert.equal(waitCalls(calls).length, 1);
});

test("waitForChange sleeps when the call fails or no revision is known, and keeps trying on the next wait", async () => {
  const { repo, calls } = await waitRepo(async () => { throw new Error("MCP HTTP 503: unavailable"); });
  const started = Date.now();
  assert.deepEqual(await repo.waitForChange({ scope: "fleet", timeoutMs: 60 }), { changed: false });
  assert.equal(waitCalls(calls).length, 0, "no revision observed yet: plain sleep");
  await repo.waitForChange({ scope: "fleet", sinceRevision: 2, timeoutMs: 60 });
  await repo.waitForChange({ scope: "fleet", sinceRevision: 2, timeoutMs: 60 });
  assert.equal(waitCalls(calls).length, 2);
  assert.ok(Date.now() - started >= 170);
});

test("an aborted signal ends waitForChange at once, during a pending call and during the fallback sleep", async () => {
  const { repo } = await waitRepo(() => new Promise(() => {}));
  const controller = new AbortController();
  const started = Date.now();
  const pending = repo.waitForChange({ scope: "fleet", sinceRevision: 1, timeoutMs: 60000, signals: [undefined, controller.signal] });
  setTimeout(() => controller.abort(), 30);
  assert.deepEqual(await pending, { changed: false });
  assert.ok(Date.now() - started < 1000);
  const { waitForChangeOrSleep } = await load();
  const sleeping = new AbortController();
  setTimeout(() => sleeping.abort(), 30);
  const plain = Date.now();
  await waitForChangeOrSleep({}, { scope: "fleet", timeoutMs: 60000, signals: [sleeping.signal] });
  assert.ok(Date.now() - plain < 1000);
});
