import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "../src/server.mjs";
import { SqliteStateRepository } from "../src/repository.mjs";
import { SqliteCoordinationRepository } from "../src/coordination.mjs";
import { SqliteFleetRepository } from "../src/fleet.mjs";
import { createChangeNotifier } from "../src/change-notifier.mjs";
import { migrated } from "./migrated.mjs";

/**
 * Characterisation of the MCP surface agents see: the tool listing (names, descriptions, input schemas) and a fixed script of
 * calls with their exact result text, in single-token and in fleet-token mode. The recorded fixture must not change in a refactor.
 * Regenerate it deliberately with UPDATE_CHARACTERISATION=1 only when the tool surface is meant to change.
 */
const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/server-characterisation.json", import.meta.url));
const UPDATE_ENV = "UPDATE_CHARACTERISATION";
const UPDATE_VALUE = "1";
const HOST = "127.0.0.1";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const SINGLE_TOKEN = "single-token-0123456789abcdef";
const TOKEN = { lead: "lead-token-0123456789abcdef", worker: "worker-token-0123456789abcd", reviewer: "reviewer-token-0123456789ab" };
const WORKSPACE = "w";
const PROJECT_ROOT = "/project";
const OWNER = "owner-token-0123456789abcdef0123";
const RUN_OWNER = "run-owner-token-0123456789abcdef";
const LEASE_MS = 60000;
const WAIT_MS = 1000;
const JSON_INDENT = 2;
const ISO_PATTERN = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g;
const EPOCH_MS_PATTERN = /\b1[0-9]{12}\b/g;
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

const normalise = (text) => text.replace(ISO_PATTERN, "<iso>").replace(EPOCH_MS_PATTERN, "<epoch-ms>").replace(UUID_PATTERN, "<uuid>");

const parseEnvelope = async (response) => {
  const body = await response.text();
  if (!body) return { httpStatus: response.status };
  const data = response.headers.get("content-type")?.includes("text/event-stream")
    ? body.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice("data:".length).trim()).join("")
    : body;
  return { httpStatus: response.status, message: JSON.parse(data) };
};

/** One in-process app over in-memory SQLite repositories, listening on a free port; `rpc` speaks raw JSON-RPC to /mcp. */
const startApp = async ({ fleetMode }) => {
  // One database file, as in the service: the state repository reads the fleet leases to fence lead writes.
  const directory = mkdtempSync(join(tmpdir(), "aidlc-characterisation-"));
  const database = join(directory, "service.db");
  const repository = await migrated(new SqliteStateRepository(database));
  const coordination = await migrated(new SqliteCoordinationRepository(database));
  const fleet = fleetMode ? await migrated(new SqliteFleetRepository(database)) : null;
  const notifier = createChangeNotifier();
  const config = fleetMode
    ? { host: HOST, fleetEnabled: true, fleetCredentials: Object.entries(TOKEN).map(([role, token]) => ({ id: role, role, token })), version: "9.9.9" }
    : { host: HOST, fleetEnabled: false, token: SINGLE_TOKEN, version: "9.9.9", providers: { githubToken: "dummy-github-token" } };
  const listener = createApp(config, { repository, coordination, fleet, notifier }).listen(0, HOST);
  await new Promise((resolve) => listener.once("listening", resolve));
  const url = `http://${HOST}:${listener.address().port}/mcp`;
  let nextId = 1;
  const rpc = async (token, method, params) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "mcp-protocol-version": MCP_PROTOCOL_VERSION },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    });
    return parseEnvelope(response);
  };
  const close = async () => {
    notifier.close();
    listener.closeAllConnections?.();
    await new Promise((resolve) => listener.close(resolve));
    for (const repo of [repository, coordination, fleet]) await repo?.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return { rpc, close, repository };
};

const task = (id) => ({
  id,
  title: `Task ${id}`,
  type: "infra",
  phase: "clarify",
  gate: "G0_confirm",
  status: "active",
  language: "en",
  risk: "normal",
  areas: ["root"],
  branch: "-",
  artifacts: { intent: `.agents/data/tasks/${id}/intent.md`, design: `.agents/data/tasks/${id}/design.md`, workplan: `.agents/data/tasks/${id}/workplan.md` },
  decisions: [],
  tasks: [],
  evidence: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});
const upsert = (id) => ({ type: "upsertTask", taskId: id, task: task(id) });
const boardTask = { id: "B1", title: "Board one", status: "ready" };
const writer = (id, role = "writer") => ({ id, role });
const pre = (expectedRevision, idempotencyKey) => ({ workspace: WORKSPACE, expectedRevision, idempotencyKey });
const feature = (tasks) => ({ id: "F1", integrationBranch: "feature/one", tasks: tasks.map((id) => ({ id, dependsOn: [] })) });
const mutation = (rev, key, actor, command) => ({ ...pre(rev, key), actor, command });

/** The script is a list of [label, token, tool, args]; every call is recorded, successful or not. */
const runScript = async (app, steps) => {
  const calls = [];
  let lastSnapshotId;
  const ctx = { snapshotId: () => lastSnapshotId };
  for (const [label, token, name, argsOrFactory] of steps) {
    const args = typeof argsOrFactory === "function" ? argsOrFactory(ctx) : argsOrFactory;
    const envelope = await app.rpc(token, "tools/call", { name, arguments: args });
    if (name === "gate_inbox_get" && !envelope.message?.result?.isError) {
      lastSnapshotId = JSON.parse(envelope.message.result.content[0].text)[0]?.id ?? lastSnapshotId;
    }
    const result = envelope.message?.result;
    calls.push({
      label,
      tool: name,
      httpStatus: envelope.httpStatus,
      isError: result?.isError === true,
      text: result ? normalise(result.content.map((part) => part.text).join("\n")) : undefined,
      rpcError: envelope.message?.error ? normalise(JSON.stringify(envelope.message.error)) : undefined,
      raw: envelope.message ? undefined : "no JSON-RPC message",
    });
  }
  return calls;
};

const listTools = async (app, token) => (await app.rpc(token, "tools/list", {})).message.result.tools;

const singleSteps = () => {
  const T = SINGLE_TOKEN;
  const apply = (rev, key, command) => ({ ...pre(rev, key), clientProjectRoot: PROJECT_ROOT, command });
  const wait = (scope, sinceRevision) => ({ workspace: WORKSPACE, scope, sinceRevision, waitMs: WAIT_MS });
  return [
    ["state_get on a fresh workspace", T, "state_get", { workspace: WORKSPACE }],
    ["state_get with an empty workspace is refused by the schema", T, "state_get", { workspace: "" }],
    ["state_get without arguments", T, "state_get", {}],
    ["task_get of a missing task", T, "task_get", { workspace: WORKSPACE, taskId: "T1", clientProjectRoot: PROJECT_ROOT }],
    ["state_apply upserts a task", T, "state_apply", apply(0, "k1", upsert("T1"))],
    ["state_apply replays the same key", T, "state_apply", apply(0, "k1", upsert("T1"))],
    ["state_apply with a stale revision", T, "state_apply", apply(0, "k2", upsert("T2"))],
    ["state_apply removes an unknown task", T, "state_apply", apply(1, "k3", { type: "removeTask", taskId: "nope" })],
    ["state_apply with an unknown command type", T, "state_apply", apply(1, "k4", { type: "explode" })],
    ["state_apply without a project root", T, "state_apply", { ...pre(1, "k5"), command: upsert("T2") }],
    ["task_get of the task", T, "task_get", { workspace: WORKSPACE, taskId: "T1", clientProjectRoot: PROJECT_ROOT }],
    ["state_events_since", T, "state_events_since", { workspace: WORKSPACE, cursor: 0 }],
    ["work_item_request for github", T, "work_item_request", { provider: "github-issues", reference: "owner/repo/1", operation: "comment", payload: { body: "hi" } }],
    ["work_item_request for trello without credentials", T, "work_item_request", { provider: "trello", reference: "card", operation: "get" }],
    ["work_item_request with an unknown provider", T, "work_item_request", { provider: "nope", reference: "x", operation: "comment" }],
    ["workspace_wait that times out", T, "workspace_wait", wait("state", 5)],
    ["workspace_wait that is already past", T, "workspace_wait", wait("state", 0)],
    ["workspace_wait on the fleet scope without fleet mode", T, "workspace_wait", wait("fleet", 0)],
    ["board_get on a fresh board", T, "board_get", { workspace: WORKSPACE }],
    ["board_apply upserts a board task", T, "board_apply", mutation(0, "b1", writer("alice"), { type: "upsert_task", task: boardTask })],
    ["board_apply with a stale revision", T, "board_apply", mutation(0, "b2", writer("alice"), { type: "upsert_task", task: boardTask })],
    ["board_apply with an invalid status", T, "board_apply", mutation(1, "b3", writer("alice"), { type: "upsert_task", task: { ...boardTask, status: "weird" } })],
    ["board_apply as a reader", T, "board_apply", mutation(1, "b4", writer("rita", "reader"), { type: "upsert_task", task: boardTask })],
    ["task_comment_add", T, "task_comment_add", mutation(1, "b5", writer("alice"), { type: "add_comment", taskId: "B1", authorType: "human", intent: "status", body: "hello" })],
    ["task_comment_add on a missing task", T, "task_comment_add", mutation(2, "b6", writer("alice"), { type: "add_comment", taskId: "missing", authorType: "human", intent: "status", body: "hello" })],
    ["task_claim", T, "task_claim", mutation(2, "b7", writer("alice"), { type: "claim", taskId: "B1", leaseMs: LEASE_MS })],
    ["task_claim conflicting with a live claim", T, "task_claim", mutation(3, "b8", writer("bob"), { type: "claim", taskId: "B1", leaseMs: LEASE_MS })],
    ["board_get with filters", T, "board_get", { workspace: WORKSPACE, assignee: "alice", limit: 5 }],
    ["task_thread_get", T, "task_thread_get", { workspace: WORKSPACE, taskId: "B1" }],
    ["coordination_events_since", T, "coordination_events_since", { workspace: WORKSPACE, cursor: 0 }],
    ["a fleet tool in single-token mode", T, "fleet_get", { workspace: WORKSPACE }],
    ["an unknown tool", T, "no_such_tool", {}],
    ["a wrong token is refused before the tools", "bad-token", "state_get", { workspace: WORKSPACE }],
  ];
};

const withItem = (id, status) => ({ ...task(id), tasks: [{ id: "I1", label: "Item one", area: "root", status }] });
const doneTask = (id) => ({ ...task(id), phase: "done", gate: "none", status: "done" });

/** State seeded straight into the repository (unfenced) before the fleet script: T1 with one open item and a finished T2. */
const seedFleetState = async (repository) => {
  await repository.apply(WORKSPACE, 0, "seed-1", { type: "upsertTask", taskId: "T1", task: withItem("T1", "todo") }, PROJECT_ROOT);
  await repository.apply(WORKSPACE, 1, "seed-2", { type: "upsertTask", taskId: "T2", task: doneTask("T2") }, PROJECT_ROOT);
};

const fleetSteps = () => {
  const [L, W, R] = [TOKEN.lead, TOKEN.worker, TOKEN.reviewer];
  const run = { taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER };
  const fenced = (rev, key, command, extra = {}) => ({ ...pre(rev, key), clientProjectRoot: PROJECT_ROOT, leadEpoch: 1, leadOwnerToken: OWNER, command, ...extra });
  const wait = (scope, sinceRevision) => ({ workspace: WORKSPACE, scope, sinceRevision, waitMs: WAIT_MS });
  const schedule = (jobId, key, rev, extra = {}) => ({
    ...pre(rev, key),
    jobId,
    taskId: "T1",
    itemId: "I1",
    workerId: "worker",
    agent: "claude",
    attempt: 1,
    leadEpoch: 1,
    ownerToken: OWNER,
    ownedPaths: ["src/a.mjs"],
    baseCommit: "a".repeat(40),
    branch: "job/one",
    ...extra,
  });
  const reconcile = (rev, key, jobId, state, extra = {}) => ({ ...pre(rev, key), jobId, leadEpoch: 1, ownerToken: OWNER, state, ...extra });
  const snapshot = (rev, key, extra = {}) => ({ ...pre(rev, key), taskId: "T1", leadEpoch: 1, leadOwnerToken: OWNER, gate: "G0_confirm", reviewText: "Please review", ...extra });
  const decision = (rev, key, extra) => ({ ...pre(rev, key), taskId: "T1", snapshotId: "missing", clientProjectRoot: PROJECT_ROOT, ...extra });
  const blocked = { ...withItem("T1", "done"), status: "blocked_on_user" };
  return [
    ["state_apply by a lead without a fence", L, "state_apply", { ...pre(2, "s1"), clientProjectRoot: PROJECT_ROOT, command: upsert("T1") }],
    ["state_apply by a worker", W, "state_apply", { ...pre(2, "s1"), clientProjectRoot: PROJECT_ROOT, command: upsert("T1") }],
    ["state_get by a worker", W, "state_get", { workspace: WORKSPACE }],
    ["fleet_get on a fresh workspace", L, "fleet_get", { workspace: WORKSPACE }],
    ["run_claim by a worker", W, "run_claim", { ...pre(0, "f0"), ...run }],
    ["run_claim by the lead", L, "run_claim", { ...pre(0, "f1"), ...run }],
    ["run_claim with a stale revision", L, "run_claim", { ...pre(0, "f2"), ...run }],
    ["run_claim with a short owner token", L, "run_claim", { ...pre(1, "f3"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: "short" }],
    ["state_apply by a lead with a fence", L, "state_apply", fenced(2, "s2", { type: "upsertTask", taskId: "T1", task: withItem("T1", "todo") })],
    ["state_apply by a lead with a stale revision", L, "state_apply", fenced(2, "s3", { type: "upsertTask", taskId: "T1", task: withItem("T1", "todo") })],
    ["state_apply by a lead with a wrong owner token", L, "state_apply", fenced(3, "s4", upsert("T1"), { leadOwnerToken: "x".repeat(32) })],
    ["state_apply by a lead with a command that is not task-scoped", L, "state_apply", fenced(3, "s5", { type: "replaceIndex", index: {} })],
    ["run_heartbeat", L, "run_heartbeat", { ...pre(1, "f4"), taskId: "T1", epoch: 1, leaseMs: LEASE_MS, ownerToken: OWNER }],
    ["run_release with a wrong epoch", L, "run_release", { ...pre(2, "f5"), taskId: "T1", epoch: 9, ownerToken: OWNER }],
    ["feature_get of a missing feature", W, "feature_get", { workspace: WORKSPACE, featureId: "F1" }],
    ["feature_ready of a missing feature", L, "feature_ready", { workspace: WORKSPACE, featureId: "F1" }],
    ["feature_apply by a worker", W, "feature_apply", { ...pre(2, "fa0"), feature: feature(["T1"]) }],
    ["feature_apply naming an unknown task", L, "feature_apply", { ...pre(2, "fa1"), feature: feature(["T9"]) }],
    ["feature_apply with a malformed feature", L, "feature_apply", { ...pre(2, "fa2"), feature: { id: "F1" } }],
    ["feature_apply", L, "feature_apply", { ...pre(2, "fa3"), feature: feature(["T1", "T2"]) }],
    ["feature_apply with a stale revision", L, "feature_apply", { ...pre(2, "fa4"), feature: feature(["T1"]) }],
    ["feature_get", W, "feature_get", { workspace: WORKSPACE, featureId: "F1" }],
    ["feature_ready with one finished task", R, "feature_ready", { workspace: WORKSPACE, featureId: "F1" }],
    ["job_schedule by a worker", W, "job_schedule", schedule("J1", "j0", 3)],
    ["job_schedule", L, "job_schedule", schedule("J1", "j1", 3)],
    ["job_schedule of a duplicate job", L, "job_schedule", schedule("J1", "j2", 4)],
    ["job_schedule with a stale revision", L, "job_schedule", schedule("J2", "j2b", 1)],
    ["job_claim by the worker", W, "job_claim", { ...pre(4, "j3"), jobId: "J1", leaseMs: LEASE_MS }],
    ["job_claim of a missing job", W, "job_claim", { ...pre(5, "j4"), jobId: "J9", leaseMs: LEASE_MS }],
    ["job_heartbeat", W, "job_heartbeat", { ...pre(5, "j5"), jobId: "J1", epoch: 1, leaseMs: LEASE_MS }],
    ["job_checkpoint", W, "job_checkpoint", { ...pre(6, "j6"), jobId: "J1", epoch: 1, sessionId: "sess", checkpoint: "half" }],
    ["job_report", W, "job_report", { ...pre(7, "j7"), jobId: "J1", epoch: 1, commitSha: "b".repeat(40), changedPaths: ["src/a.mjs"], summary: "done" }],
    ["job_report with a wrong epoch", W, "job_report", { ...pre(8, "j7b"), jobId: "J1", epoch: 7, commitSha: "b".repeat(40), changedPaths: [] }],
    ["job_reconcile integrated while the item is not done", L, "job_reconcile", reconcile(8, "j8", "J1", "integrated")],
    ["job_reconcile integrated for a missing job", L, "job_reconcile", reconcile(8, "j9", "J9", "integrated")],
    ["job_reconcile by a worker", W, "job_reconcile", reconcile(8, "j10", "J1", "ready")],
    ["job_reconcile with an invalid state", L, "job_reconcile", reconcile(8, "j12", "J1", "bogus")],
    ["job_reconcile with a stale revision", L, "job_reconcile", reconcile(3, "j13", "J1", "ready")],
    ["state_apply marks the item done", L, "state_apply", fenced(3, "s6", { type: "upsertTask", taskId: "T1", task: withItem("T1", "done") })],
    ["job_reconcile integrated", L, "job_reconcile", reconcile(8, "j14", "J1", "integrated")],
    ["job_reconcile integrated again with the same key", L, "job_reconcile", reconcile(8, "j14", "J1", "integrated")],
    ["job_schedule of an integrated item", L, "job_schedule", schedule("J2", "j15", 9, { attempt: 2 })],
    ["feature_ready after the item is integrated", R, "feature_ready", { workspace: WORKSPACE, featureId: "F1" }],
    ["job_abandon of a missing job", W, "job_abandon", { ...pre(9, "j16"), jobId: "J9", epoch: 1, reason: "gone" }],
    ["job_recover of a missing job", L, "job_recover", { ...pre(9, "j17"), jobId: "J9", leadEpoch: 1, ownerToken: OWNER, commitSha: "c".repeat(40), changedPaths: [] }],
    ["fleet_get as a worker only sees its jobs", W, "fleet_get", { workspace: WORKSPACE }],
    ["fleet_get as another principal sees none", R, "fleet_get", { workspace: WORKSPACE }],
    ["workspace_wait on the fleet scope", W, "workspace_wait", wait("fleet", 0)],
    ["gate_inbox_get by a worker", W, "gate_inbox_get", { workspace: WORKSPACE }],
    ["gate_inbox_get by the lead", L, "gate_inbox_get", { workspace: WORKSPACE }],
    ["gate_checkpoint_get before any snapshot", R, "gate_checkpoint_get", { workspace: WORKSPACE, taskId: "T1" }],
    ["gate_snapshot_put by a reviewer", R, "gate_snapshot_put", snapshot(4, "g0")],
    ["gate_snapshot_put with a bad commit", L, "gate_snapshot_put", snapshot(4, "g1", { gate: "G2_codereview", integrationCommit: "nope" })],
    ["gate_snapshot_put with a stale revision", L, "gate_snapshot_put", snapshot(0, "g3")],
    ["gate_snapshot_put of a task that is not waiting", L, "gate_snapshot_put", snapshot(4, "g2")],
    ["state_apply blocks the task on the user", L, "state_apply", fenced(4, "s7", { type: "upsertTask", taskId: "T1", task: blocked })],
    ["gate_snapshot_put", L, "gate_snapshot_put", snapshot(5, "g4")],
    ["gate_checkpoint_get after a snapshot", L, "gate_checkpoint_get", { workspace: WORKSPACE, taskId: "T1" }],
    ["gate_inbox_get with a pending snapshot", R, "gate_inbox_get", { workspace: WORKSPACE }],
    ["gate_approve of an unknown snapshot", R, "gate_approve", decision(5, "ga0", { source: "ok" })],
    ["gate_approve by the lead", L, "gate_approve", decision(5, "ga1", { source: "ok" })],
    ["gate_reject of an unknown snapshot", R, "gate_reject", decision(5, "gr0", { feedback: "no" })],
    ["gate_reject by a worker", W, "gate_reject", decision(5, "gr1", { feedback: "no" })],
    ["gate_reject with an empty feedback", R, "gate_reject", decision(5, "gr2", { feedback: "" })],
    ["gate_reject of the snapshot", R, "gate_reject", (ctx) => decision(5, "gr3", { snapshotId: ctx.snapshotId(), feedback: "needs work" })],
    ["gate_approve with a stale revision", R, "gate_approve", (ctx) => decision(5, "ga2", { snapshotId: ctx.snapshotId(), source: "ok" })],
    ["run_release", L, "run_release", { ...pre(9, "f6"), taskId: "T1", epoch: 1, ownerToken: OWNER }],
    ["supervisor_claim by a worker", W, "supervisor_claim", { ...pre(10, "sv0"), ...run }],
    ["supervisor_claim by the lead", L, "supervisor_claim", { ...pre(10, "sv1"), ...run }],
    ["supervisor_heartbeat", L, "supervisor_heartbeat", { ...pre(11, "sv2"), taskId: "T1", epoch: 1, leaseMs: LEASE_MS, ownerToken: OWNER }],
    ["supervisor_release with a wrong epoch", L, "supervisor_release", { ...pre(12, "sv3"), taskId: "T1", epoch: 9, ownerToken: OWNER }],
    ["supervisor_release", L, "supervisor_release", { ...pre(12, "sv4"), taskId: "T1", epoch: 1, ownerToken: OWNER }],
    ["a wrong token is refused before the tools", "bad-token", "fleet_get", { workspace: WORKSPACE }],
  ];
};

const record = async () => {
  const single = await startApp({ fleetMode: false });
  const fleet = await startApp({ fleetMode: true });
  try {
    await seedFleetState(fleet.repository);
    return {
      single: { tools: await listTools(single, SINGLE_TOKEN), calls: await runScript(single, singleSteps()) },
      fleet: { tools: await listTools(fleet, TOKEN.lead), calls: await runScript(fleet, fleetSteps()) },
    };
  } finally {
    await single.close();
    await fleet.close();
  }
};

test("the MCP tool listing and the recorded call results match the committed fixture", async () => {
  const recorded = JSON.parse(JSON.stringify(await record()));
  if (process.env[UPDATE_ENV] === UPDATE_VALUE || !existsSync(FIXTURE_PATH)) {
    mkdirSync(dirname(FIXTURE_PATH), { recursive: true });
    writeFileSync(FIXTURE_PATH, `${JSON.stringify(recorded, null, JSON_INDENT)}\n`);
  }
  const expected = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
  assert.deepEqual(recorded.single.tools, expected.single.tools);
  assert.deepEqual(recorded.fleet.tools, expected.fleet.tools);
  assert.deepEqual(recorded.single.calls, expected.single.calls);
  assert.deepEqual(recorded.fleet.calls, expected.fleet.calls);
});
