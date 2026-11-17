import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-fleet.mjs"));
const task = (status = "todo") => ({ id: "task-a", phase: "build", tasks: [{ id: "T1", status, dependsOn: [] }] });
const action = { classification: "run_phase", phase: "build", itemId: "T1" };

test("coordinator schedules independent jobs with each worker's configured provider", async () => {
  const { runFleetCoordinator } = await load();
  const assigned: any[] = [];
  const twoItems = { id: "task-a", phase: "build", tasks: [{ id: "T1", status: "todo", dependsOn: [] }, { id: "T2", status: "todo", dependsOn: [] }] };
  const repository = {
    readTask: async () => ({ task: twoItems, nextAction: assigned.length === 2 ? { classification: "await_user", gate: "G1_review" } : action, revision: 1 }),
    claimLead: async () => ({ epoch: 1 }), renewLead: async () => {}, releaseLead: async () => {}, listJobs: async () => [],
    scheduleJob: async (input: any) => { assigned.push(input); return { assignmentId: `job-${input.itemId}`, itemId: input.itemId, workerId: input.workerId, state: "ready" }; },
    saveGateSnapshot: async () => ({ snapshotId: "snap" })
  };
  const handoff = { prepare: async ({ item }: any) => ({ baseCommit: "a".repeat(40), branch: `branch/${item.id}`, ownedPaths: [`src/${item.id}.ts`], agent: "codex" }) };
  const result = await runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a", "worker-b"], workerProviders: { "worker-a": "codex", "worker-b": "claude" }, handoff, pollMs: 1, gateView: async () => "Review" });
  assert.equal(result.status, "gate");
  assert.deepEqual(assigned.map(({ workerId, agent }: any) => [workerId, agent]), [["worker-a", "codex"], ["worker-b", "claude"]]);
  await assert.rejects(runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a", "worker-b"], workerProviders: { "worker-a": "codex" } }), /map each configured worker/);
});

/** Repository that runs one build pass over `items` and then waits at a gate once `stopAfter` jobs are scheduled. */
const taggedRepository = (items: any[], assigned: any[], stopAfter: number) => ({
  readTask: async () => ({ task: { id: "task-a", phase: "build", tasks: items }, nextAction: assigned.length >= stopAfter ? { classification: "await_user", gate: "G1_review" } : action, revision: 1 }),
  claimLead: async () => ({ epoch: 1 }), renewLead: async () => {}, releaseLead: async () => {}, listJobs: async () => [],
  scheduleJob: async (input: any) => { assigned.push(input); return { assignmentId: `job-${input.itemId}`, itemId: input.itemId, workerId: input.workerId, state: "ready" }; },
  saveGateSnapshot: async () => ({ snapshotId: "snap" })
});
const taggedHandoff = { prepare: async ({ item }: any) => ({ baseCommit: "a".repeat(40), branch: `branch/${item.id}`, ownedPaths: [`src/${item.id}.ts`], agent: "codex" }) };

test("coordinator picks the least-loaded worker carrying every tag an item requires", async () => {
  const { runFleetCoordinator } = await load();
  const assigned: any[] = [];
  const items = [{ id: "T1", status: "todo", requires: ["gpu"] }, { id: "T2", status: "todo", requires: ["gpu"] }, { id: "T3", status: "todo", requires: ["claude"] }, { id: "T4", status: "todo" }];
  const result = await runFleetCoordinator({ repository: taggedRepository(items, assigned, 4), taskId: "task-a", workerIds: ["worker-a", "worker-b", "worker-c"], workerProviders: { "worker-a": "codex", "worker-b": "claude", "worker-c": "codex" }, workerTags: { "worker-a": ["gpu"], "worker-c": ["gpu"] }, handoff: taggedHandoff, pollMs: 1, gateView: async () => "Review" });
  assert.equal(result.status, "gate");
  assert.deepEqual(assigned.map(({ itemId, workerId }: any) => [itemId, workerId]), [["T1", "worker-a"], ["T2", "worker-c"], ["T3", "worker-b"], ["T4", "worker-a"]]);
  await assert.rejects(runFleetCoordinator({ repository: taggedRepository(items, [], 4), taskId: "task-a", workerIds: ["worker-a"], workerTags: { "worker-z": ["gpu"] } }), /workerTags must map configured worker IDs/);
});

test("coordinator skips an item no worker can take and fails clearly once nothing else is in flight", async () => {
  const { runFleetCoordinator } = await load();
  const assigned: any[] = [];
  const items = [{ id: "T1", status: "todo", requires: ["tpu"] }, { id: "T2", status: "todo" }];
  const base = taggedRepository(items, assigned, 99);
  // The scheduled item completes before the next pass, leaving only the untakeable one.
  const repository = { ...base, scheduleJob: async (input: any) => { const job = await base.scheduleJob(input); items.find((item) => item.id === input.itemId)!.status = "done"; return job; } };
  const lone = await runFleetCoordinator({ repository: taggedRepository([items[0]], [], 99), taskId: "task-a", workerIds: ["worker-a"], workerProviders: { "worker-a": "codex" }, handoff: taggedHandoff, pollMs: 1 }).catch((error: Error) => error);
  assert.match(String(lone), /No configured worker of task-a carries every tag required by build item T1 \(requires tpu\)/);
  const mixed = await runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a"], workerProviders: { "worker-a": "codex" }, handoff: taggedHandoff, pollMs: 1, limits: { maxTurns: 2 } }).catch((error: Error) => error);
  assert.deepEqual(assigned.map(({ itemId }: any) => itemId), ["T2"], "the takeable item is still scheduled");
  assert.match(String(mixed), /build item T1 \(requires tpu\)/);
});

test("worker rejects a job from a different provider before running it", async () => {
  const { runFleetWorker } = await load();
  let invoked = false;
  const repository = { claimJob: async () => ({ agent: "claude" }), renewJob: async () => {}, checkpointJob: async () => {}, reportJob: async () => {}, readTask: async () => {} };
  await assert.rejects(runFleetWorker({ repository, workerId: "worker-a", workerAgent: "codex", driver: async () => { invoked = true; } }), /does not match worker/);
  assert.equal(invoked, false);
});

test("fleet assignment and capability gates accept OpenCode so the container blocker surfaces at execution", async () => {
  const { runFleetCoordinator, runFleetWorker } = await load();
  const scheduled: any[] = [];
  const repository = {
    readTask: async () => ({ task: task(), nextAction: scheduled.length ? { classification: "await_user", gate: "G1_review" } : action, revision: 1 }),
    claimLead: async () => ({ epoch: 1 }), renewLead: async () => {}, releaseLead: async () => {}, listJobs: async () => [],
    scheduleJob: async (input: any) => { scheduled.push(input); return { assignmentId: `job-${input.itemId}`, itemId: input.itemId, workerId: input.workerId, state: "ready" }; },
    saveGateSnapshot: async () => ({ snapshotId: "snap" })
  };
  const handoff = { prepare: async ({ item }: any) => ({ baseCommit: "a".repeat(40), branch: `branch/${item.id}`, ownedPaths: [`src/${item.id}.ts`], agent: "opencode" }) };
  const result = await runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a"], workerProviders: { "worker-a": "opencode" }, handoff, pollMs: 1, gateView: async () => "Review" });
  assert.equal(result.status, "gate");
  assert.deepEqual(scheduled.map(({ agent }: any) => agent), ["opencode"]);

  const calls: string[] = [];
  const workerRepository = {
    claimJob: async () => ({ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 1, agent: "opencode" }),
    renewJob: async () => {}, checkpointJob: async () => {}, reportJob: async () => {},
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 })
  };
  const workerHandoff = { prepare: async () => { calls.push("prepare"); return { root: "/tmp/worker-a" }; }, observe: async () => ({ done: true }), finish: async () => ({ commitSha: "abc", changedPaths: ["src/a.ts"] }) };
  const worker = await runFleetWorker({ repository: workerRepository, workerId: "worker-a", workerAgent: "opencode", preflight: async (agent: string) => { calls.push(`preflight:${agent}`); }, handoff: workerHandoff, packet: async () => "task", driver: async ({ agent }: any) => { calls.push(`driver:${agent}`); return {}; } });
  assert.equal(worker.status, "reported");
  assert.deepEqual(calls, ["preflight:opencode", "prepare", "driver:opencode"]);
});

test("legacy worker without provider setting preflights and runs the assigned Claude job", async () => {
  const { runFleetWorker } = await load();
  const calls: string[] = [];
  const repository = {
    claimJob: async () => ({ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 1, agent: "claude" }),
    renewJob: async () => {}, checkpointJob: async () => {}, reportJob: async () => {},
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 })
  };
  const handoff = { prepare: async () => { calls.push("prepare"); return { root: "/tmp/worker-a" }; }, observe: async () => ({ done: true }), finish: async () => ({ commitSha: "abc", changedPaths: ["src/a.ts"] }) };
  const run = (preflight: any) => runFleetWorker({ repository, workerId: "worker-a", preflight, handoff, packet: async () => "task", driver: async ({ agent }: any) => { calls.push(`driver:${agent}`); return {}; } });
  await assert.rejects(run(async (agent: string) => { calls.push(`preflight:${agent}`); throw new Error("CLI unavailable"); }), /CLI unavailable/);
  assert.deepEqual(calls, ["preflight:claude"]);
  calls.length = 0;
  const result = await run(async (agent: string) => { calls.push(`preflight:${agent}`); });
  assert.equal(result.status, "reported");
  assert.deepEqual(calls, ["preflight:claude", "prepare", "driver:claude"]);
});

test("coordinator schedules dependency-ready work under a fenced lead claim", async () => {
  const { runFleetCoordinator } = await load();
  const calls: string[] = [];
  let scheduled = false;
  const repository = {
    readTask: async () => ({ task: task(), nextAction: scheduled ? { classification: "await_user", gate: "G2_codereview" } : action, revision: 3 }),
    claimLead: async () => { calls.push("claim"); return { epoch: 7 }; },
    renewLead: async () => { calls.push("renew"); },
    releaseLead: async ({ epoch }: any) => { assert.equal(epoch, 7); calls.push("release"); },
    listJobs: async () => [],
    scheduleJob: async (input: any) => { assert.equal(input.leadEpoch, 7); assert.equal(input.itemId, "T1"); calls.push("schedule"); scheduled = true; return { assignmentId: "job-a", itemId: "T1", state: "ready" }; },
    saveGateSnapshot: async ({ integrationCommit, gateView }: any) => { assert.equal(integrationCommit, "a".repeat(40)); assert.match(gateView, /Integration commit: a{40}/); return { snapshotId: "snap-a" }; }
  };
  const result = await runFleetCoordinator({ repository, taskId: "task-a", ownerId: "lead-a", workerIds: ["worker-a"], pollMs: 1, gateView: async () => "Review", handoff: { prepare: async () => ({ baseCommit: "abc", branch: "worker/T1", ownedPaths: ["src/a.ts"], agent: "codex" }), currentCommit: async () => "a".repeat(40) } });
  assert.equal(result.status, "gate");
  assert.deepEqual(calls, ["claim", "schedule", "release"]);
});

test("coordinator publishes gate snapshot and never runs agent or approval", async () => {
  const { runFleetCoordinator } = await load();
  let approved = false;
  const repository = {
    readTask: async () => ({ task: task(), nextAction: { classification: "await_user", gate: "G1_review" }, revision: 4 }),
    claimLead: async () => ({ epoch: 9 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [], scheduleJob: async () => {},
    saveGateSnapshot: async (input: any) => { assert.equal(input.expectedRevision, 4); assert.equal(input.leadEpoch, 9); return { snapshotId: "snap-a" }; },
    approveGate: async () => { approved = true; }
  };
  const result = await runFleetCoordinator({ repository, taskId: "task-a", gateView: async () => "Human review G1" });
  assert.equal(result.status, "gate"); assert.equal(result.snapshotId, "snap-a"); assert.equal(approved, false);
});

test("G0 and G1 each stop for separate reviewer approval before the next phase", async () => {
  const { runFleetCoordinator } = await load();
  let phase: "clarify" | "plan" = "clarify";
  const seen: string[] = [];
  const repository = {
    readTask: async () => ({ task: { ...task(), phase }, nextAction: { classification: "await_user", gate: phase === "clarify" ? "G0_confirm" : "G1_review" }, revision: phase === "clarify" ? 1 : 2 }),
    claimLead: async () => ({ epoch: phase === "clarify" ? 1 : 2 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [], scheduleJob: async () => {},
    saveGateSnapshot: async ({ gate, expectedRevision }: any) => { seen.push(`${gate}:${expectedRevision}`); return { snapshotId: `snapshot-${gate}` }; },
    approveGate: async () => { throw new Error("coordinator must not approve"); }
  };
  const first = await runFleetCoordinator({ repository, taskId: "task-a", gateView: async () => "Confirm requirements" });
  assert.equal(first.gate, "G0_confirm");
  // A later reviewer action changes canonical state outside the coordinator.
  phase = "plan";
  const second = await runFleetCoordinator({ repository, taskId: "task-a", gateView: async () => "Approve plan" });
  assert.equal(second.gate, "G1_review");
  assert.deepEqual(seen, ["G0_confirm:1", "G1_review:2"]);
});

test("a released lead can claim again with a fresh idempotency key", async () => {
  const { runFleetCoordinator } = await load();
  const keys: string[] = [];
  const repository = {
    readTask: async () => ({ task: task(), nextAction: { classification: "await_user", gate: "G0_confirm" }, revision: 1 }),
    claimLead: async ({ idempotencyKey }: any) => { keys.push(idempotencyKey); return { epoch: keys.length }; },
    renewLead: async () => {}, releaseLead: async () => {}, listJobs: async () => [], scheduleJob: async () => {}, saveGateSnapshot: async () => ({ snapshotId: "snap" })
  };
  await runFleetCoordinator({ repository, taskId: "task-a", ownerId: "lead", gateView: async () => "G0" });
  await runFleetCoordinator({ repository, taskId: "task-a", ownerId: "lead", gateView: async () => "G0" });
  assert.equal(keys.length, 2); assert.notEqual(keys[0], keys[1]);
});

test("coordinator leaves overlapping owned paths for a later assignment", async () => {
  const { runFleetCoordinator } = await load();
  let scheduled = false;
  const repository = {
    readTask: async () => ({ task: task(), nextAction: action, revision: 3 }),
    claimLead: async () => ({ epoch: 7 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [], scheduleJob: async () => { scheduled = true; }, saveGateSnapshot: async () => {}
  };
  const result = await runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a"], reservedJobs: [{ state: "leased", ownedPaths: ["src/"] }], handoff: { prepare: async () => ({ baseCommit: "abc", branch: "worker/T1", ownedPaths: ["src/a.ts"], agent: "codex" }) }, packet: async () => "phase", driver: async () => { throw new Error("no phase progress"); }, limits: { maxTurns: 1 } }).catch((error: Error) => error);
  assert.equal(scheduled, false);
  assert.match(String(result), /no phase progress/);
});

test("coordinator treats a file under an active directory claim as overlapping", async () => {
  const { runFleetCoordinator } = await load();
  let scheduled = false, prepared = false, reads = 0;
  const repository = {
    readTask: async () => ({ task: task(), nextAction: reads++ >= 2 ? { classification: "await_user", gate: "G1_review" } : action, revision: 3 }),
    claimLead: async () => ({ epoch: 7 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [], scheduleJob: async () => { scheduled = true; }, saveGateSnapshot: async () => ({ snapshotId: "snap" })
  };
  // A trailing-slash-free directory claim (as `scopes()` normalizes it) must still block `src/a.ts`.
  const result = await runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a"], reservedJobs: [{ state: "leased", ownedPaths: ["src"] }], handoff: { prepare: async () => { prepared = true; return { baseCommit: "abc", branch: "worker/T1", ownedPaths: ["src/a.ts"], agent: "codex" }; } }, packet: async () => "phase", driver: async () => {}, gateView: async () => "Review", pollMs: 1 });
  assert.equal(prepared, true);
  assert.equal(scheduled, false);
  assert.equal(result.status, "gate");
});

test("coordinator cancel aborts the in-flight lead turn and stops; stop waits for the turn", async () => {
  const { runFleetCoordinator } = await load();
  const runPhase = { classification: "run_phase", phase: "clarify" };
  const repository = (released: string[]) => ({
    readTask: async () => ({ task: { id: "task-a", phase: "clarify", tasks: [] }, nextAction: runPhase, revision: 1 }),
    claimLead: async () => ({ epoch: 1 }), renewLead: async () => {}, releaseLead: async () => { released.push("lead"); }, listJobs: async () => [], scheduleJob: async () => {}, saveGateSnapshot: async () => {}
  });
  const cancel = new AbortController(); const released: string[] = []; let turnSignal: AbortSignal | undefined;
  const cancelled = await runFleetCoordinator({ repository: repository(released), taskId: "task-a", cancelSignal: cancel.signal, packet: async () => "phase", driver: ({ signal }: any) => new Promise((_, reject) => { turnSignal = signal; setTimeout(() => cancel.abort(), 5); signal.addEventListener("abort", () => reject(new Error("aborted"))); }) });
  assert.equal(cancelled.status, "stopped"); assert.equal(turnSignal?.aborted, true); assert.deepEqual(released, ["lead"]);

  const stop = new AbortController(); let turns = 0; let stopTurnSignal: AbortSignal | undefined;
  const stopped = await runFleetCoordinator({ repository: repository([]), taskId: "task-a", stopSignal: stop.signal, packet: async () => "phase", driver: async ({ signal }: any) => { turns++; stopTurnSignal = signal; stop.abort(); } });
  assert.equal(stopped.status, "stopped"); assert.equal(turns, 1); assert.equal(stopTurnSignal?.aborted, false);
});

test("worker cancel aborts the in-flight turn and abandons the attempt for lead recovery", async () => {
  const { runFleetWorker } = await load();
  const reports: any[] = []; const cancel = new AbortController();
  const repository = {
    claimJob: async () => ({ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 1, agent: "codex" }),
    renewJob: async () => {}, checkpointJob: async () => {}, reportJob: async (input: any) => { reports.push(input.report); },
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 })
  };
  const handoff = { prepare: async () => ({ root: "/tmp/worker-a" }), observe: async () => ({ done: false }), finish: async () => ({}) };
  const result = await runFleetWorker({ repository, workerId: "worker-a", cancelSignal: cancel.signal, handoff, packet: async () => "task", driver: ({ signal }: any) => new Promise((_, reject) => { setTimeout(() => cancel.abort(), 5); signal.addEventListener("abort", () => reject(new Error("aborted"))); }) });
  assert.deepEqual(result, { status: "stopped", assignmentId: "job-a" });
  assert.equal(reports.length, 1); assert.equal(reports[0].status, "uncertain"); assert.match(reports[0].reason, /cancelled/);
});

test("expired worker lease becomes uncertain before any redispatch", async () => {
  const { runFleetCoordinator } = await load();
  let scheduled = false;
  let reconciled = false;
  const repository = {
    readTask: async () => ({ task: task(), nextAction: action, revision: 5 }),
    claimLead: async () => ({ epoch: 10 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [{ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 3, state: "leased", expiresAt: "2020-01-01T00:00:00Z" }],
    reconcileJob: async (input: any) => { assert.equal(input.leadEpoch, 10); assert.equal(input.decision, "uncertain"); reconciled = true; },
    scheduleJob: async () => { scheduled = true; }, saveGateSnapshot: async () => {}
  };
  const result = await runFleetCoordinator({ repository, taskId: "task-a" });
  assert.equal(result.status, "reconcile"); assert.equal(reconciled, true); assert.equal(scheduled, false);
});

test("offline worker pickup is bounded and leaves an uncertain assignment", async () => {
  const { runFleetCoordinator } = await load();
  let uncertain = false;
  const repository = {
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 }),
    claimLead: async () => ({ epoch: 1 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [{ taskId: "task-a", itemId: "T1", assignmentId: "job-a", state: "ready", workerId: "worker-a", ownedPaths: ["src/a.ts"] }],
    scheduleJob: async () => { throw new Error("duplicate schedule"); },
    reconcileJob: async ({ decision }: any) => { assert.equal(decision, "uncertain"); uncertain = true; }, saveGateSnapshot: async () => {}
  };
  const result = await runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a"], pollMs: 1, pickupTimeoutMs: 3 });
  assert.equal(result.status, "blocked"); assert.match(result.reason, /did not claim/); assert.equal(uncertain, true);
});

test("a coordinator with active jobs waits for a fleet change, bounded by pollMs, instead of sleeping", async () => {
  const { runFleetCoordinator } = await load();
  const waits: any[] = [];
  const repository = {
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 }),
    claimLead: async () => ({ epoch: 1 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [{ taskId: "task-a", itemId: "T1", assignmentId: "job-a", state: "ready", workerId: "worker-a", ownedPaths: ["src/a.ts"] }],
    scheduleJob: async () => { throw new Error("duplicate schedule"); },
    reconcileJob: async () => {}, saveGateSnapshot: async () => {},
    waitForChange: async (options: any) => { waits.push(options); await new Promise((done) => setTimeout(done, 5)); return { changed: true }; }
  };
  const result = await runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a"], pollMs: 60000, pickupTimeoutMs: 3 });
  assert.equal(result.status, "blocked");
  assert.equal(waits.length, 1);
  assert.equal(waits[0].scope, "fleet"); assert.equal(waits[0].timeoutMs, 60000); assert.equal(waits[0].sinceRevision, undefined);
  assert.equal(waits[0].signals.length, 2);
});

test("code-only retry requires quiescence and a confirmed absent pushed branch", async () => {
  const { reconcileFleetJobs } = await load();
  const now = Date.parse("2026-01-01T00:10:00Z");
  const job = { taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 2, state: "uncertain", uncertainAt: "2026-01-01T00:00:00Z" };
  let requeued = 0; const retryKeys: string[] = [];
  const repository = { listJobs: async () => [{ ...job }], reconcileJob: async ({ decision, idempotencyKey }: any) => { assert.equal(decision, "ready"); requeued++; retryKeys.push(idempotencyKey); } };
  const handoff = { recover: async () => ({ recovered: false, retryable: true, reason: "Assigned remote branch has no pushed commit" }) };
  const snapshot = { task: task(), nextAction: action, revision: 1 };
  const disabled = await reconcileFleetJobs({ repository, taskId: "task-a", leadEpoch: 3, snapshot, handoff, now, quiesceMs: 1000 });
  assert.equal(disabled.pending.length, 1); assert.equal(requeued, 0);
  const waiting = await reconcileFleetJobs({ repository, taskId: "task-a", leadEpoch: 3, snapshot, handoff, now, allowCodeOnlyRetry: true, quiesceMs: 700000 });
  assert.equal(waiting.pending[0].waitUntil, Date.parse(job.uncertainAt) + 700000); assert.equal(requeued, 0);
  const ready = await reconcileFleetJobs({ repository, taskId: "task-a", leadEpoch: 3, snapshot, handoff, now, allowCodeOnlyRetry: true, quiesceMs: 1000 });
  assert.equal(ready.pending.length, 0); assert.equal(ready.jobs[0].state, "ready"); assert.equal(requeued, 1);
  await reconcileFleetJobs({ repository, taskId: "task-a", leadEpoch: 3, snapshot, handoff, now, allowCodeOnlyRetry: true, quiesceMs: 1000 });
  assert.equal(requeued, 2); assert.notEqual(retryKeys[0], retryKeys[1]);
});

test("lost report after push is recovered, integrated, and canonically completed once", async () => {
  const { runFleetCoordinator } = await load();
  let done = false; let integrations = 0; let reconciled = false; let recoveredReport = false;
  const job: any = { taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 3, state: "uncertain", baseCommit: "a".repeat(40), branch: "worker/job-a", ownedPaths: ["src/a.ts"] };
  const repository = {
    readTask: async () => ({ task: task(done ? "done" : "todo"), nextAction: done ? { classification: "await_user", gate: "G2_codereview" } : action, revision: done ? 6 : 5 }),
    claimLead: async () => ({ epoch: 10 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [job], scheduleJob: async () => { throw new Error("duplicate schedule"); },
    recoverJob: async ({ commitSha, changedPaths }: any) => { assert.equal(commitSha, "b".repeat(40)); assert.deepEqual(changedPaths, ["src/a.ts"]); recoveredReport = true; job.state = "reported"; },
    reconcileJob: async ({ decision }: any) => { assert.equal(decision, "integrated"); assert.equal(job.state, "reported"); assert.equal(done, true); reconciled = true; job.state = "integrated"; },
    saveGateSnapshot: async () => ({ snapshotId: "snap-a" })
  };
  const handoff = {
    recover: async () => ({ recovered: true, valid: true, report: { commitSha: "b".repeat(40), changedPaths: ["src/a.ts"] } }),
    currentCommit: async () => "c".repeat(40),
    integrate: async ({ job: received }: any) => { assert.equal(received.report.commitSha, "b".repeat(40)); integrations++; return { integrationCommit: "c".repeat(40), commitSha: "b".repeat(40) }; }
  };
  const result = await runFleetCoordinator({ repository, taskId: "task-a", workerIds: ["worker-a"], handoff, completeItem: async () => { done = true; }, gateView: async () => "G2 review" });
  assert.equal(result.status, "gate"); assert.equal(integrations, 1); assert.equal(recoveredReport, true); assert.equal(reconciled, true);
});

test("restart after canonical completion finalizes an uncertain report without redispatch", async () => {
  const { runFleetCoordinator } = await load();
  let recovered = false; let integrated = false;
  const repository = {
    readTask: async () => ({ task: task("done"), nextAction: { classification: "await_user", gate: "G2_codereview" }, revision: 9 }),
    claimLead: async () => ({ epoch: 11 }), renewLead: async () => {}, releaseLead: async () => {},
    listJobs: async () => [{ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 3, state: "uncertain" }],
    recoverJob: async ({ leadEpoch }: any) => { assert.equal(leadEpoch, 11); recovered = true; },
    reconcileJob: async ({ decision }: any) => { assert.equal(decision, "integrated"); assert.equal(recovered, true); integrated = true; },
    scheduleJob: async () => { throw new Error("duplicate schedule"); }, saveGateSnapshot: async () => ({ snapshotId: "snap-a" })
  };
  const gate = await runFleetCoordinator({ repository, taskId: "task-a", gateView: async () => "G2 review", handoff: { recover: async () => ({ recovered: true, valid: true, alreadyIntegrated: true, commitSha: "b".repeat(40), report: { commitSha: "b".repeat(40), changedPaths: ["src/a.ts"] } }), currentCommit: async () => "c".repeat(40) } });
  assert.equal(gate.status, "gate"); assert.equal(integrated, true);
});

test("worker checkpoints session only after the completed turn and before reporting", async () => {
  const { runFleetWorker } = await load();
  const calls: string[] = [];
  const repository = {
    claimJob: async () => ({ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 5, agent: "codex", state: "leased" }),
    renewJob: async () => {},
    checkpointJob: async ({ sessionId, epoch }: any) => { assert.equal(sessionId, "session-a"); assert.equal(epoch, 5); calls.push("checkpoint"); },
    reportJob: async ({ report }: any) => { assert.equal(report.commitSha, "abc123"); assert.deepEqual(report.changedPaths, ["src/a.ts"]); calls.push("report"); },
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 })
  };
  const driver = async ({ onSessionId }: any) => { await onSessionId("session-a"); calls.push("driver-end"); return { sessionId: "session-a" }; };
  const handoff = { prepare: async () => ({ root: "/tmp/worker-a" }), observe: async () => ({ done: true }), finish: async () => ({ commitSha: "abc123", changedPaths: ["src/a.ts"] }) };
  const result = await runFleetWorker({ repository, workerId: "worker-a", driver, packet: async () => "Do T1", handoff });
  assert.equal(result.status, "reported"); assert.deepEqual(calls, ["driver-end", "checkpoint", "report"]);
});

test("worker skips canonically completed item after restart", async () => {
  const { runFleetWorker } = await load();
  let invoked = false;
  const repository = {
    claimJob: async () => ({ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 2, epoch: 6, agent: "claude" }),
    renewJob: async () => {}, checkpointJob: async () => {},
    reportJob: async ({ report }: any) => { assert.equal(report.status, "superseded"); },
    readTask: async () => ({ task: task("done"), nextAction: { classification: "complete" }, revision: 9 })
  };
  const handoff = { prepare: async () => ({ root: "/tmp/worker-a" }), observe: async () => ({ done: false }), finish: async () => {} };
  const result = await runFleetWorker({ repository, driver: async () => { invoked = true; }, packet: async () => "packet", handoff });
  assert.equal(result.status, "superseded"); assert.equal(invoked, false);
});

test("worker resets stalls on changed fingerprints and stops on repeated observations", async () => {
  const { runFleetWorker } = await load();
  let turns = 0;
  let report: any;
  const repository = {
    claimJob: async () => ({ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 1, agent: "codex" }),
    renewJob: async () => {}, checkpointJob: async () => {},
    reportJob: async (input: any) => { report = input.report; },
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 })
  };
  const fingerprints = ["a", "a", "b", "b", "b"];
  const handoff = { prepare: async () => ({ root: "/tmp/worker-a" }), observe: async () => ({ done: false, fingerprint: fingerprints[turns - 1] }), finish: async () => {} };
  const result = await runFleetWorker({ repository, workerId: "worker-a", driver: async () => { turns++; return {}; }, packet: async () => "packet", handoff, limits: { maxStallTurns: 2 } });
  assert.equal(turns, 5);
  assert.equal(result.status, "uncertain");
  assert.match(report.reason, /2 worker turns without observable progress/);
});

test("worker does not checkpoint or push after its lease expires at turn boundary", async () => {
  const { runFleetWorker } = await load();
  let checkpointed = false, finished = false, reported = false;
  const repository = {
    claimJob: async () => ({ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 5, agent: "codex" }),
    renewJob: async () => { throw new Error("lease expired"); },
    checkpointJob: async () => { checkpointed = true; },
    reportJob: async () => { reported = true; },
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 })
  };
  const driver = async ({ onSessionId }: any) => { await onSessionId("session-a"); return { sessionId: "session-a" }; };
  const handoff = { prepare: async () => ({ root: "/tmp/worker-a" }), observe: async () => ({ done: true }), finish: async () => { finished = true; } };
  await assert.rejects(() => runFleetWorker({ repository, workerId: "worker-a", driver, packet: async () => "Do T1", handoff }), /lease expired/);
  assert.equal(checkpointed, false); assert.equal(finished, false); assert.equal(reported, false);
});

test("fleet worker prompt carries each instruction sentence exactly once", async () => {
  const { runFleetWorker } = await load();
  const prompts: string[] = [];
  const repository = {
    claimJob: async () => ({ taskId: "task-a", itemId: "T1", assignmentId: "job-a", attempt: 1, epoch: 1, agent: "codex" }),
    renewJob: async () => {}, checkpointJob: async () => {}, reportJob: async () => {},
    readTask: async () => ({ task: task(), nextAction: action, revision: 1 })
  };
  const handoff = { prepare: async () => ({ root: "/tmp/worker-a" }), observe: async () => ({ done: true }), finish: async () => ({ commitSha: "abc", changedPaths: ["src/a.ts"] }) };
  await runFleetWorker({ repository, workerId: "worker-a", workerAgent: "codex", handoff, packet: async () => "task packet", driver: async ({ prompt }: any) => { prompts.push(prompt); return {}; } });
  assert.equal(prompts.length, 1);
  const occurrences = (needle: string) => String(prompts[0]).split(needle).length - 1;
  for (const sentence of ["Worker scope: modify only assigned paths.", "Do not mutate AI-DLC lifecycle state or approve any gate.", "AI-DLC-COMMIT: type(scope): subject", "followed by AI-DLC-ITEM-COMPLETE on its own line."]) {
    assert.equal(occurrences(sentence), 1, sentence);
  }
});
