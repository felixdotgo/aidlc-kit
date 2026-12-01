import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-git.mjs"));
const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixture(t: any) {
  const parent = mkdtempSync(join(tmpdir(), "aidlc-git-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const remote = join(parent, "remote.git");
  mkdirSync(remote);
  git(parent, "init", "--bare", "remote.git");
  const seed = join(parent, "seed");
  git(parent, "clone", remote, seed);
  git(seed, "checkout", "-b", "feature");
  writeFileSync(join(seed, "a.txt"), "base\n");
  writeFileSync(join(seed, "b.txt"), "base\n");
  git(seed, "add", "-A");
  git(seed, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base");
  git(seed, "push", "-u", "origin", "feature");
  const lead = join(parent, "lead"), worker = join(parent, "worker");
  git(parent, "clone", "-b", "feature", remote, lead);
  git(parent, "clone", "-b", "feature", remote, worker);
  return { parent, remote, lead, worker };
}

test("worker pushes scoped commit, lead verifies and integrates once", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const leadHandoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  const workerHandoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const artifact = await leadHandoff.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"], agent: "codex" } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const workspace = await workerHandoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  assert.equal((await workerHandoff.observe({ job, workspace, result: { resultText: "Ready\nAI-DLC-ITEM-COMPLETE\n" } })).done, true);
  const report = await workerHandoff.finish({ job, workspace });
  assert.deepEqual(report.changedPaths, ["a.txt"]);
  const recovered = await leadHandoff.recover({ job });
  assert.equal(recovered.recovered, true);
  assert.deepEqual(recovered.report, report);
  const verified = await leadHandoff.verify({ job: { ...job, report } });
  assert.equal(verified.valid, true);
  const integrated = await leadHandoff.integrate({ job: { ...job, report }, artifact: verified });
  assert.equal(integrated.integrated, true);
  assert.equal(readFileSync(join(lead, "a.txt"), "utf8"), "worker\n");
  assert.equal(git(lead, "merge-base", "--is-ancestor", report.commitSha, "HEAD"), "");
  const duplicate = await leadHandoff.integrate({ job: { ...job, report } });
  assert.equal(duplicate.alreadyIntegrated, true);
  assert.equal(git(lead, "rev-parse", "HEAD"), integrated.integrationCommit);
});

test("worker commit uses the worker's Conventional Commit message", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const artifact = await createLeadGitHandoff({ root: lead, integrationBranch: "feature" }).prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const handoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await handoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  await handoff.finish({ job, workspace, result: { resultText: "Done\nAI-DLC-COMMIT: docs(ui): add proposal\nAI-DLC-ITEM-COMPLETE\n" } });
  assert.equal(git(workspace.root, "log", "-1", "--format=%s"), "docs(ui): add proposal");
});

test("worker commit falls back to a conventional subject without a message", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const artifact = await createLeadGitHandoff({ root: lead, integrationBranch: "feature" }).prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const handoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await handoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  await handoff.finish({ job, workspace });
  assert.equal(git(workspace.root, "log", "-1", "--format=%s"), "chore: T1");
});

test("missing assigned remote branch is a verified negative recovery signal", async (t) => {
  const { lead } = fixture(t);
  const { createLeadGitHandoff } = await load();
  const handoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  const artifact = await handoff.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const result = await handoff.recover({ job: { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" } });
  assert.equal(result.recovered, false); assert.equal(result.retryable, true);
  assert.match(result.reason, /no pushed commit/);
});

test("scope violation is rejected before commit or push", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const artifact = await createLeadGitHandoff({ root: lead, integrationBranch: "feature" }).prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const handoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await handoff.prepare(job);
  writeFileSync(join(workspace.root, "b.txt"), "outside\n");
  await assert.rejects(() => handoff.finish({ job, workspace }), /outside assignment/);
  assert.equal(git(workspace.root, "rev-parse", "HEAD"), artifact.baseCommit);
});

test("worker observation fingerprints content, index, file type, mode and deletion", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const artifact = await createLeadGitHandoff({ root: lead, integrationBranch: "feature" }).prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt", "extra"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const handoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await handoff.prepare(job);
  const observe = async () => (await handoff.observe({ job, workspace, result: {} })).fingerprint as string;
  const file = join(workspace.root, "a.txt"), extra = join(workspace.root, "extra");
  const initial = await observe();
  writeFileSync(file, "secret-one\n");
  const first = await observe();
  assert.notEqual(first, initial);
  assert.equal(first, await observe());
  assert.doesNotMatch(first, /secret-one/);
  writeFileSync(file, "secret-two\n");
  const second = await observe();
  assert.notEqual(second, first);
  git(workspace.root, "add", "a.txt");
  const staged = await observe();
  assert.notEqual(staged, second);
  writeFileSync(file, "base\n");
  const restoredWorktree = await observe();
  assert.notEqual(restoredWorktree, initial);
  writeFileSync(file, "secret-three\n");
  git(workspace.root, "add", "a.txt");
  writeFileSync(file, "base\n");
  assert.notEqual(await observe(), restoredWorktree, "staged content remains observable when worktree is restored");
  writeFileSync(extra, "untracked\n");
  const untracked = await observe();
  writeFileSync(extra, "changed untracked\n");
  assert.notEqual(await observe(), untracked);
  const beforeMode = await observe();
  chmodSync(extra, 0o755);
  assert.notEqual(await observe(), beforeMode);
  rmSync(extra);
  symlinkSync("a.txt", extra);
  const link = await observe();
  rmSync(extra);
  symlinkSync("b.txt", extra);
  assert.notEqual(await observe(), link);
  rmSync(file);
  const deleted = await observe();
  assert.notEqual(deleted, restoredWorktree);
  assert.equal(deleted, await observe());
  writeFileSync(join(workspace.root, "b.txt"), "outside\n");
  await assert.rejects(() => observe(), /outside assignment/);
});

test("lead rejects a fabricated report and a stale remote branch", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const handoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  const artifact = await handoff.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const workerHandoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await workerHandoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  const report = await workerHandoff.finish({ job, workspace });
  assert.match((await handoff.verify({ job: { ...job, report: { ...report, changedPaths: ["b.txt"] } } })).reason, /do not match/);
  assert.match((await handoff.verify({ job: { ...job, report: { ...report, commitSha: artifact.baseCommit } } })).reason, /does not match/);
  // A pushed branch can be recovered from Git after a worker report is lost.
  assert.equal((await handoff.verify({ job: { ...job, report } })).valid, true);
});

test("integration conflict leaves lead checkout clean and commit unintegrated", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const handoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  const artifact = await handoff.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const workerHandoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await workerHandoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  const report = await workerHandoff.finish({ job, workspace });
  writeFileSync(join(lead, "a.txt"), "lead\n");
  git(lead, "add", "a.txt");
  git(lead, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "lead edit");
  const before = git(lead, "rev-parse", "HEAD");
  await assert.rejects(() => handoff.integrate({ job: { ...job, report } }), /integration conflict/);
  assert.equal(git(lead, "rev-parse", "HEAD"), before);
  assert.equal(git(lead, "status", "--porcelain"), "");
});

test("retry after a rejected push publishes an already-integrated local commit", async (t) => {
  const { parent, remote, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const handoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  const artifact = await handoff.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const workerHandoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await workerHandoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  const report = await workerHandoff.finish({ job, workspace });
  const hook = join(remote, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  await assert.rejects(() => handoff.integrate({ job: { ...job, report } }), /remote push failed/);
  assert.equal(git(lead, "merge-base", "--is-ancestor", report.commitSha, "HEAD"), "");
  rmSync(hook);
  const retry = await handoff.integrate({ job: { ...job, report } });
  assert.equal(retry.alreadyIntegrated, true);
  assert.equal(git(remote, "rev-parse", "refs/heads/feature"), git(lead, "rev-parse", "HEAD"));
});

test("replacement lead fast-forwards a stale clean integration checkout", async (t) => {
  const { parent, remote, lead, worker } = fixture(t);
  const replacement = join(parent, "replacement");
  git(parent, "clone", "-b", "feature", remote, replacement);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const first = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  const artifact = await first.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-a" };
  const workerHandoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await workerHandoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  const report = await workerHandoff.finish({ job, workspace });
  await first.integrate({ job: { ...job, report } });
  const second = createLeadGitHandoff({ root: replacement, integrationBranch: "feature" });
  const next = await second.prepare({ taskId: "task-a", item: { id: "T2", ownedPaths: ["b.txt"] } });
  assert.equal(next.baseCommit, git(remote, "rev-parse", "refs/heads/feature"));
  assert.equal(git(replacement, "rev-parse", "HEAD"), next.baseCommit);
});


test("isolated worker hands off only validated snapshot changes", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createIsolatedWorkerGitHandoff } = await load();
  const leadHandoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  const artifact = await leadHandoff.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"] } });
  const job = { ...artifact, taskId: "task-a", itemId: "T1", assignmentId: "job-isolated" };
  const handoff = createIsolatedWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const workspace = await handoff.prepare(job);
  assert.equal(readFileSync(join(workspace.root, "a.txt"), "utf8"), "base\n");
  assert.throws(() => readFileSync(join(workspace.root, ".git")), /ENOENT/);
  writeFileSync(join(workspace.root, "b.txt"), "outside\n");
  await assert.rejects(() => handoff.finish({job, workspace}), /outside its scope/);
  assert.equal(readFileSync(join(workspace.checkout.root, "b.txt"), "utf8"), "base\n");
  writeFileSync(join(workspace.root, "b.txt"), "base\n");
  writeFileSync(join(workspace.root, "a.txt"), "isolated\n");
  const report = await handoff.finish({job, workspace});
  assert.deepEqual(report.changedPaths, ["a.txt"]);
  assert.equal((await leadHandoff.verify({job:{...job,report}})).valid, true);
});

test("fleet worker executes isolated Docker image and pushes a scoped commit", { skip: !process.env.AIDLC_TEST_DOCKER_IMAGE }, async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff } = await load();
  const { runFleetCli } = await import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-fleet-cli.mjs")) as any;
  const leadHandoff = createLeadGitHandoff({root:lead,integrationBranch:"feature"});
  const artifact=await leadHandoff.prepare({taskId:"task-a",item:{id:"T1",ownedPaths:["a.txt"],agent:"codex"}});
  const job: any={...artifact,id:"job-docker",taskId:"task-a",itemId:"T1",workerId:"worker",agent:"codex",state:"ready",attempt:1,epoch:0};
  let revision=0; let reported: any;
  const callTool=async ({name,args}:any) => {
    if(name==="fleet_get") return {revision,fleet:{jobs:{[job.id]:job}}};
    if(name==="job_claim") {job.state="leased";job.epoch=1;revision++;return {fleet:{jobs:{[job.id]:job}}};}
    if(name==="job_checkpoint" || name==="job_heartbeat") {revision++;return {};}
    if(name==="job_report") {reported=args;revision++;return {};}
    if(name==="task_get") return {revision:1,task:{id:"task-a",title:"Test",tasks:[{id:"T1",status:"todo"}]},nextAction:{classification:"run_phase",phase:"build"}};
    throw new Error(`Unexpected ${name}`);
  };
  const env={...process.env,AIDLC_WORKER_DOCKER_IMAGE:process.env.AIDLC_TEST_DOCKER_IMAGE,OPENAI_API_KEY:"dummy",AIDLC_FLEET_WORKER_AGENT:"codex",AIDLC_FLEET_PROJECT_ROOT:worker,AIDLC_FLEET_URL:"https://example.invalid",AIDLC_FLEET_TOKEN:"dummy",AIDLC_FLEET_WORKSPACE:"test",AIDLC_FLEET_WORKER_ID:"worker",AIDLC_FLEET_WORKTREES_ROOT:join(parent,"worktrees")};
  const result=await runFleetCli(["worker","--once"],{env,callTool,out:()=>{}});
  assert.equal(result.status,"reported"); assert.deepEqual(reported.changedPaths,["a.txt"]);
  assert.equal((await leadHandoff.verify({job:{...job,report:{commitSha:reported.commitSha,changedPaths:reported.changedPaths}}})).valid,true);
  // The fleet worker records its container and raw output under the task's runtime directory of its own checkout.
  const index=JSON.parse(readFileSync(join(worker,".agents/data/tasks/task-a/runtime/workers/index.json"),"utf8"));
  assert.ok(index.length>=1); assert.equal(index[0].mode,"fleet"); assert.equal(index[0].workerId,"worker"); assert.equal(index[0].itemId,"T1"); assert.equal(index[0].exitCode,0);
  assert.match(readFileSync(join(worker,".agents/data/tasks/task-a/runtime/workers",index[0].log),"utf8"),/^--- turn 1 container aidlc-worker-/);
});

test("lead handoff ignores host-local loop operational files but still rejects other dirt", async (t) => {
  const { lead } = fixture(t);
  const { createLeadGitHandoff } = await load();
  const leadHandoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  // The shared loop daemon writes its lock/log/event sidecar into the lead checkout.
  mkdirSync(join(lead, ".agents/data/loop"), { recursive: true });
  writeFileSync(join(lead, ".agents/data/loop/daemon.lock"), "{}\n");
  writeFileSync(join(lead, ".agents/data/loop/ui-events.jsonl"), "{}\n");
  const artifact = await leadHandoff.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"], agent: "codex" } });
  assert.match(artifact.baseCommit, /^[a-f0-9]{40}$/);
  writeFileSync(join(lead, "b.txt"), "dirty\n");
  await assert.rejects(() => leadHandoff.prepare({ taskId: "task-a", item: { id: "T2", ownedPaths: ["a.txt"], agent: "codex" } }), /must be clean/);
});

test("lead handoff ignores per-task runtime data but still rejects task artifacts", async (t) => {
  const { lead } = fixture(t);
  const { createLeadGitHandoff, isLoopOperationalPath } = await load();
  for (const path of [".agents/data/loop/daemon.lock", ".agents/data/loop/events/task-a.jsonl", ".agents/data/tasks/task-a/runtime/workers/index.json", ".agents/data/tasks/task-a/runtime/workers/job-1.log", ".agents/data/tasks/x/runtime/"]) assert.equal(isLoopOperationalPath(path), true, path);
  for (const path of [".agents/data/tasks/task-a/design.md", ".agents/data/tasks/task-a/runtime", ".agents/data/tasks/runtime/x", ".agents/data/state.json", "src/runtime/x.ts", "", undefined]) assert.equal(isLoopOperationalPath(path), false, String(path));
  const leadHandoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  // Worker container index and raw logs live under the task's runtime directory.
  mkdirSync(join(lead, ".agents/data/tasks/task-a/runtime/workers"), { recursive: true });
  writeFileSync(join(lead, ".agents/data/tasks/task-a/runtime/workers/index.json"), "[]\n");
  writeFileSync(join(lead, ".agents/data/tasks/task-a/runtime/workers/job-1.log"), "--- turn 1 ---\n");
  const artifact = await leadHandoff.prepare({ taskId: "task-a", item: { id: "T1", ownedPaths: ["a.txt"], agent: "codex" } });
  assert.match(artifact.baseCommit, /^[a-f0-9]{40}$/);
  writeFileSync(join(lead, ".agents/data/tasks/task-a/design.md"), "# dirty\n");
  await assert.rejects(() => leadHandoff.prepare({ taskId: "task-a", item: { id: "T2", ownedPaths: ["a.txt"], agent: "codex" } }), /must be clean/);
});

const loadLocal = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-git.mjs"));

test("worker commit succeeds without running project git hooks", async (t) => {
  const { parent, lead, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const markers = join(parent, "hook-markers");
  mkdirSync(markers);
  for (const hook of ["pre-commit", "commit-msg"]) {
    const path = join(worker, ".git", "hooks", hook);
    writeFileSync(path, `#!/bin/sh\ntouch "${join(markers, hook)}"\nexit 1\n`);
    chmodSync(path, 0o755);
  }
  const leadHandoff = createLeadGitHandoff({ root: lead, integrationBranch: "feature" });
  const workerHandoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const artifact = await leadHandoff.prepare({ taskId: "task-h", item: { id: "T1", ownedPaths: ["a.txt"], agent: "codex" } });
  const job = { ...artifact, taskId: "task-h", itemId: "T1", assignmentId: "job-h" };
  const workspace = await workerHandoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  await workerHandoff.finish({ job, workspace, result: { resultText: "Done\nAI-DLC-COMMIT: docs(ui): add proposal\nAI-DLC-ITEM-COMPLETE\n" } });
  assert.equal(git(workspace.root, "log", "-1", "--format=%s"), "docs(ui): add proposal");
  assert.deepEqual(readdirSync(markers), []);
});

test("git runs with a minimal environment", async (t) => {
  const { execGit, gitEnv } = await loadLocal();
  const kept = {
    Path: "/bin", HOME: "/home/x", LC_ALL: "C", SSH_AUTH_SOCK: "/s", GIT_SSH_COMMAND: "ssh -v", GH_TOKEN: "t", CI_JOB_TOKEN: "c",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url.https://x/.insteadOf", GIT_CONFIG_VALUE_0: "https://y/", UNRELATED: "1"
  };
  const dropped = { GIT_DIR: "/elsewhere", git_work_tree: "/w", ANTHROPIC_API_KEY: "k", AIDLC_FLEET_TOKEN: "f", OPENAI_API_KEY: "o" };
  assert.deepEqual(gitEnv({ ...kept, ...dropped }), kept);
  assert.equal(gitEnv({ GIT_DIR: "/elsewhere" }, { keepRedirecting: true }).GIT_DIR, "/elsewhere");
  const { parent } = fixture(t);
  const prior = process.env.OPENCODE_API_KEY;
  process.env.OPENCODE_API_KEY = "1";
  t.after(() => { if (prior === undefined) delete process.env.OPENCODE_API_KEY; else process.env.OPENCODE_API_KEY = prior; });
  const seen = execGit(parent, ["-c", "alias.leak=!echo \"[$OPENCODE_API_KEY]\"", "leak"], { encoding: "utf8" }).trim();
  assert.equal(seen, "[]");
});

test("lead currentCommit fetches the integration branch once", { skip: process.platform === "win32" }, async (t) => {
  const { parent, lead } = fixture(t);
  const { createLeadGitHandoff } = await load();
  const realGit = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const shim = join(parent, "shim");
  const log = join(parent, "git.log");
  mkdirSync(shim);
  writeFileSync(join(shim, "git"), `#!/bin/sh\necho "$@" >> "${log}"\nexec "${realGit}" "$@"\n`);
  chmodSync(join(shim, "git"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${shim}:${originalPath}`;
  t.after(() => { process.env.PATH = originalPath; });
  await createLeadGitHandoff({ root: lead, integrationBranch: "feature" }).currentCommit();
  const fetches = readFileSync(log, "utf8").split("\n").filter((line) => / fetch /.test(line));
  assert.equal(fetches.length, 1);
});

test("pushes keep the project's hooks, which is where Git LFS uploads its objects", async (t) => {
  const { parent, worker } = fixture(t);
  const { createLeadGitHandoff, createWorkerGitHandoff } = await load();
  const marker = join(parent, "pre-push-ran");
  const hook = join(worker, ".git", "hooks", "pre-push");
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`);
  chmodSync(hook, 0o755);
  const leadHandoff = createLeadGitHandoff({ root: join(parent, "lead"), integrationBranch: "feature" });
  const workerHandoff = createWorkerGitHandoff({ root: worker, worktreesRoot: join(parent, "worktrees") });
  const artifact = await leadHandoff.prepare({ taskId: "task-p", item: { id: "T1", ownedPaths: ["a.txt"], agent: "codex" } });
  const job = { ...artifact, taskId: "task-p", itemId: "T1", assignmentId: "job-p" };
  const workspace = await workerHandoff.prepare(job);
  writeFileSync(join(workspace.root, "a.txt"), "worker\n");
  await workerHandoff.finish({ job, workspace, result: { resultText: "Done\nAI-DLC-COMMIT: docs(ui): add proposal\nAI-DLC-ITEM-COMPLETE\n" } });
  assert.equal(existsSync(marker), true);
});
