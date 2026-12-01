import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-workers.mjs"));
const loadDocker = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-docker.mjs"));
const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
function fixture(t: any) {
  const parent = mkdtempSync(join(tmpdir(), "aidlc-local-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "repo"); mkdirSync(root); git(root, "init", "-b", "main");
  writeFileSync(join(root, "a.txt"), "base\n"); git(root, "add", "a.txt");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base");
  return { root, worktreesRoot: join(parent, "worktrees") };
}
const jobs = [{ itemId: "one", workerId: "worker", agent: "codex", ownedPaths: ["a.txt"], prompt: "Implement A" }];
const hooks = { claim: async () => ({ id: "assignment" }), heartbeat: async () => {}, report: async () => {}, release: async () => {} };

test("local workers fail closed without Docker isolation configuration", async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks }), /Docker worker isolation/);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "base\n");
});

test("local workers reject overlapping scopes before Docker dispatch", async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const second = { ...jobs[0], itemId: "two", workerId: "second" };
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs: [...jobs, second], ...hooks }), /Overlapping/);
});

test("local workers keep last-resort guards for path-segment overlap and duplicate workers", async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const nested = [{ ...jobs[0], ownedPaths: ["src/"] }, { ...jobs[0], itemId: "two", workerId: "second", ownedPaths: ["src/a.ts"] }];
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs: nested, ...hooks }), /Overlapping assignment scope: src\/a\.ts/);
  const sibling = [{ ...jobs[0], ownedPaths: ["src"] }, { ...jobs[0], itemId: "two", workerId: "second", ownedPaths: ["srcx"] }];
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs: sibling, ...hooks }), /Docker worker isolation/);
  const sameWorker = [jobs[0], { ...jobs[0], itemId: "two", ownedPaths: ["b.txt"] }];
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs: sameWorker, ...hooks }), /distinct within a batch/);
});

test("local workers accept OpenCode and still require Docker isolation", async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const opencodeJobs = [{ ...jobs[0], agent: "opencode" }];
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs: opencodeJobs, ...hooks }), /Docker worker isolation/);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "base\n");
});

// Fake `docker` on PATH standing in for the engine: `image inspect` yields an
// immutable id, `run … --version` passes preflight, and `run … exec` plays a
// one-turn codex session that edits a.txt in the bind-mounted snapshot and
// writes to both stdout (JSONL) and stderr. A marker file `fail-<itemId>` in
// the worktrees root (the snapshot's parent) makes that item's turn exit 1
// instead (simulated job failure). Every invocation is logged.
function fakeDocker(dir: string) {
  const bin = join(dir, "bin"), log = join(dir, "docker.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1" in
  image) printf 'sha256:%064d\\n' 0; exit 0 ;;
  run)
    cat >> '${log}.stdin'
    for last; do :; done
    [ "$last" = "--version" ] && exit 0
    ws=""
    for arg; do case "$arg" in type=bind,src=*,dst=/workspace) ws=\${arg#type=bind,src=}; ws=\${ws%,dst=/workspace} ;; esac; done
    item=""
    for arg; do case "$arg" in aidlc.item=*) item=\${arg#aidlc.item=} ;; esac; done
    if [ -n "$item" ] && [ -e "$(dirname "$ws")/fail-$item" ]; then
      printf '%s\\n' '{"type":"thread.started","thread_id":"thread-1"}'
      printf 'simulated worker failure for %s\\n' "$item" >&2
      exit 1
    fi
    printf 'isolated\\n' > "$ws/a.txt"
    printf '%s\\n' '{"type":"thread.started","thread_id":"thread-1"}'
    printf 'fake docker stderr\\n' >&2
    printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Done.\\nAI-DLC-COMMIT: feat(a): isolate a.txt\\nAI-DLC-ITEM-COMPLETE"}}'
    printf '%s\\n' '{"type":"turn.completed","usage":{"input_tokens":7,"output_tokens":3}}'
    exit 0 ;;
esac
exit 0
`);
  chmodSync(join(bin, "docker"), 0o755);
  return { bin, lines: () => readFileSync(log, "utf8").trim().split("\n"), stdin: () => readFileSync(`${log}.stdin`, "utf8") };
}

test("local worker batch labels its container and records the container index and raw log", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load(), { projectLabelValue } = await loadDocker();
  const docker = fakeDocker(join(root, "..", "fake"));
  const prior = { PATH: process.env.PATH, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  process.env.PATH = `${docker.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`; process.env.OPENAI_API_KEY = "test-only";
  t.after(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const events: any[] = [], recorded: string[][] = [];
  const recordIntegration = async (_root: string, taskId: string, assignmentId: string, commit: string) => { recorded.push([taskId, assignmentId, commit]); };
  const result = await runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, recordIntegration, onEvent: (event: any) => { events.push(event); }, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } });
  assert.equal(result.length, 1); assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "isolated\n");
  assert.deepEqual(recorded, [["task", "assignment", result[0].integrationCommit]]);
  // The job outcome carries the worker's usage summed over its turns (one turn here).
  assert.deepEqual(result[0].usage, { inputTokens: 7, cachedInputTokens: 0, outputTokens: 3, costUsd: null, turns: 1 });
  const run = docker.lines().find((line) => line.startsWith("run ") && line.includes(" exec "));
  assert.ok(run, "worker turn ran through docker");
  const name = run!.match(/--name (aidlc-worker-[0-9a-f-]+)/)![1]!;
  assert.ok(run!.includes(`--name ${name} --label aidlc.task=task --label aidlc.item=one --label aidlc.worker=worker --label aidlc.assignment=assignment --label aidlc.project=${projectLabelValue(root)} --read-only`), run);
  assert.ok(!docker.lines().some((line) => line.includes("--version") && line.includes("--label")), "preflight carries no labels");
  // The turn runs on the immutable image ID the preflight resolved, with the shared flags in the shared order.
  assert.ok(run!.startsWith("run --rm --interactive --name aidlc-worker-"), run);
  assert.match(run!, / --read-only --user \d+:\d+ --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 2g --cpus 2 --tmpfs \/tmp:rw,nosuid,nodev,size=256m /);
  assert.match(run!, / --entrypoint codex sha256:0{64} exec /);
  const workers = join(root, ".agents/data/tasks/task/runtime/workers");
  const index = JSON.parse(readFileSync(join(workers, "index.json"), "utf8"));
  assert.equal(index.length, 1);
  const { startedAt, endedAt, host, ...entry } = index[0];
  assert.deepEqual(entry, { name, assignmentId: "assignment", itemId: "one", workerId: "worker", agent: "codex", mode: "local", turn: 1, exitCode: 0, log: "assignment.log" });
  assert.ok(typeof host === "string" && host && Date.parse(startedAt) <= Date.parse(endedAt));
  const text = readFileSync(join(workers, "assignment.log"), "utf8");
  assert.ok(text.startsWith(`--- turn 1 container ${name} `), text);
  assert.ok(text.includes('{"type":"thread.started","thread_id":"thread-1"}\n') && text.includes("fake docker stderr\n") && text.includes('{"type":"turn.completed","usage":{"input_tokens":7,"output_tokens":3}}\n'), "raw stdout and stderr are teed");
  assert.match(text, new RegExp(`\\n--- end turn 1 container ${name} exit 0 [^ ]+ ---\\n$`));
  // Raw output never leaks into the live log: agent text stays a one-line summary and no diagnostic was needed.
  assert.ok(!events.some((event) => event.type === "diagnostic"), JSON.stringify(events.filter((event) => event.type === "diagnostic")));
  for (const event of events.filter((candidate) => candidate.type === "agent_text")) assert.ok(!/\n/.test(event.text) && !event.text.includes("AI-DLC-ITEM-COMPLETE"));
  assert.ok(events.some((event) => event.type === "job_integrated" && event.actor === "worker"));
});

test("local worker batch runs through an injected WorkerSandbox: preflight once per provider, labelled turn, certain disposal", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load(), { projectLabelValue } = await loadDocker();
  const preflights: any[] = [], spawned: any[] = [], disposed: string[] = [];
  const script = `const fs = require("fs"); process.stdin.resume(); fs.writeFileSync(process.argv[1] + "/a.txt", "sandboxed\\n");
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-1" }));
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done.\\nAI-DLC-COMMIT: feat(a): sandbox a.txt\\nAI-DLC-ITEM-COMPLETE" } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } })); setTimeout(() => process.exit(0), 50);`;
  const sandbox = {
    preflight: (request: any) => { preflights.push(request); return `sha256:${"c".repeat(64)}`; },
    spawnTurn: (request: any) => { spawned.push(request); return spawn(process.execPath, ["-e", script, request.workspace], { stdio: ["pipe", "pipe", "pipe"] }); },
    dispose: (name: string) => { disposed.push(name); },
  };
  const prior = process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY = "test-only";
  t.after(() => { if (prior === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prior; });
  const recordIntegration = async () => {};
  const result = await runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, recordIntegration, sandbox, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } });
  assert.equal(result.length, 1);
  assert.deepEqual(preflights, [{ agent: "codex", image: "worker:test", credentialEnv: ["OPENAI_API_KEY"] }]);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].image, `sha256:${"c".repeat(64)}`);
  assert.deepEqual(spawned[0].labels, { "aidlc.task": "task", "aidlc.item": "one", "aidlc.worker": "worker", "aidlc.assignment": "assignment", "aidlc.project": projectLabelValue(root) });
  assert.match(spawned[0].containerName, /^aidlc-worker-[0-9a-f-]{36}$/);
  assert.deepEqual(disposed, [spawned[0].containerName]);
});

test("local worker prompt carries the instruction footer exactly once and lists the owned paths", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const docker = fakeDocker(join(root, "..", "fake"));
  const prior = { PATH: process.env.PATH, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  process.env.PATH = `${docker.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`; process.env.OPENAI_API_KEY = "test-only";
  t.after(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const recordIntegration = async () => {};
  await runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, recordIntegration, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } });
  const prompt = docker.stdin();
  const occurrences = (needle: string) => prompt.split(needle).length - 1;
  assert.ok(prompt.startsWith("Implement A"), prompt);
  assert.equal(occurrences("AI-DLC-ITEM-COMPLETE"), 1, prompt);
  assert.equal(occurrences("Do not modify AI-DLC lifecycle state"), 1, prompt);
  assert.equal(occurrences("Conventional Commits"), 1, prompt);
  assert.ok(prompt.includes("Only modify assigned paths: a.txt."), prompt);
});

test("Docker worker isolates and integrates its scoped snapshot", { skip: !process.env.AIDLC_TEST_WORKER_IMAGE }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const prior = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-only";
  t.after(() => { if (prior === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = prior; });
  const events: any[] = [], recorded: string[][] = [];
  const recordIntegration = async (_root: string, taskId: string, assignmentId: string, commit: string) => { recorded.push([taskId, assignmentId, commit]); };
  const result = await runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, recordIntegration, onEvent: (event: any) => { events.push(event); }, docker: { image: process.env.AIDLC_TEST_WORKER_IMAGE, credentials: { codex: ["OPENAI_API_KEY"] } } });
  assert.equal(result.length, 1); assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "isolated\n");
  assert.deepEqual(recorded, [["task", "assignment", result[0].integrationCommit]]);
  const integrated = events.find((event) => event.type === "job_integrated");
  assert.equal(integrated.actor, "worker"); assert.equal(integrated.itemId, "one"); assert.equal(integrated.phase, "build");
  assert.ok(events.some((event) => event.type === "worker_turn_start" && event.actor === "worker" && event.itemId === "one"));
  for (const event of events.filter((candidate) => candidate.type === "agent_text")) { assert.equal(event.actor, "worker"); assert.ok(!/\n/.test(event.text) && event.text.length <= 240, "worker text is a one-line summary"); }
});

test("local worker stops without integrating when its turn limit is reached", { skip: !process.env.AIDLC_TEST_MULTITURN_IMAGE }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const prior=process.env.OPENAI_API_KEY; process.env.OPENAI_API_KEY="test-only";
  t.after(() => { if(prior===undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY=prior; });
  await assert.rejects(() => runLocalWorkerBatch({root,worktreesRoot,taskId:"task",jobs,...hooks,maxTurns:1,docker:{image:process.env.AIDLC_TEST_MULTITURN_IMAGE,credentials:{codex:["OPENAI_API_KEY"]}}}),/turn limit/);
  assert.equal(readFileSync(join(root,"a.txt"),"utf8"),"base\n");
});

const rejected = (reason: unknown) => ({ status: "rejected", reason });
const recorder = (fail = new Set<string>()) => {
  const calls: string[] = [];
  return { calls, release: async (root: string, taskId: string, id: string) => { assert.equal(root, "/root"); assert.equal(taskId, "task"); calls.push(id); if (fail.has(id)) throw new Error("Assignment cannot be released"); } };
};

test("failed batch jobs the loop stopped release their claims for retry", async () => {
  const { releaseFailedAssignments } = await load(), hook = recorder();
  const outcomes = [{ assignmentId: "a1", itemId: "one", reported: false, settled: rejected(new Error("opencode turn timed out after 600000 ms")) }, { assignmentId: "a2", itemId: "two", reported: false, settled: rejected(new Error("Worker batch cancelled by daemon shutdown")) }];
  assert.deepEqual(await releaseFailedAssignments({ root: "/root", taskId: "task", outcomes, release: hook.release }), { released: ["one", "two"], held: [] });
  assert.deepEqual(hook.calls, ["a1", "a2"]);
});

test("failed batch keeps claims whose container cleanup is uncertain", async () => {
  const { releaseFailedAssignments } = await load(), hook = recorder();
  const uncertain = Object.assign(new Error("Docker cleanup uncertain: container remains"), { cleanupUncertain: true });
  const outcomes = [{ assignmentId: "a1", itemId: "one", reported: false, settled: rejected(uncertain) }, { assignmentId: "a2", itemId: "two", reported: false, settled: rejected(new Error("Worker worker stalled")) }];
  assert.deepEqual(await releaseFailedAssignments({ root: "/root", taskId: "task", outcomes, release: hook.release }), { released: ["two"], held: [{ itemId: "one", reason: "container cleanup uncertain" }] });
  assert.deepEqual(hook.calls, ["a2"]);
});

test("failed batch keeps reported siblings for reconciliation", async () => {
  const { releaseFailedAssignments } = await load(), hook = recorder();
  const outcomes = [{ assignmentId: "a1", itemId: "one", reported: true, settled: { status: "fulfilled", value: {} } }, { assignmentId: "a2", itemId: "two", reported: true, settled: rejected(new Error("late failure")) }];
  assert.deepEqual(await releaseFailedAssignments({ root: "/root", taskId: "task", outcomes, release: hook.release }), { released: [], held: [{ itemId: "one", reason: "reported, not integrated" }, { itemId: "two", reason: "reported, not integrated" }] });
  assert.deepEqual(hook.calls, []);
});

test("failed batch release errors are held without masking the batch failure", async () => {
  const { releaseFailedAssignments } = await load(), hook = recorder(new Set(["a1"]));
  const outcomes = [{ assignmentId: "a1", itemId: "one", reported: false, settled: rejected("plain string failure") }, { assignmentId: "a2", itemId: "two", reported: false, settled: rejected(new Error("Worker worker changed no files")) }];
  assert.deepEqual(await releaseFailedAssignments({ root: "/root", taskId: "task", outcomes, release: hook.release }), { released: ["two"], held: [{ itemId: "one", reason: "release failed: Assignment cannot be released" }] });
  assert.deepEqual(hook.calls, ["a1", "a2"]);
});

// Two non-overlapping single-file jobs driven by the fake docker above: `one`
// edits a.txt (succeeds), `two` owns b.txt and is marked failing per test.
const pairJobs = [
  { itemId: "one", workerId: "w1", agent: "codex", ownedPaths: ["a.txt"], prompt: "Implement A" },
  { itemId: "two", workerId: "w2", agent: "codex", ownedPaths: ["b.txt"], prompt: "Implement B" },
];
const commitB = (root: string) => {
  writeFileSync(join(root, "b.txt"), "base\n"); git(root, "add", "b.txt");
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "b");
};
// Per-item assignment ids and recorded hook calls, so a test can tell which
// claim was released or reported.
const pairHooks = () => {
  const released: string[] = [], reported: string[] = [];
  return {
    released, reported,
    claim: async (_root: string, { itemId }: { itemId: string }) => ({ id: `asg-${itemId}` }),
    heartbeat: async () => {},
    report: async (_root: string, _taskId: string, assignmentId: string) => { reported.push(assignmentId); },
    release: async (_root: string, _taskId: string, assignmentId: string) => { released.push(assignmentId); },
  };
};
// Put fake bins on PATH (docker and/or git) for one batch run, like the existing
// docker tests do, and restore the environment afterwards.
function fakeEnv(t: any, ...bins: string[]) {
  const prior = { PATH: process.env.PATH, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  process.env.PATH = `${bins.join(":")}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  process.env.OPENAI_API_KEY = "test-only";
  t.after(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
}
// A `git` that delegates everything to the real binary except cherry-picks,
// which it refuses like a conflicting pick (git prints the conflict detail and
// exits 1). Lets the batch integration loop hit a real cherry-pick failure.
function conflictGit(dir: string) {
  const bin = join(dir, "bin"), realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), `#!/bin/sh
is_pick=0; is_abort=0
for arg; do case "$arg" in cherry-pick) is_pick=1 ;; --abort) is_abort=1 ;; esac; done
if [ "$is_pick" = 1 ] && [ "$is_abort" = 0 ]; then
  printf 'error: could not apply simulated conflict\\n' >&2
  printf 'hint: after resolving the conflicts, mark the corrected paths\\n' >&2
  exit 1
fi
exec '${realGit}' "$@"
`);
  chmodSync(join(bin, "git"), 0o755);
  return bin;
}

test("batch integrates a fulfilled job when a sibling fails and releases the failed claim", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  commitB(root);
  const docker = fakeDocker(join(root, "..", "fake"));
  mkdirSync(worktreesRoot, { recursive: true }); writeFileSync(join(worktreesRoot, "fail-two"), "fail\n");
  fakeEnv(t, docker.bin);
  const events: any[] = [], recorded: string[][] = [], hooks = pairHooks();
  const recordIntegration = async (_root: string, taskId: string, assignmentId: string, commit: string) => { recorded.push([taskId, assignmentId, commit]); };
  const result = await runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs: pairJobs, ...hooks, recordIntegration, onEvent: (event: any) => { events.push(event); }, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } });
  assert.equal(result.length, 1);
  assert.equal(result[0].itemId, "one");
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "isolated\n");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "base\n");
  assert.deepEqual(hooks.reported, ["asg-one"]);
  assert.deepEqual(hooks.released, ["asg-two"], "only the failed job's claim is released");
  assert.deepEqual(recorded, [["task", "asg-one", result[0].integrationCommit]]);
  assert.ok(events.some((event) => event.type === "job_integrated" && event.itemId === "one"), "the good commit is integrated");
  const partial = events.find((event) => event.type === "build_partial");
  assert.ok(partial, "partial integration is announced");
  assert.match(partial.message, /not integrated: two \(codex exited 1: simulated worker failure for two\)/);
});

test("batch throws and integrates nothing when every job fails", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  commitB(root);
  const docker = fakeDocker(join(root, "..", "fake"));
  mkdirSync(worktreesRoot, { recursive: true });
  writeFileSync(join(worktreesRoot, "fail-one"), "fail\n");
  writeFileSync(join(worktreesRoot, "fail-two"), "fail\n");
  fakeEnv(t, docker.bin);
  const hooks = pairHooks();
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs: pairJobs, ...hooks, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } }), /Local worker batch failed: codex exited 1: simulated worker failure for one; codex exited 1: simulated worker failure for two; released assignment\(s\) for retry: one, two/);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "base\n");
  assert.equal(readFileSync(join(root, "b.txt"), "utf8"), "base\n");
  assert.deepEqual(hooks.released, ["asg-one", "asg-two"]);
});

test("batch emits integration_blocked for a dirty checkout, holds the reported claim, and throws", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const docker = fakeDocker(join(root, "..", "fake"));
  fakeEnv(t, docker.bin);
  const events: any[] = [], hooks = pairHooks(), usages: any[] = [];
  // The dirty path appears only after the worker reported, so the batch starts
  // clean and the per-result integration guard trips on it.
  hooks.report = async (_root: string, _taskId: string, assignmentId: string) => { hooks.reported.push(assignmentId); writeFileSync(join(root, "dirty.txt"), "dirty\n"); };
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, onUsage: (usage: any) => { usages.push(usage); }, onEvent: (event: any) => { events.push(event); }, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } }), /Local worker batch requires reconciliation: integration blocked for one: Local integration worktree must be clean outside workflow data: dirty\.txt; released: none; still held: one \(reported, not integrated\)/);
  const blockedEvent = events.find((event) => event.type === "integration_blocked");
  assert.ok(blockedEvent, "integration_blocked event is emitted");
  assert.equal(blockedEvent.taskId, "task"); assert.equal(blockedEvent.itemId, "one"); assert.equal(blockedEvent.assignmentId, "asg-one");
  assert.match(blockedEvent.message, /dirty\.txt/);
  assert.deepEqual(hooks.reported, ["asg-one"]);
  assert.deepEqual(hooks.released, [], "the reported claim is held, never auto-released");
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "base\n", "nothing integrated");
  assert.deepEqual(usages, [{ inputTokens: 7, cachedInputTokens: 0, outputTokens: 3, costUsd: null, turns: 1 }], "the blocked job's usage is still reported");
});

test("a rejected job reports its turn usage although the batch integrates nothing and throws", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const docker = fakeDocker(join(root, "..", "fake"));
  fakeEnv(t, docker.bin);
  const usages: any[] = [];
  // The fake worker edits a.txt, outside this job's scope, so the job is rejected after a completed turn and nothing integrates.
  const outOfScope = [{ ...jobs[0]!, ownedPaths: ["c.txt"] }];
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs: outOfScope, ...pairHooks(), onUsage: (usage: any) => { usages.push(usage); }, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } }), /Local worker batch failed: Worker changed a path outside its scope: a\.txt/);
  assert.deepEqual(usages, [{ inputTokens: 7, cachedInputTokens: 0, outputTokens: 3, costUsd: null, turns: 1 }]);
});

test("batch emits integration_blocked for a cherry-pick conflict and holds the claim", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = fixture(t), { runLocalWorkerBatch } = await load();
  const docker = fakeDocker(join(root, "..", "fake"));
  fakeEnv(t, docker.bin, conflictGit(join(root, "..", "fake-git")));
  const events: any[] = [], hooks = pairHooks();
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, onEvent: (event: any) => { events.push(event); }, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } }), /Local worker batch requires reconciliation: integration blocked for one: .*could not apply simulated conflict hint: after resolving the conflicts, mark the corrected paths\s*; released: none; still held: one \(reported, not integrated\)/);
  const blockedEvent = events.find((event) => event.type === "integration_blocked");
  assert.ok(blockedEvent, "integration_blocked event is emitted");
  assert.match(blockedEvent.message, /could not apply simulated conflict/);
  assert.equal(blockedEvent.message.split("could not apply simulated conflict").length, 2, "the git conflict detail appears exactly once (no execFileSync duplication)");
  assert.deepEqual(hooks.reported, ["asg-one"]);
  assert.deepEqual(hooks.released, [], "the conflicted claim is held, never auto-released");
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "base\n", "the aborted pick left the checkout unchanged");
});

const entryOf = (itemId: string, extra: any = {}) => ({ job: { itemId }, workspace: `/wt/${itemId}`, snapshot: `/wt/${itemId}-snapshot`, branch: `aidlc/local/${itemId}`, created: true, ...extra });

test("disposeBatch removes settled jobs, keeps the ones still needed, and announces both without throwing", async () => {
  const { disposeBatch } = await load();
  const prepared = [
    entryOf("integrated", { integrated: true, reported: true }),
    entryOf("failed", { released: true }),
    entryOf("blocked", { reported: true }),
    entryOf("uncertain", { released: true })
  ];
  const results = [
    { status: "fulfilled", value: {} },
    { status: "rejected", reason: new Error("boom") },
    { status: "fulfilled", value: {} },
    { status: "rejected", reason: Object.assign(new Error("docker"), { cleanupUncertain: true }) }
  ];
  const removedPaths: string[] = [], gitCalls: string[][] = [], events: any[] = [];
  const outcome = await disposeBatch(
    { prepared, root: "/repo", worktreesRoot: "/definitely/not/a/real/root" },
    results,
    { taskId: "task", onEvent: (event: any) => { events.push(event); }, git: (_root: string, ...args: string[]) => { gitCalls.push(args); return ""; }, remove: (path: string) => { removedPaths.push(path); } }
  );
  assert.deepEqual(outcome.kept.map((entry: any) => [entry.itemId, entry.reason]), [["blocked", "reported, not integrated"], ["uncertain", "container cleanup uncertain"]]);
  assert.deepEqual(outcome.removed, ["integrated", "failed"]);
  assert.deepEqual(gitCalls, [["branch", "-D", "aidlc/local/integrated"], ["branch", "-D", "aidlc/local/failed"]], "no worktree removal outside the root; kept jobs untouched");
  assert.deepEqual(removedPaths, []);
  const messages = events.map((event) => event.message);
  assert.ok(messages.some((message: string) => /Kept worktree \/wt\/blocked .*reported, not integrated/.test(message)), JSON.stringify(messages));
  assert.ok(messages.some((message: string) => /Could not remove worktree of item integrated: refused/.test(message)), JSON.stringify(messages));
  assert.ok(events.every((event) => event.type === "diagnostic" && event.taskId === "task"));
});

test("disposeBatch never fails the batch when an announcement or removal throws", async (t) => {
  const { disposeBatch } = await load();
  const parent = mkdtempSync(join(tmpdir(), "aidlc-dispose-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const worktreesRoot = join(parent, "wt"); mkdirSync(join(worktreesRoot, "tok"), { recursive: true });
  const prepared = [{ job: { itemId: "one" }, workspace: join(worktreesRoot, "tok"), snapshot: join(worktreesRoot, "tok-snapshot"), branch: "aidlc/local/tok", created: true, integrated: true }];
  const calls: string[][] = [];
  const outcome = await disposeBatch({ prepared, root: parent, worktreesRoot }, [{ status: "fulfilled", value: {} }], {
    onEvent: () => { throw new Error("sink down"); }, git: (_root: string, ...args: string[]) => { calls.push(args); if (args[0] === "worktree") throw new Error("locked"); return ""; }
  });
  assert.deepEqual(outcome.removed, ["one"]);
  assert.deepEqual(calls.map((args) => args[0]), ["worktree", "branch"], "the branch is still deleted after the worktree step failed");
});

const gitLines = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
const setupBatch = (t: any) => {
  const { root, worktreesRoot } = fixture(t);
  const docker = fakeDocker(join(root, "..", "fake"));
  const prior = { PATH: process.env.PATH, OPENAI_API_KEY: process.env.OPENAI_API_KEY };
  process.env.PATH = `${docker.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`; process.env.OPENAI_API_KEY = "test-only";
  t.after(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  return { root, worktreesRoot };
};

test("a successful batch leaves no worktree, branch or snapshot behind", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = setupBatch(t), { runLocalWorkerBatch } = await load();
  const result = await runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } });
  assert.equal(result.length, 1);
  assert.deepEqual(readdirSync(worktreesRoot), [], "worktree and snapshot directories are gone");
  assert.deepEqual(gitLines(root, "branch", "--list", "aidlc/local/*"), [], "the worker branch is gone");
  assert.deepEqual(gitLines(root, "worktree", "list").length, 1, "only the main worktree remains registered");
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "isolated\n", "the integrated change stays in the checkout");
});

test("a failed batch whose claim was released leaves nothing behind", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = setupBatch(t), { runLocalWorkerBatch } = await load();
  mkdirSync(worktreesRoot, { recursive: true }); writeFileSync(join(worktreesRoot, "fail-one"), "");
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } }), /batch failed/);
  assert.deepEqual(readdirSync(worktreesRoot), ["fail-one"], "only the test's own marker file remains");
  assert.deepEqual(gitLines(root, "branch", "--list", "aidlc/local/*"), []);
});

test("a reported but blocked job keeps its worktree, branch and snapshot for the human", { skip: process.platform !== "linux" || !process.getuid?.() }, async (t) => {
  const { root, worktreesRoot } = setupBatch(t), { runLocalWorkerBatch } = await load();
  // A tracked file the integration checkout has modified blocks the cherry-pick: the job reported but is not integrated.
  let seen = false;
  const events: any[] = [];
  const report = async () => { if (!seen) { seen = true; writeFileSync(join(root, "a.txt"), "dirty\n"); } };
  await assert.rejects(() => runLocalWorkerBatch({ root, worktreesRoot, taskId: "task", jobs, ...hooks, report, onEvent: (event: any) => { events.push(event); }, docker: { image: "worker:test", credentials: { codex: ["OPENAI_API_KEY"] } } }), /reconciliation|failed/);
  assert.equal(readdirSync(worktreesRoot).length, 2, "worktree and snapshot are kept");
  assert.equal(gitLines(root, "branch", "--list", "aidlc/local/*").length, 1, "the branch is kept");
  assert.ok(events.some((event) => event.type === "diagnostic" && /Kept worktree .*reported, not integrated/.test(event.message)), JSON.stringify(events.filter((event) => event.type === "diagnostic")));
});
