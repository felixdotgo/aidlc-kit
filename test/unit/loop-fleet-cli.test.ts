import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { join, resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-fleet-cli.mjs"));

test("worker without Docker configuration fails before claiming a job", async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-legacy-worker-"));
  const job = { id: "job-a", taskId: "task-a", itemId: "T1", workerId: "worker-a", agent: "claude", state: "ready" };
  const calls: string[] = [];
  const callTool = async ({ name }: { name: string }) => {
    calls.push(name);
    if (name === "fleet_get") return { revision: 1, fleet: { jobs: { "job-a": job } } };
    if (name === "job_claim") return { fleet: { jobs: { "job-a": { ...job, state: "leased", epoch: 1, attempt: 1 } } } };
    throw new Error(`Unexpected call ${name}`);
  };
  try {
    const env = { PATH: root, AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_ID: "worker-a", AIDLC_FLEET_WORKTREES_ROOT: `${root}-worktrees` };
    const { runFleetCli } = await load();
    await assert.rejects(runFleetCli(["worker", "--once"], { callTool, env, out: () => {} }), /AIDLC_WORKER_DOCKER_IMAGE is required/);
    assert.deepEqual(calls, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fleet CLI provider mapping accepts opencode for the host lead and workers", async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-opencode-"));
  try {
    mkdirSync(join(root, ".agents/aidlc/scripts"), { recursive: true });
    writeFileSync(join(root, ".agents/aidlc/scripts/remote-state.mjs"), "");
    const fleet = { jobs: {}, leads: { first: { epoch: 1 } } };
    const callTool = async ({ name }: { name: string }) => {
      if (name === "fleet_get") return { revision: 1, fleet };
      if (name === "task_get") return { revision: 1, task: { id: "first", title: "Review", gate: "G0_confirm", status: "blocked_on_user", risk: "normal", areas: ["root"], artifacts: {}, decisions: [], tasks: [], evidence: [] }, nextAction: { classification: "await_user", gate: "G0_confirm" } };
      if (name === "run_claim" || name === "run_release") return { fleet };
      if (name === "gate_snapshot_put") return { id: "snapshot-1" };
      throw new Error(`Unexpected call ${name}`);
    };
    const env = { PATH: process.env.PATH ?? "", AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_IDS: "worker", AIDLC_FLEET_WORKER_PROVIDERS: JSON.stringify({ worker: "opencode" }), AIDLC_FLEET_AGENT: "opencode", AIDLC_FLEET_INTEGRATION_BRANCH: "main", AIDLC_FLEET_POLL_MS: "1000" };
    const { runFleetCli } = await load();
    const result = await runFleetCli(["coordinator", "first", "--once"], { callTool, env, out: () => {} });
    assert.equal(result.status, "gate");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Fake `docker` on PATH: logs each invocation; `image inspect` succeeds only for
// images listed in `present` (or built via `docker build -t <tag>`).
function fakeDocker(dir: string) {
  const bin = join(dir, "bin"), log = join(dir, "docker.log"), present = join(dir, "present");
  mkdirSync(bin, { recursive: true }); mkdirSync(present, { recursive: true });
  writeFileSync(join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  "image inspect")
    for last; do :; done
    case "$last" in sha256:*) [ "$3" = "--format" ] && printf '%s\\n' "$last"; exit 0 ;; esac
    tag=$(printf '%s' "$last" | tr '/:' '__')
    [ -f '${present}'/"$tag" ] || exit 1
    [ "$3" = "--format" ] && printf 'sha256:%064d\\n' 0
    exit 0 ;;
  "build -f")
    tag=$(printf '%s' "$5" | tr '/:' '__')
    : > '${present}'/"$tag"
    exit 0 ;;
esac
exit 0
`);
  chmodSync(join(bin, "docker"), 0o755);
  return { bin, lines: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []), mark: (tag: string) => writeFileSync(join(present, tag.replace(/[/:]/g, "_")), "") };
}
const idleWorkerTool = (calls: string[]) => async ({ name }: { name: string }) => { calls.push(name); if (name === "fleet_get") return { revision: 1, fleet: { jobs: {} } }; throw new Error(`Unexpected call ${name}`); };

test("OpenCode fleet worker uses the configured worker image and its model's credential", { skip: process.platform === "win32" || !process.getuid?.() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-opencode-worker-"));
  try {
    const docker = fakeDocker(root);
    docker.mark("custom-opencode:tag");
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ loop: { workerImage: { opencode: "custom-opencode:tag" } } }));
    const calls: string[] = [];
    const env = { PATH: `${docker.bin}:/usr/bin:/bin`, AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_ID: "worker-a", AIDLC_FLEET_WORKER_AGENT: "opencode", AIDLC_OPENCODE_MODEL: "anthropic/claude-sonnet", ANTHROPIC_API_KEY: "anthropic-secret", AIDLC_FLEET_WORKTREES_ROOT: `${root}-worktrees` };
    const { runFleetCli } = await load();
    const result = await runFleetCli(["worker", "--once"], { callTool: idleWorkerTool(calls), env, out: () => {} });
    assert.equal(result.status, "idle");
    const lines = docker.lines();
    assert.ok(lines.includes("image inspect --format {{.Id}} custom-opencode:tag"));
    assert.ok(!lines.some((line) => line.startsWith("build")));
    const run = lines.find((line) => line.startsWith("run "));
    assert.ok(run, "preflight container did not run");
    assert.match(run!, /^run --rm --interactive --name aidlc-worker-preflight-[0-9a-f-]{36} --read-only /);
    assert.ok(lines.some((line) => /^rm -f aidlc-worker-preflight-[0-9a-f-]{36}$/.test(line)), "the preflight container is removed");
    assert.match(run!, /--env ANTHROPIC_API_KEY /);
    assert.match(run!, /--entrypoint opencode sha256:0{64} --version$/);
    assert.ok(!lines.join("\n").includes("anthropic-secret"));
    assert.deepEqual(calls, ["fleet_get"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an idle fleet worker waits for a fleet change since its last read instead of sleeping pollMs", { skip: process.platform === "win32" || !process.getuid?.() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-idle-wait-"));
  try {
    const docker = fakeDocker(root);
    docker.mark("custom-opencode:tag");
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ loop: { workerImage: { opencode: "custom-opencode:tag" } } }));
    const env = { PATH: `${docker.bin}:/usr/bin:/bin`, AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_ID: "worker-a", AIDLC_FLEET_WORKER_AGENT: "opencode", AIDLC_OPENCODE_MODEL: "anthropic/claude-sonnet", ANTHROPIC_API_KEY: "anthropic-secret", AIDLC_FLEET_WORKTREES_ROOT: `${root}-worktrees`, AIDLC_FLEET_POLL_MS: "300000" };
    const stop = new AbortController();
    const waits: any[] = [];
    const callTool = async ({ name, args }: { name: string; args: any }) => {
      if (name === "fleet_get") return { revision: 4, fleet: { jobs: {} } };
      if (name === "workspace_wait") { waits.push(args); stop.abort(); return { revision: 5, changed: true }; }
      throw new Error(`Unexpected call ${name}`);
    };
    const { runFleetCli } = await load();
    const result = await runFleetCli(["worker"], { callTool, env, out: () => {}, signal: stop.signal });
    assert.equal(result.status, "stopped");
    assert.deepEqual(waits, [{ workspace: "workspace", scope: "fleet", sinceRevision: 4, waitMs: 15000 }]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fleet worker resolves its provider from the worker mapping and builds the missing default image", { skip: process.platform === "win32" || !process.getuid?.() }, async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-default-image-"));
  try {
    const docker = fakeDocker(root);
    mkdirSync(join(root, ".agents/aidlc/docker"), { recursive: true });
    writeFileSync(join(root, ".agents/aidlc/docker/Dockerfile.claude"), "FROM scratch\n");
    const calls: string[] = [];
    const events: any[] = [];
    const env = { PATH: `${docker.bin}:/usr/bin:/bin`, AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_ID: "worker-a", AIDLC_FLEET_WORKER_PROVIDERS: JSON.stringify({ "worker-a": "claude", "worker-b": "codex" }), ANTHROPIC_API_KEY: "secret", AIDLC_FLEET_WORKTREES_ROOT: `${root}-worktrees`,
      // A worker machine that copied the lead env: the lead's provider must not override this worker's mapping.
      AIDLC_FLEET_AGENT: "codex" };
    const { runFleetCli } = await load();
    const result = await runFleetCli(["worker", "--once"], { callTool: idleWorkerTool(calls), env, out: () => { throw new Error("out must not be used with onEvent"); }, onEvent: (event: any) => events.push(event) });
    assert.equal(result.status, "idle");
    const lines = docker.lines();
    const build = lines.findIndex((line) => line.startsWith("build "));
    assert.ok(build >= 0, "missing default image was not built");
    assert.match(lines[build]!, /-t aidlc-worker-claude:[0-9a-f]{12} /);
    assert.ok(lines.slice(build).some((line) => /^image inspect --format \{\{\.Id\}\} aidlc-worker-claude:[0-9a-f]{12}$/.test(line)));
    assert.match(lines.find((line) => line.startsWith("run "))!, /--env ANTHROPIC_API_KEY .*--entrypoint claude /);
    assert.ok(events.some((event) => event.type === "worker_image_build" && /^aidlc-worker-claude:[0-9a-f]{12}$/.test(event.image)));
    assert.ok(events.some((event) => event.status === "idle"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const role of ["coordinator", "feature"]) for (const once of [false, true]) {
  test(`${role} returns a gate without polling or dispatching further tasks${once ? " (--once)" : ""}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-cli-"));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);
    const reads: string[] = [];
    const fleet = { features: { feature: { integrationBranch: "main" } }, jobs: {}, leads: { first: { epoch: 1 } } };
    const callTool = async ({ name, args }: { name: string; args: Record<string, any> }) => {
      if (name === "fleet_get") return { revision: 1, fleet };
      if (name === "feature_ready") return { items: [{ taskId: "first", ready: true, blockers: [] }, { taskId: "second", ready: true, blockers: [] }] };
      if (name === "task_get") {
        reads.push(args.taskId);
        return { revision: 1, task: { id: args.taskId, title: "Review", gate: "G0_confirm", status: "blocked_on_user", risk: "normal", areas: ["root"], artifacts: {}, decisions: [], tasks: [], evidence: [] }, nextAction: { classification: "await_user", gate: "G0_confirm" } };
      }
      if (name === "run_claim" || name === "run_release") return { fleet };
      if (name === "gate_snapshot_put") return { id: "snapshot-1" };
      throw new Error(`Unexpected call ${name}`);
    };
    try {
      mkdirSync(join(root, ".agents/aidlc/scripts"), { recursive: true });
      writeFileSync(join(root, ".agents/aidlc/scripts/remote-state.mjs"), "");
      const env = { AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_IDS: "worker", AIDLC_FLEET_INTEGRATION_BRANCH: "main", AIDLC_FLEET_POLL_MS: "1000" };
      const { runFleetCli } = await load();
      const result = await runFleetCli([role, role === "feature" ? "feature" : "first", ...(once ? ["--once"] : [])], { callTool, env, out: () => {}, signal: controller.signal });
      assert.equal(result.status, "gate");
      const gate = role === "feature" ? result.results[0] : result;
      assert.equal(gate.snapshotId, "snapshot-1");
      assert.equal(gate.taskId, "first");
      assert.match(gate.gateView, /Confirm requirements/);
      assert.ok(reads.length > 0);
      assert.ok(reads.every((id) => id === "first"));
    } finally {
      clearTimeout(timer);
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("supervisor waits at a fenced gate checkpoint and resumes after real reviewer approval", async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-supervisor-cli-"));
  try {
    mkdirSync(join(root, ".agents/aidlc/scripts"), { recursive: true });
    writeFileSync(join(root, ".agents/aidlc/scripts/remote-state.mjs"), "");
    let revision = 2;
    let task: any = { id: "first", phase: "clarify", gate: "G0_confirm", status: "active", evidence: [] };
    let checkpoint: any = null;
    const fleet: any = { jobs: {}, leads: {}, supervisors: {} };
    const calls: string[] = [];
    const events: any[] = [];
    const claims: any[] = [];
    const callTool = async ({ name, args }: { name: string; args: Record<string, any> }) => {
      calls.push(name);
      if (name === "fleet_get") return { revision, fleet };
      if (name === "supervisor_claim") { fleet.supervisors.first = { epoch: 7 }; return { fleet: { supervisors: { first: { epoch: 7 } } } }; }
      if (name === "supervisor_heartbeat" || name === "supervisor_release") return { fleet: {} };
      if (name === "task_get") return { revision, task, nextAction: task.status === "active" ? { classification: "run_phase" } : { classification: "await_user", gate: task.gate } };
      if (name === "gate_checkpoint_get") return checkpoint;
      if (name === "run_claim") { const epoch = 5 + claims.length; fleet.leads.first = { epoch }; claims.push(args); return { fleet: { leads: { first: { epoch } } } }; }
      throw new Error(`Unexpected call ${name}`);
    };
    const turns: any[] = [];
    const taskDigestOf = (value: any) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const coordinator = async (options: any) => {
      turns.push(options);
      if (turns.length === 1) {
        assert.equal(options.claimedLead.epoch, 5);
        assert.deepEqual(options.workerIds, ["worker"]);
        assert.equal(options.workerProviders.worker, "codex");
        task = { ...task, status: "blocked_on_user" };
        checkpoint = { status: "pending", gate: "G0_confirm", snapshotId: "snapshot-1", taskId: "first", taskDigest: taskDigestOf(task) };
        return { status: "gate", taskId: "first", gate: "G0_confirm", snapshotId: "snapshot-1", revision, gateView: "Confirm requirements" };
      }
      return { status: "complete", taskId: "first" };
    };
    const flip = setTimeout(() => {
      checkpoint = { status: "approved", gate: "G0_confirm", snapshotId: "snapshot-1", approvalRevision: revision, taskId: "first" };
      task = { ...task, phase: "plan", status: "active" };
    }, 400);
    try {
      const env = { PATH: process.env.PATH ?? "", AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_IDS: "worker", AIDLC_FLEET_INTEGRATION_BRANCH: "main", AIDLC_FLEET_POLL_MS: "1000" };
      const { runFleetCli } = await load();
      const result = await runFleetCli(["supervisor", "first"], { callTool, env, out: (line: string) => events.push(JSON.parse(line)), coordinator });
      assert.equal(result.status, "complete");
      assert.equal(turns.length, 2);
      assert.ok(claims.length >= 2);
      assert.equal(claims[0].supervisorEpoch, 7);
      assert.equal(claims[0].checkpointSnapshotId, undefined);
      assert.equal(claims[1].supervisorEpoch, 7);
      assert.equal(claims[1].supervisorOwnerToken.length >= 32, true);
      assert.equal(claims[1].checkpointSnapshotId, "snapshot-1");
      assert.equal(claims[1].checkpointApprovalRevision, revision);
      assert.ok(calls.includes("supervisor_claim"));
      assert.ok(calls.includes("supervisor_release"));
      assert.ok(events.some((event) => event.type === "waiting"));
      assert.ok(events.some((event) => event.type === "gate"));
      await assert.rejects(runFleetCli(["supervisor", "first", "--once"], { callTool, env, out: () => {} }), /Usage: aidlc-fleet/);
    } finally { clearTimeout(flip); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("supervisor passes untilStop, signals, and onEvent through and returns at the gate", async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-until-stop-"));
  try {
    mkdirSync(join(root, ".agents/aidlc/scripts"), { recursive: true });
    writeFileSync(join(root, ".agents/aidlc/scripts/remote-state.mjs"), "");
    const task: any = { id: "first", phase: "clarify", gate: "G0_confirm", status: "active", evidence: [] };
    const fleet: any = { jobs: {}, leads: {}, supervisors: {} };
    const calls: string[] = [];
    const callTool = async ({ name }: { name: string }) => {
      calls.push(name);
      if (name === "fleet_get") return { revision: 2, fleet };
      if (name === "supervisor_claim") return { fleet: { supervisors: { first: { epoch: 7 } } } };
      if (name === "supervisor_heartbeat" || name === "supervisor_release") return { fleet: {} };
      if (name === "task_get") return { revision: 2, task, nextAction: { classification: "run_phase" } };
      if (name === "gate_checkpoint_get") return null;
      if (name === "run_claim") return { fleet: { leads: { first: { epoch: 5 } } } };
      throw new Error(`Unexpected call ${name}`);
    };
    const stop = new AbortController(), cancel = new AbortController();
    let options: any;
    const coordinator = async (input: any) => { options = input; return { status: "gate", taskId: "first", gate: "G0_confirm", snapshotId: "snapshot-1", revision: 2, gateView: "Confirm requirements" }; };
    const events: any[] = [];
    const env = { PATH: process.env.PATH ?? "", AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_IDS: "worker", AIDLC_FLEET_INTEGRATION_BRANCH: "main", AIDLC_FLEET_POLL_MS: "1000" };
    const { runFleetCli } = await load();
    const result = await runFleetCli(["supervisor", "first"], { callTool, env, out: () => { throw new Error("out must not be used with onEvent"); }, onEvent: (event: any) => events.push(event), signal: stop.signal, cancelSignal: cancel.signal, untilStop: true, coordinator });
    assert.deepEqual(result, { status: "gate", taskId: "first", gate: "G0_confirm", snapshotId: "snapshot-1", gateView: "Confirm requirements" });
    assert.equal(options.stopSignal, stop.signal);
    assert.equal(options.cancelSignal, cancel.signal);
    assert.ok(events.some((event) => event.type === "gate" && event.snapshotId === "snapshot-1"));
    assert.equal(events.at(-1).status, "gate");
    assert.equal(calls.filter((name) => name === "gate_checkpoint_get").length, 1);
    assert.ok(calls.includes("supervisor_release"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("fleet worker packet leaves the commit-message instruction to the shared worker footer", async () => {
  const { workerPacket } = await load();
  const job = { assignmentId: "a-1", attempt: 1, taskId: "task-a", itemId: "item-a", ownedPaths: ["src"], baseCommit: "abc", branch: "w/a" };
  for (const allowCodeOnlyRetry of [false, true]) {
    const packet = workerPacket({ allowCodeOnlyRetry }, { job, snapshot: { task: { title: "Title" } } });
    assert.match(packet, /Only change these owned paths: src\./);
    assert.equal(packet.includes("AI-DLC-COMMIT"), false);
    assert.equal(packet.includes("Conventional Commits"), false);
  }
});

test("fleet worker logs redact the service token and provider credential values", async (t) => {
  const { openFleetWorkerLog } = await load();
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-log-secrets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { AIDLC_FLEET_TOKEN: "fleet-token-value-0001", ANTHROPIC_API_KEY: "provider-credential-0002" };
  const job = { taskId: "task-a", itemId: "item-a", assignmentId: "assign-1", agent: "claude" };
  const events: any[] = [];
  const log = openFleetWorkerLog({ root, workerId: "worker-a", job, env, emit: (event: any) => events.push(event) });
  assert.ok(log, JSON.stringify(events));
  const child = { stdout: new PassThrough(), stderr: new PassThrough() };
  log.turnStart("aidlc-worker-1", 1);
  log.tee(child);
  child.stdout.write("auth fleet-token-value-0001 and key provider-credential-0002 done\n");
  await new Promise((done) => setImmediate(done));
  log.close();
  const text = readFileSync(join(root, ".agents/data/tasks/task-a/runtime/workers/assign-1.log"), "utf8");
  assert.doesNotMatch(text, /fleet-token-value-0001|provider-credential-0002/);
  assert.match(text, /auth \[REDACTED\] and key \[REDACTED\] done/);
});

test("AIDLC_FLEET_REVISION_RETRIES reaches the repository that runFleetCli builds", async () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-retries-"));
  try {
    mkdirSync(join(root, ".agents/aidlc/scripts"), { recursive: true });
    writeFileSync(join(root, ".agents/aidlc/scripts/remote-state.mjs"), "");
    const fleet: any = { jobs: {}, leads: {}, supervisors: {} };
    let conflicting = false;
    let heartbeats = 0;
    const callTool = async ({ name }: { name: string }) => {
      if (name === "fleet_get") return { revision: 1, fleet };
      if (name === "supervisor_claim") { fleet.supervisors.first = { epoch: 7 }; return { fleet: { supervisors: { first: { epoch: 7 } } } }; }
      if (name === "supervisor_heartbeat") {
        if (!conflicting) return { fleet: {} };
        heartbeats++;
        throw Object.assign(new Error("revision moved"), { code: "FLEET_CONFLICT", current: { revision: 2 } });
      }
      if (name === "supervisor_release") return { fleet: {} };
      if (name === "task_get") return { revision: 1, task: { id: "first", phase: "clarify", gate: "G0_confirm", status: "active", evidence: [] }, nextAction: { classification: "run_phase" } };
      if (name === "gate_checkpoint_get") return null;
      if (name === "run_claim") return { fleet: { leads: { first: { epoch: 5 } } } };
      throw new Error(`Unexpected call ${name}`);
    };
    const coordinator = async (options: any) => {
      conflicting = true;
      await assert.rejects(() => options.repository.renewSupervisor({ taskId: "first", leaseMs: 60000 }), /revision moved/);
      conflicting = false;
      return { status: "complete", taskId: "first" };
    };
    const env = { PATH: process.env.PATH ?? "", AIDLC_FLEET_PROJECT_ROOT: root, AIDLC_FLEET_URL: "https://example.invalid", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_WORKSPACE: "workspace", AIDLC_FLEET_WORKER_IDS: "worker", AIDLC_FLEET_INTEGRATION_BRANCH: "main", AIDLC_FLEET_REVISION_RETRIES: "1" };
    const { runFleetCli } = await load();
    const result = await runFleetCli(["supervisor", "first"], { callTool, env, out: () => {}, coordinator });
    assert.equal(result.status, "complete");
    assert.equal(heartbeats, 2, "one retry after the first attempt, not the default two");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The fleet driver runs every provider turn through the WorkerSandbox port: a fake sandbox stands in for Docker.
test("fleet driver runs a turn through the sandbox with the session's labels and removes the container", async () => {
  const { createIsolatedDriver } = await load();
  const { projectLabelValue, workerContainerLabels } = await import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-container.mjs")) as any;
  const workspace = mkdtempSync(join(tmpdir(), "aidlc-fleet-driver-"));
  try {
    const labels = workerContainerLabels({ root: workspace, taskId: "task", itemId: "item", workerId: "worker-a", assignmentId: "assignment" });
    assert.equal(labels["aidlc.project"], projectLabelValue(workspace));
    const session = { agent: "codex", home: "/session-home", labels, sessionId: null, turns: 0, log: null };
    const sessions = new Map([[workspace, session]]);
    const spawned: any[] = [], disposed: string[] = [];
    const script = `process.stdin.resume(); console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-9" }));
      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })); setTimeout(() => process.exit(0), 50);`;
    const sandbox = {
      preflight: () => "unused",
      spawnTurn: (request: any) => { spawned.push(request); return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] }); },
      dispose: (name: string) => { disposed.push(name); },
    };
    const image = `sha256:${"d".repeat(64)}`;
    const driver = createIsolatedDriver({ env: { PATH: process.env.PATH, OPENAI_API_KEY: "secret" }, sandbox, image, sessions });
    const result = await driver({ agent: "codex", root: workspace, prompt: "go", timeoutMs: 20000 });
    assert.equal(result.sessionId, "thread-9");
    assert.equal(session.sessionId, "thread-9");
    assert.equal(session.turns, 1);
    assert.equal(spawned.length, 1);
    const { containerName, ...request } = spawned[0];
    assert.deepEqual({ workspace: request.workspace, image: request.image, command: request.command, credentialEnv: request.credentialEnv, sessionHome: request.sessionHome, labels: request.labels },
      { workspace, image, command: "codex", credentialEnv: ["OPENAI_API_KEY"], sessionHome: "/session-home", labels });
    assert.match(containerName, /^aidlc-worker-[0-9a-f-]{36}$/);
    assert.deepEqual(disposed, [containerName]);
    await assert.rejects(() => driver({ agent: "codex", root: workspace, prompt: "go", timeoutMs: 20000, sessionId: "another" }), /not recoverable/);
    await assert.rejects(() => driver({ agent: "codex", root: "/elsewhere", prompt: "go", timeoutMs: 20000 }), /not recoverable/);
    assert.equal(spawned.length, 1);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});
