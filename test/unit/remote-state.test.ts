import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { applyPlan, planInit } from "../../src/installer.js";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const { runRemoteState, runRemoteReview, runRemoteFeature, runRemoteLease, readIntegrationCommit } = await import(pathToFileURL(resolve(scripts, "remote-state.mjs")).href);
const { callRemoteTool, createRemoteReviewerClient, createRemoteStateClient, remoteConfig, reviewerConfig } = await import(pathToFileURL(resolve(scripts, "lib/remote-state-client.mjs")).href);

test("remote lifecycle keeps the server response canonical and requires a revisioned write", async () => {
  let revision = 0;
  const state: any = { schemaVersion: 4, tasks: {}, archive: {} };
  const client: any = {
    get: async () => ({ revision, state: structuredClone(state) }),
    apply: async (expected: number, id: string, task: any) => {
      assert.equal(expected, revision);
      assert.equal(id, "fleet-task");
      state.tasks[id] = structuredClone(task);
      revision += 1;
      return { revision, state: structuredClone(state), nextActions: { [id]: { classification: "run_phase" } } };
    }
  };
  const created = await runRemoteState(["task", "create", "fleet-task", "--title", "Fleet task"], client, "/tmp/project");
  assert.equal(created.result.revision, 1);
  assert.equal(created.nextAction.classification, "run_phase");
  const next = await runRemoteState(["task", "next", "fleet-task"], client, "/tmp/project");
  assert.equal(next.result.phase, "clarify");
  assert.match(next.nextAction.command, /remote-state\.mjs"? phase context/);
  assert.doesNotMatch(next.nextAction.command, /--root/);
  await assert.rejects(() => runRemoteState(["gate", "approve", "fleet-task"], client, "/tmp/project"), /reviewer-only/);
});

test("remote lifecycle fails closed when canonical state is unavailable", async () => {
  await assert.rejects(() => runRemoteState(["task", "next", "fleet-task"], { get: async () => { throw new Error("outage"); } } as any, "/tmp/project"), /outage/);
  assert.throws(() => remoteConfig({ AIDLC_FLEET_URL: "http://localhost/mcp" } as any), /requires/);
  assert.throws(() => reviewerConfig({ AIDLC_FLEET_URL: "http://localhost/mcp" } as any), /requires/);
});

test("reviewer approves only the exact current gate snapshot", async () => {
  const task = { id: "fleet-task", gate: "G1_review", status: "blocked_on_user" };
  let approvals = 0;
  const client: any = {
    get: async () => ({ revision: 5, state: { tasks: { "fleet-task": task } } }),
    inbox: async () => [{ id: "snapshot-4", taskId: "fleet-task", stateRevision: 4, gate: "G1_review" }],
    approve: async (revision: number, id: string, snapshot: string, source: string) => {
      assert.deepEqual([revision, id, snapshot, source], [5, "fleet-task", "snapshot-4", "approve"]);
      approvals += 1;
      return { revision: 6, state: { tasks: { "fleet-task": { ...task, phase: "build", status: "active" } } }, nextActions: { "fleet-task": { classification: "run_phase" } } };
    }
  };
  assert.equal((await runRemoteReview(["gate", "inbox"], client)).result.length, 1);
  await assert.rejects(() => runRemoteReview(["gate", "approve", "fleet-task", "--snapshot", "stale", "--source", "approve"], client), /stale/);
  assert.equal(approvals, 0);
  const approved = await runRemoteReview(["gate", "approve", "fleet-task", "--snapshot", "snapshot-4", "--source", "approve"], client);
  assert.equal(approved.result.revision, 6);
  assert.equal(approvals, 1);
});

test("MCP client rejects tool errors and never treats them as success", async () => {
  const fetchImpl: any = async (_url: string, options: any) => {
    const id = JSON.parse(options.body).id;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "REVISION_CONFLICT", message: "stale" }) }] } }), { headers: { "content-type": "application/json" } });
  };
  await assert.rejects(() => callRemoteTool({ url: "http://localhost/mcp", token: "test" }, "state_get", {}, fetchImpl), /stale/);
});

test("remote wrap lesson disposition and closure mutate only the leased task", async () => {
  let revision = 3;
  const task: any = { id: "fleet-task", title: "Fleet task", type: "infra", phase: "wrap", gate: "none", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—", artifacts: { intent: ".agents/data/tasks/fleet-task/intent.md", design: ".agents/data/tasks/fleet-task/design.md", workplan: ".agents/data/tasks/fleet-task/workplan.md" }, decisions: [], tasks: [], evidence: [], createdAt: "2026-10-22T00:00:00.000Z", updatedAt: "2026-10-22T00:00:00.000Z" };
  const state: any = { schemaVersion: 4, tasks: { "fleet-task": task }, archive: {} };
  const client: any = { get: async () => ({ revision, state: structuredClone(state) }), apply: async (expected: number, id: string, candidate: any) => { assert.equal(expected, revision); assert.equal(id, "fleet-task"); state.tasks[id] = structuredClone(candidate); revision++; return { revision, state: structuredClone(state), nextActions: { [id]: { classification: "run_phase" } } }; } };
  const lesson = await runRemoteState(["lesson", "none", "fleet-task", "--reason", "No reusable lesson", "--source", "lead review"], client, resolve("."));
  assert.equal(lesson.result.task.lessonDisposition.status, "none");
  const closed = await runRemoteState(["task", "close", "fleet-task", "--reason", "stopped", "--source", "user request"], client, resolve("."));
  assert.equal(closed.result.task.status, "closed");
});

test("feature manifest is revisioned remotely and ready derives from remote lifecycle", async () => {
  let revision = 0;
  let feature: any = null;
  const client: any = {
    featureGet: async () => ({ revision, feature: structuredClone(feature) }),
    featureApply: async (expected: number, candidate: any) => { assert.equal(expected, revision); feature = structuredClone(candidate); feature.revision = 1; revision++; return { revision, fleet: { features: { "login": feature } } }; },
    featureReady: async () => ({ stateRevision: 9, items: [{ taskId: "a", ready: false, blockers: [] }, { taskId: "b", ready: true, blockers: [] }] }),
    get: async () => ({ revision: 9, state: { tasks: { a: { featureId: "login" }, b: { featureId: "login" } }, archive: {} } })
  };
  const created = await runRemoteFeature(["feature", "create", "login", "--branch", "feature/login", "--tasks", "a,b"], client);
  assert.equal(created.result.feature.tasks.length, 2);
  await runRemoteFeature(["feature", "link", "login", "b", "--depends-on", "a"], client);
  const ready = await runRemoteFeature(["feature", "ready", "login"], client);
  assert.equal(ready.result.items.find((item: any) => item.taskId === "b").ready, true);
});

test("feature bootstrap creates task records with membership before manifest", async () => {
  const state: any = { schemaVersion: 4, tasks: {}, archive: {} };
  const client: any = {
    get: async () => ({ revision: 0, state: structuredClone(state) }),
    featureGet: async () => ({ revision: 0, feature: null }),
    apply: async (_revision: number, id: string, task: any) => { state.tasks[id] = structuredClone(task); return { revision: 1, state: structuredClone(state), nextActions: { [id]: { classification: "run_phase" } } }; }
  };
  const result = await runRemoteState(["task", "create", "task-a", "--title", "A", "--feature", "login"], client, resolve("."));
  assert.equal(result.result.task.featureId, "login");
});

test("phase packet uses the remote task snapshot", async () => {
  const task: any = { id: "remote-packet", title: "Remote phase packet", type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—", artifacts: { intent: ".agents/data/tasks/remote-packet/intent.md", design: ".agents/data/tasks/remote-packet/design.md", workplan: ".agents/data/tasks/remote-packet/workplan.md" }, decisions: [], tasks: [], evidence: [], createdAt: "2026-10-22T00:00:00.000Z", updatedAt: "2026-10-22T00:00:00.000Z" };
  const client: any = { get: async () => ({ revision: 7, state: { schemaVersion: 4, tasks: { "remote-packet": task }, archive: {} } }) };
  const root = await mkdtemp(join(tmpdir(), "aidlc-remote-packet-"));
  try {
    applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false }));
    const packet = await runRemoteState(["phase", "context", "remote-packet"], client, root);
    assert.equal(packet.result.canonicalRevision, 7);
    assert.match(packet.result.content, /Remote phase packet/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("lead can claim before task creation and release the fenced epoch", async () => {
  let revision = 0;
  const client: any = {
    fleetGet: async () => ({ revision, fleet: { leads: {} } }),
    runClaim: async (expected: number, taskId: string, leaseMs: number) => { assert.deepEqual([expected, taskId, leaseMs], [0, "task-a", 300000]); revision++; return { revision, fleet: { leads: { "task-a": { epoch: 2, expiresAt: "2026-10-22T12:00:00.000Z" } } } }; },
    runRelease: async (expected: number, taskId: string, epoch: number) => { assert.deepEqual([expected, taskId, epoch], [1, "task-a", 2]); revision++; return { revision }; }
  };
  const claimed = await runRemoteLease(["run", "claim", "task-a"], client);
  assert.equal(claimed.result.epoch, 2);
  const released = await runRemoteLease(["run", "release", "task-a", "--epoch", "2"], client);
  assert.equal(released.result.released, true);
  await assert.rejects(() => runRemoteLease(["run", "claim", "task-a", "--lease-ms", "5"], client), /60000/);
});

test("G2 reviewer verifies remote integration ref and passes exact snapshot SHA", async () => {
  const sha = "a".repeat(40);
  let approvals = 0;
  const client: any = {
    get: async () => ({ revision: 8, state: { tasks: { build: { gate: "G2_codereview", status: "blocked_on_user" } } } }),
    inbox: async () => [{ id: "g2-snapshot", taskId: "build", gate: "G2_codereview", integrationCommit: sha }],
    approve: async (revision: number, taskId: string, snapshot: string, source: string, commit: string) => { assert.deepEqual([revision, taskId, snapshot, source, commit], [8, "build", "g2-snapshot", "approve", sha]); approvals++; return { revision: 9, state: { tasks: { build: { phase: "wrap" } } } }; }
  };
  await assert.rejects(() => runRemoteReview(["gate", "approve", "build", "--snapshot", "g2-snapshot", "--source", "approve"], client, { readRemoteRef: async () => "b".repeat(40) }), /changed/);
  assert.equal(approvals, 0);
  await runRemoteReview(["gate", "approve", "build", "--snapshot", "g2-snapshot", "--source", "approve"], client, { readRemoteRef: async () => sha });
  assert.equal(approvals, 1);
});

test("Git integration ref check uses argument array and rejects missing ref", async () => {
  const sha = "f".repeat(40);
  const config = { projectRoot: "/tmp/project", integrationBranch: "feature/login", gitRemote: "origin" };
  const actual = await readIntegrationCommit(config, async (binary: string, args: string[], options: any) => {
    assert.equal(binary, "git");
    assert.deepEqual(args, ["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/feature/login"]);
    assert.equal(options.cwd, "/tmp/project");
    return { stdout: `${sha}\trefs/heads/feature/login\n` };
  });
  assert.equal(actual, sha);
  await assert.rejects(() => readIntegrationCommit(config, async () => ({ stdout: "" })), /missing or ambiguous/);
});

test("G2 lead snapshot includes live integration commit", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "aidlc-g2-"));
  try {
    const reviewFile = resolve(directory, "review.txt");
    await writeFile(reviewFile, "Reviewed integrated change");
    const sha = "c".repeat(40);
    const client: any = {
      get: async () => ({ revision: 11, state: { tasks: { build: { gate: "G2_codereview", status: "blocked_on_user" } } } }),
      snapshot: async (revision: number, taskId: string, gate: string, text: string, commit: string) => {
        assert.deepEqual([revision, taskId, gate, text, commit], [11, "build", "G2_codereview", "Reviewed integrated change", sha]);
        return { id: "snapshot", integrationCommit: commit };
      }
    };
    const result = await runRemoteState(["gate", "snapshot", "build", "--gate", "G2_codereview", "--review-file", reviewFile], client, directory, { readRemoteRef: async () => sha });
    assert.equal(result.result.integrationCommit, sha);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("G0 and G1 snapshots do not require Git integration configuration", async () => {
  const directory = await mkdtemp(resolve(tmpdir(), "aidlc-early-gate-"));
  try {
    const reviewFile = resolve(directory, "review.txt");
    await writeFile(reviewFile, "Review content");
    for (const gate of ["G0_confirm", "G1_review"]) {
      const client: any = {
        get: async () => ({ revision: 1, state: { tasks: { task: { gate, status: "blocked_on_user" } } } }),
        snapshot: async (_revision: number, _id: string, actualGate: string, _text: string, commit: string | undefined) => { assert.equal(actualGate, gate); assert.equal(commit, undefined); return { gate }; }
      };
      const result = await runRemoteState(["gate", "snapshot", "task", "--gate", gate, "--review-file", reviewFile], client, directory, { readRemoteRef: async () => { throw new Error("Git must not be read"); } });
      assert.equal(result.result.gate, gate);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("fleet lead records baseCommit on create and finalCommit on transition to done", async () => {
  const sh = (cwd: string, args: string[]) => execFileSync("git", ["-c", "user.name=aidlc", "-c", "user.email=aidlc@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const repo = await mkdtemp(resolve(tmpdir(), "aidlc-remote-commits-"));
  try {
    sh(repo, ["init", "-q"]); sh(repo, ["commit", "-q", "--allow-empty", "-m", "initial"]);
    const head = sh(repo, ["rev-parse", "HEAD"]);
    let revision = 0;
    const state: any = { schemaVersion: 4, tasks: {}, archive: {} };
    const client: any = {
      get: async () => ({ revision, state: structuredClone(state) }),
      apply: async (expected: number, id: string, task: any) => { assert.equal(expected, revision); state.tasks[id] = structuredClone(task); revision += 1; return { revision, state: structuredClone(state), nextActions: { [id]: { classification: "run_phase" } } }; }
    };
    const outside = await runRemoteState(["task", "create", "plain-task", "--title", "No repository"], client, "/tmp/aidlc-missing-project");
    assert.equal("baseCommit" in outside.result.task, false);
    const explicit = await runRemoteState(["task", "create", "explicit-task", "--title", "Explicit base", "--base-commit", "abcdef1"], client, "/tmp/aidlc-missing-project");
    assert.equal(explicit.result.task.baseCommit, "abcdef1");
    await assert.rejects(() => runRemoteState(["task", "create", "bad-task", "--title", "Bad base", "--base-commit", "nope"], client, repo), /Invalid baseCommit/);
    const created = await runRemoteState(["task", "create", "fleet-task", "--title", "Fleet task"], client, repo);
    assert.equal(created.result.task.baseCommit, head);
    assert.equal(created.result.task.finalCommit, undefined);

    const wrap = state.tasks["fleet-task"];
    wrap.phase = "wrap"; wrap.gate = "none"; wrap.lessonDisposition = { status: "none", reason: "fixture", source: "unit test", recordedAt: "2026-10-22T00:00:01.000Z" };
    await assert.rejects(() => runRemoteState(["task", "transition", "fleet-task", "--mode", "audited", "--reason", "r", "--source", "s", "--to", "clarify", "--final-commit", head], client, repo), /--final-commit is only accepted with --to done/);
    const done = await runRemoteState(["task", "transition", "fleet-task", "--mode", "audited", "--reason", "finished", "--source", "lead", "--to", "done"], client, repo);
    assert.equal(done.result.task.status, "done");
    assert.equal(done.result.task.baseCommit, head);
    assert.equal(done.result.task.finalCommit, head);
    assert.equal(state.tasks["fleet-task"].finalCommit, head);

    const explicitTask = state.tasks["explicit-task"];
    explicitTask.phase = "wrap"; explicitTask.gate = "none"; explicitTask.lessonDisposition = { status: "none", reason: "fixture", source: "unit test", recordedAt: "2026-10-22T00:00:01.000Z" };
    const overridden = await runRemoteState(["task", "transition", "explicit-task", "--mode", "audited", "--reason", "finished", "--source", "lead", "--to", "done", "--final-commit", "0123456789abcdef"], client, "/tmp/aidlc-missing-project");
    assert.equal(overridden.result.task.finalCommit, "0123456789abcdef");
  } finally { await rm(repo, { recursive: true, force: true }); }
});

const parityClient = (state: any, applied: Array<[number, string, any]> = []) => {
  let revision = 0;
  return {
    get: async () => ({ revision, state: structuredClone(state) }),
    apply: async (expected: number, id: string, task: any) => {
      assert.equal(expected, revision);
      applied.push([expected, id, structuredClone(task)]);
      state.tasks[id] = structuredClone(task);
      revision += 1;
      return { revision, state: structuredClone(state), nextActions: { [id]: { classification: "run_phase" } } };
    }
  } as any;
};
const parityTask = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: id, type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—",
  artifacts: {}, decisions: [], tasks: [], evidence: [], createdAt: "2026-10-22T00:00:00.000Z", updatedAt: "2026-10-22T00:00:00.000Z", ...extra
});

test("remote task create normalises the title like the local CLI", async () => {
  const state: any = { schemaVersion: 4, tasks: {}, archive: {} };
  const created = await runRemoteState(["task", "create", "norm-task", "--title", "## **Bold** heading\nsecond line", "--base-commit", "abcdef1"], parityClient(state), "/tmp/aidlc-missing-project");
  assert.equal(created.result.task.title, "Bold heading");
  const long = await runRemoteState(["task", "create", "long-task", "--title", `${"word ".repeat(40)}`.trim(), "--base-commit", "abcdef1"], parityClient(state), "/tmp/aidlc-missing-project");
  assert.ok(long.result.task.title.length <= 100);
});

test("remote task create rejects duplicate and case-colliding ids with the local messages", async () => {
  const state: any = { schemaVersion: 4, tasks: { Existing: parityTask("Existing") }, archive: {} };
  await assert.rejects(() => runRemoteState(["task", "create", "Existing", "--title", "T"], parityClient(state), "/tmp/aidlc-missing-project"), /Task already exists: Existing; use task next Existing to resume it/);
  await assert.rejects(() => runRemoteState(["task", "create", "existing", "--title", "T"], parityClient(state), "/tmp/aidlc-missing-project"), /Task id collides case-insensitively with existing task: Existing/);
});

test("remote task create honours --switch-from and records the diagnostic on the acknowledged task", async () => {
  const state: any = { schemaVersion: 4, tasks: { Busy: parityTask("Busy") }, archive: {} };
  const applied: Array<[number, string, any]> = [];
  const client = parityClient(state, applied);
  await assert.rejects(() => runRemoteState(["task", "create", "next-task", "--title", "T", "--switch-from", "ghost"], client, "/tmp/aidlc-missing-project"), /--switch-from must name only actionable task\(s\); not actionable: ghost/);
  assert.equal(applied.length, 0);
  const created = await runRemoteState(["task", "create", "next-task", "--title", "T", "--switch-from", "busy", "--base-commit", "abcdef1"], client, "/tmp/aidlc-missing-project");
  assert.deepEqual(applied.map(([revision, id]) => [revision, id]), [[0, "next-task"], [1, "Busy"]]);
  assert.equal(created.result.revision, 2);
  const prior = state.tasks.Busy;
  assert.equal(prior.evidence.at(-1).source, "task create next-task");
  assert.match(prior.evidence.at(-1).detail, /Switch acknowledged: created next-task while Busy was actionable; Busy keeps its state — resume with task next Busy/);
});

test("remote task status rejects blocked_on_user at a gateless wrap like the local CLI", async () => {
  const state: any = { schemaVersion: 4, tasks: { wrapped: parityTask("wrapped", { phase: "wrap", gate: "none" }) }, archive: {} };
  await assert.rejects(
    () => runRemoteState(["task", "status", "wrapped", "--status", "blocked_on_user"], parityClient(state), "/tmp/aidlc-missing-project"),
    /Phase wrap has no human gate; continue wrap and finish with task transition --to done or task archive/
  );
});

test("remote task status shares the local audit rules and recovers a gateless wrap wait", async () => {
  const state: any = { schemaVersion: 4, tasks: { work: parityTask("work"), waiting: parityTask("waiting", { phase: "wrap", gate: "none", status: "blocked_on_user" }) }, archive: {} };
  await assert.rejects(() => runRemoteState(["task", "status", "work", "--status", "paused"], parityClient(state), "/tmp/aidlc-missing-project"), /Pausing an active task requires --mode audited, --reason, and --source/);
  await assert.rejects(() => runRemoteState(["task", "status", "work", "--status", "bogus"], parityClient(state), "/tmp/aidlc-missing-project"), /task status requires an active task id and --status active\|blocked_on_user\|paused/);
  const paused = await runRemoteState(["task", "status", "work", "--status", "paused", "--mode", "audited", "--reason", "r", "--source", "s"], parityClient(state), "/tmp/aidlc-missing-project");
  assert.equal(paused.result.task.status, "paused");
  const recovered = await runRemoteState(["task", "status", "waiting", "--status", "active"], parityClient(state), "/tmp/aidlc-missing-project");
  assert.equal(recovered.result.task.status, "active");
});

test("remote item, decision and evidence mutations use the shared local rules", async () => {
  const state: any = { schemaVersion: 4, tasks: { multi: parityTask("multi", { areas: ["a", "b"] }) }, archive: {} };
  const run = (...argv: string[]) => runRemoteState(argv, parityClient(state), "/tmp/aidlc-missing-project");
  await assert.rejects(() => run("task", "item", "multi", "i1", "--status", "bogus"), /task item requires active task id, item id, and valid --status/);
  await assert.rejects(() => run("decision", "set", "multi", "d1", "--status", "bogus"), /decision set requires active task id, decision id, and valid --status/);
  await assert.rejects(() => run("evidence", "add", "multi", "--kind", "approval", "--result", "pass"), /evidence add requires active task id, non-approval --kind/);
  await assert.rejects(() => run("evidence", "add", "multi", "--kind", "test", "--result", "pass"), /Test and lint evidence for multi-area tasks requires --area/);
  await assert.rejects(() => run("evidence", "add", "multi", "--kind", "test", "--result", "pass", "--area", "zzz"), /Evidence area must belong to task\.areas: zzz/);
  const item = await run("task", "item", "multi", "i1", "--status", "todo", "--owns", "src");
  assert.deepEqual(item.result.task.tasks, [{ id: "i1", label: "i1", status: "todo", ownedPaths: ["src"] }]);
  const evidence = await run("evidence", "add", "multi", "--kind", "test", "--result", "pass", "--area", "a");
  assert.equal(evidence.result.task.evidence.at(-1).source, "fleet lead");
});

const toolReply = (id: string, value: unknown, isError = false) => new Response(
  JSON.stringify({ jsonrpc: "2.0", id, result: { isError, content: [{ type: "text", text: JSON.stringify(value) }] } }),
  { headers: { "content-type": "application/json" } }
);
const answering = (value: unknown = { ok: true }) => {
  const seen: any[] = [];
  const fetchImpl: any = async (url: string, options: any) => { const body = JSON.parse(options.body); seen.push({ url, body }); return toolReply(body.id, value); };
  return { seen, fetchImpl };
};
const INSECURE_ENV = "AIDLC_FLEET_ALLOW_INSECURE_HTTP";
const withInsecureEnv = async (value: string | undefined, run: () => Promise<void>) => {
  const previous = process.env[INSECURE_ENV];
  if (value === undefined) delete process.env[INSECURE_ENV]; else process.env[INSECURE_ENV] = value;
  try { await run(); } finally { if (previous === undefined) delete process.env[INSECURE_ENV]; else process.env[INSECURE_ENV] = previous; }
};

test("fleet token is refused over plain http to a remote host and nothing is sent", async () => {
  await withInsecureEnv(undefined, async () => {
    const { seen, fetchImpl } = answering();
    await assert.rejects(
      () => callRemoteTool({ url: "http://fleet.example.com/mcp", token: "secret" }, "state_get", {}, fetchImpl),
      { message: "Refusing to send the fleet token over plain http to fleet.example.com; use an https URL, or set AIDLC_FLEET_ALLOW_INSECURE_HTTP=1 for a trusted network" }
    );
    assert.equal(seen.length, 0);
    await callRemoteTool({ url: "https://fleet.example.com/mcp", token: "secret" }, "state_get", {}, fetchImpl);
    assert.equal(seen.length, 1);
  });
});

test("loopback http hosts keep working and the opt-out variable allows other http hosts", async () => {
  await withInsecureEnv(undefined, async () => {
    for (const host of ["localhost", "localhost.", "127.0.0.1", "127.8.9.10", "[::1]", "0.0.0.0", "[::ffff:127.0.0.1]"]) {
      const { seen, fetchImpl } = answering();
      await callRemoteTool({ url: `http://${host}:8080/mcp`, token: "secret" }, "state_get", {}, fetchImpl);
      assert.equal(seen.length, 1, host);
    }
  });
  await withInsecureEnv("1", async () => {
    const { seen, fetchImpl } = answering();
    await callRemoteTool({ url: "http://fleet.internal/mcp", token: "secret" }, "state_get", {}, fetchImpl);
    assert.equal(seen.length, 1);
  });
  await withInsecureEnv("true", async () => {
    await assert.rejects(() => callRemoteTool({ url: "http://fleet.internal/mcp", token: "secret" }, "state_get", {}, answering().fetchImpl), /Refusing to send the fleet token/);
  });
});

test("a fleet URL with embedded credentials is refused before any request", async () => {
  const { seen, fetchImpl } = answering();
  await assert.rejects(() => callRemoteTool({ url: "https://user:pass@fleet.example.com/mcp", token: "secret" }, "state_get", {}, fetchImpl), /embedded credentials/);
  assert.equal(seen.length, 0);
});

test("an oversized response is rejected with and without content-length", async () => {
  const limit = 32 * 1024 * 1024;
  const config = { url: "http://localhost/mcp", token: "t" };
  const declared: any = async () => new Response("{}", { headers: { "content-type": "application/json", "content-length": String(limit + 1) } });
  await assert.rejects(() => callRemoteTool(config, "state_get", {}, declared), new RegExp(`larger than the ${limit} byte limit`));
  const chunk = new Uint8Array(1024 * 1024).fill(32);
  let sent = 0;
  const streaming: any = async () => new Response(new ReadableStream({
    pull(controller) { if (sent > 40) return controller.close(); sent += 1; controller.enqueue(chunk); }
  }), { headers: { "content-type": "application/json" } });
  await assert.rejects(() => callRemoteTool(config, "state_get", {}, streaming), new RegExp(`larger than the ${limit} byte limit`));
  assert.ok(sent <= 34, `stopped reading early, read ${sent} chunks`);
});

const transportFailure = () => new TypeError("fetch failed");
const stateConfig = { url: "http://localhost/mcp", token: "t", workspace: "w", projectRoot: "/p", leadEpoch: 1 };

test("a mutation retries once after a transport failure with the same idempotency key and payload", async () => {
  const requests: any[] = [];
  const fetchImpl: any = async (_url: string, options: any) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    if (requests.length === 1) throw transportFailure();
    return toolReply(body.id, { revision: 2 });
  };
  const call = (config: any, name: string, args: any) => callRemoteTool(config, name, args, fetchImpl);
  const result = await createRemoteStateClient(stateConfig, call).apply(1, "task", { id: "task" });
  assert.equal(result.revision, 2);
  assert.equal(requests.length, 2);
  assert.ok(requests[0].params.arguments.idempotencyKey);
  assert.deepEqual(requests[1].params.arguments, requests[0].params.arguments);
});

test("a caller-supplied idempotency key is used and reviewer approvals also retry", async () => {
  const keys: string[] = [];
  let failed = false;
  const fetchImpl: any = async (_url: string, options: any) => {
    const body = JSON.parse(options.body);
    keys.push(body.params.arguments.idempotencyKey);
    if (!failed) { failed = true; throw transportFailure(); }
    return toolReply(body.id, { revision: 3 });
  };
  const call = (config: any, name: string, args: any) => callRemoteTool(config, name, args, fetchImpl);
  await createRemoteReviewerClient(stateConfig, call).approve(2, "task", "snap", "ok", undefined, "fixed-key");
  assert.deepEqual(keys, ["fixed-key", "fixed-key"]);
});

test("tool errors and HTTP responses are not retried and a second transport failure surfaces", async () => {
  let conflicts = 0;
  const conflict: any = async (_url: string, options: any) => { conflicts += 1; return toolReply(JSON.parse(options.body).id, { code: "REVISION_CONFLICT", message: "stale" }, true); };
  const call = (fetchImpl: any) => (config: any, name: string, args: any) => callRemoteTool(config, name, args, fetchImpl);
  await assert.rejects(() => createRemoteStateClient(stateConfig, call(conflict)).apply(1, "task", {}), /stale/);
  assert.equal(conflicts, 1);
  let statuses = 0;
  const unavailable: any = async () => { statuses += 1; return new Response("down", { status: 503 }); };
  await assert.rejects(() => createRemoteStateClient(stateConfig, call(unavailable)).apply(1, "task", {}), /HTTP 503/);
  assert.equal(statuses, 1);
  let attempts = 0;
  const failing: any = async () => { attempts += 1; throw transportFailure(); };
  await assert.rejects(() => createRemoteStateClient(stateConfig, call(failing)).apply(1, "task", {}), /Remote coordination unavailable: fetch failed/);
  assert.equal(attempts, 2);
  let reads = 0;
  const readFailing: any = async () => { reads += 1; throw transportFailure(); };
  await assert.rejects(() => createRemoteStateClient(stateConfig, call(readFailing)).get(), /unavailable/);
  assert.equal(reads, 1);
});

test("gate snapshot --review-file accepts a regular file anywhere and checks type and size before uploading", async () => {
  const project = await mkdtemp(resolve(tmpdir(), "aidlc-review-project-"));
  const outside = await mkdtemp(resolve(tmpdir(), "aidlc-review-outside-"));
  try {
    const uploads: string[] = [];
    const client: any = {
      get: async () => ({ revision: 1, state: { tasks: { task: { gate: "G1_review", status: "blocked_on_user" } } } }),
      snapshot: async (_revision: number, _id: string, _gate: string, text: string) => { uploads.push(text); return { ok: true }; }
    };
    const run = (file: string) => runRemoteState(["gate", "snapshot", "task", "--gate", "G1_review", "--review-file", file], client, project);
    await mkdir(resolve(project, "folder"));
    await assert.rejects(() => run(resolve(project, "folder")), /--review-file must be a file, not a directory: /);
    await writeFile(resolve(project, "huge.txt"), "x".repeat(80001));
    await assert.rejects(() => run(resolve(project, "huge.txt")), /Review text must contain 1–20000 characters/);
    await writeFile(resolve(project, "empty.txt"), "  ");
    await assert.rejects(() => run(resolve(project, "empty.txt")), /Review text must contain 1–20000 characters/);
    await assert.rejects(() => run(resolve(project, "missing.txt")), /ENOENT/);
    assert.equal(uploads.length, 0, "nothing is uploaded for a refused file");

    await writeFile(resolve(project, "review.txt"), "Reviewed");
    assert.deepEqual((await run(resolve(project, "review.txt"))).result, { ok: true });
    // A lead may keep its review text outside the project (a temporary directory, a scratchpad): that keeps working.
    await writeFile(resolve(outside, "scratch-review.txt"), "Reviewed elsewhere");
    assert.deepEqual((await run(resolve(outside, "scratch-review.txt"))).result, { ok: true });
    assert.deepEqual(uploads, ["Reviewed", "Reviewed elsewhere"]);
    // A stat that reports neither a regular file nor a directory (a pipe such as /dev/stdin) is read like before.
    if (process.platform !== "win32") {
      const { execFileSync } = await import("node:child_process");
      const fifo = resolve(outside, "review.fifo");
      execFileSync("mkfifo", [fifo]);
      const piped = run(fifo);
      await writeFile(fifo, "From a pipe");
      assert.deepEqual((await piped).result, { ok: true });
      assert.equal(uploads.at(-1), "From a pipe");
    }
  } finally {
    await rm(project, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
