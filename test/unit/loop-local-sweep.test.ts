import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-sweep.mjs"));
const loadDocker = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-docker.mjs"));

function fixture(t: any) {
  const parent = mkdtempSync(join(tmpdir(), "aidlc-sweep-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "repo");
  const worktreesRoot = join(parent, "worktrees");
  mkdirSync(root); mkdirSync(worktreesRoot);
  return { parent, root, worktreesRoot };
}
const TOKEN_T = "55555555-5555-4555-8555-555555555555";
const dirs = (worktreesRoot: string, token: string) => {
  const workspace = join(worktreesRoot, token), snapshot = join(worktreesRoot, `${token}-snapshot`);
  mkdirSync(workspace); mkdirSync(snapshot);
  return { workspace, snapshot };
};
/** A fake `git`: records every command and answers the two listing commands from the given state. */
const fakeGit = (worktrees: Array<{ path: string; branch: string }>, branches: string[]) => {
  const calls: string[][] = [];
  const git = (_root: string, ...args: string[]) => {
    calls.push(args);
    if (args[0] === "worktree" && args[1] === "list") return worktrees.map((entry) => `worktree ${entry.path}\nHEAD abc\nbranch refs/heads/${entry.branch}\n`).join("\n");
    if (args[0] === "for-each-ref") return branches.join("\n");
    return ""; // `cherry` and `status --porcelain` report nothing: everything is merged and clean
  };
  return { git, calls, mutations: () => calls.filter((args) => args[0] === "branch" || (args[0] === "worktree" && args[1] === "remove")) };
};
const fakeDocker = (rows: string[]) => {
  const calls: string[][] = [];
  return { calls, docker: { output: (...args: string[]) => { calls.push(args); return rows.join("\n"); }, run: (...args: string[]) => { calls.push(args); } } };
};

test("sweep removes worktrees, branches and snapshots of dead runs and keeps live claims", async (t) => {
  const { root, worktreesRoot } = fixture(t), { sweepLocalLeftovers } = await load();
  const dead = dirs(worktreesRoot, "11111111-1111-4111-8111-111111111111"), live = dirs(worktreesRoot, "22222222-2222-4222-8222-222222222222"), reportedDone = dirs(worktreesRoot, "33333333-3333-4333-8333-333333333333");
  const otherProject = join(worktreesRoot, "other-project-1-snapshot"); mkdirSync(otherProject);
  const lonelySnapshot = join(worktreesRoot, "44444444-4444-4444-8444-444444444444-snapshot"); mkdirSync(lonelySnapshot);
  const git = fakeGit(
    [{ path: root, branch: "main" }, { path: dead.workspace, branch: "aidlc/local/11111111-1111-4111-8111-111111111111" }, { path: live.workspace, branch: "aidlc/local/22222222-2222-4222-8222-222222222222" }, { path: reportedDone.workspace, branch: "aidlc/local/33333333-3333-4333-8333-333333333333" }],
    ["aidlc/local/11111111-1111-4111-8111-111111111111", "aidlc/local/22222222-2222-4222-8222-222222222222", "aidlc/local/33333333-3333-4333-8333-333333333333", "aidlc/local/44444444-4444-4444-8444-444444444444"]
  );
  const { docker } = fakeDocker([]);
  const assignments = [
    { id: "a1", branch: "aidlc/local/11111111-1111-4111-8111-111111111111", state: "released" },
    { id: "a2", branch: "aidlc/local/22222222-2222-4222-8222-222222222222", state: "reported" },
    { id: "a3", branch: "aidlc/local/33333333-3333-4333-8333-333333333333", state: "reported", integrationCommit: "a".repeat(40) }
  ];
  const events: any[] = [];
  const counts = sweepLocalLeftovers({ root, worktreesRoot, git: git.git, docker, readAssignments: () => assignments, onEvent: (event: any) => events.push(event) });
  assert.deepEqual(git.mutations(), [
    ["worktree", "remove", "--force", dead.workspace], ["branch", "-D", "aidlc/local/11111111-1111-4111-8111-111111111111"],
    ["worktree", "remove", "--force", reportedDone.workspace], ["branch", "-D", "aidlc/local/33333333-3333-4333-8333-333333333333"],
    ["branch", "-D", "aidlc/local/44444444-4444-4444-8444-444444444444"]
  ]);
  assert.equal(existsSync(dead.snapshot), false); assert.equal(existsSync(reportedDone.snapshot), false); assert.equal(existsSync(lonelySnapshot), false, "a snapshot whose branch is in this repository and not live is removed");
  assert.equal(existsSync(otherProject), true, "a snapshot with no worktree or branch here may belong to another project and is left alone");
  assert.equal(existsSync(live.snapshot), true, "a live claim keeps its snapshot");
  assert.equal(counts.worktrees, 8, "worktree, branch and snapshot steps of two dead jobs plus the lonely branch and snapshot");
  assert.ok(events.every((event) => event.type === "diagnostic"));
  assert.ok(!events.some((event) => event.message.includes("other-project-1")), "no event for a directory this repository does not own");
  assert.ok(events.some((event) => /kept worktree .*22222222.*still live/.test(event.message)), JSON.stringify(events));
});

test("sweep never touches foreign branches, outside paths, or anything when the claim inventory is unreadable", async (t) => {
  const { parent, root, worktreesRoot } = fixture(t), { sweepLocalLeftovers } = await load();
  const outside = join(parent, "elsewhere"); mkdirSync(outside);
  const git = fakeGit([{ path: root, branch: "main" }, { path: outside, branch: "aidlc/local/elsewhere" }, { path: join(worktreesRoot, "x"), branch: "feature/x" }], ["main", "feature/x", "aidlc/local/elsewhere"]);
  const events: any[] = [];
  sweepLocalLeftovers({ root, worktreesRoot, git: git.git, docker: fakeDocker([]).docker, readAssignments: () => [], onEvent: (event: any) => events.push(event) });
  assert.ok(!git.mutations().some((args) => args.includes("feature/x") || args.includes("main")));
  assert.ok(!git.mutations().some((args) => args.includes(outside)), "a worktree outside the root is refused");
  assert.ok(events.some((event) => /not a worker worktree inside/.test(event.message)));
  // An unreadable inventory keeps everything.
  const second = fakeGit([{ path: join(worktreesRoot, TOKEN_T), branch: `aidlc/local/${TOKEN_T}` }], [`aidlc/local/${TOKEN_T}`]);
  const kept: any[] = [];
  dirs(worktreesRoot, TOKEN_T);
  sweepLocalLeftovers({ root, worktreesRoot, git: second.git, docker: fakeDocker([]).docker, readAssignments: () => { throw new Error("corrupt"); }, onEvent: (event: any) => kept.push(event) });
  assert.deepEqual(second.mutations(), []);
  assert.equal(existsSync(join(worktreesRoot, `${TOKEN_T}-snapshot`)), true);
  assert.match(kept[0].message, /kept all worktrees and branches.*corrupt/);
});

test("sweep removes only stopped worker containers carrying this project's label", async (t) => {
  const { root, worktreesRoot } = fixture(t), { sweepLocalLeftovers } = await load(), { projectLabelValue, PROJECT_LABEL_KEY } = await loadDocker();
  const { calls, docker } = fakeDocker(["aidlc-worker-dead\texited", "aidlc-worker-up\trunning", "other-container\texited", "aidlc-worker-made\tcreated"]);
  const events: any[] = [];
  const counts = sweepLocalLeftovers({ root, worktreesRoot, git: () => { throw new Error("not a repository"); }, docker, readAssignments: () => [], onEvent: (event: any) => events.push(event) });
  assert.deepEqual(calls[0], ["ps", "-a", "--filter", `label=${PROJECT_LABEL_KEY}=${projectLabelValue(root)}`, "--format", "{{.Names}}\t{{.State}}"]);
  assert.deepEqual(calls.slice(1), [["rm", "-f", "aidlc-worker-dead"]]);
  assert.equal(counts.containers, 1);
  assert.ok(events.some((event) => /kept container aidlc-worker-up: state running/.test(event.message)));
  assert.notEqual(projectLabelValue(root), projectLabelValue(join(root, "other")), "another project root has another label");
});

test("sweep is quiet when there is nothing to do and survives git and docker failing", async (t) => {
  const { root, worktreesRoot } = fixture(t), { sweepLocalLeftovers, parseWorktreeList, claimIsLive } = await load();
  const events: any[] = [];
  const counts = sweepLocalLeftovers({ root, worktreesRoot, git: () => { throw new Error("no git"); }, docker: { output: () => { throw new Error("no docker"); }, run: () => {} }, readAssignments: () => [], onEvent: (event: any) => events.push(event) });
  assert.deepEqual(counts, { worktrees: 0, containers: 0 });
  assert.deepEqual(events, []);
  assert.deepEqual(parseWorktreeList("worktree /a\nHEAD x\nbranch refs/heads/b\n\nworktree /c\nHEAD y\ndetached\n"), [{ path: "/a", branch: "b" }, { path: "/c", branch: null }]);
  assert.equal(claimIsLive({ state: "leased" }), true);
  assert.equal(claimIsLive({ state: "integrated" }), false);
  assert.equal(claimIsLive({ state: "reported", integrationCommit: "a".repeat(40) }), false);
});

test("readAllAssignments reads every task's records and fails on a corrupt file", async (t) => {
  const { root } = fixture(t), { readAllAssignments } = await load();
  assert.deepEqual(readAllAssignments(root), []);
  const runtime = (id: string) => join(root, ".agents/data/tasks", id, "runtime");
  mkdirSync(runtime("task-a"), { recursive: true }); mkdirSync(runtime("task-b"), { recursive: true });
  writeFileSync(join(runtime("task-a"), "assignments.json"), JSON.stringify({ assignments: [{ id: "x", branch: "aidlc/local/x", state: "leased" }] }));
  assert.deepEqual(readAllAssignments(root).map((entry: any) => entry.id), ["x"]);
  writeFileSync(join(runtime("task-b"), "assignments.json"), "{bad");
  assert.throws(() => readAllAssignments(root));
});

// ---- Real git repository: data-loss protection of the branch and worktree sweep ----

const loadGit = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-git.mjs"));
const IDENTITY = ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false"];
const UUID_MERGED = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const UUID_UNMERGED = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const UUID_DIRTY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const UUID_LIVE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const UUID_PICKED = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function realRepo(t: any) {
  const { root, worktreesRoot } = fixture(t);
  const run = (cwd: string, ...args: string[]) => execFileSync("git", [...IDENTITY, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  run(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  run(root, "add", "a.txt");
  run(root, "commit", "-q", "-m", "init");
  const branches = () => run(root, "for-each-ref", "--format=%(refname:short)", "refs/heads/").split("\n").filter(Boolean);
  const worker = (token: string, { commit = false, dirty = false } = {}) => {
    const workspace = join(worktreesRoot, token);
    run(root, "worktree", "add", "-q", "-b", `aidlc/local/${token}`, workspace, "HEAD");
    if (commit) {
      writeFileSync(join(workspace, "work.txt"), "work\n");
      run(workspace, "add", "work.txt");
      run(workspace, "commit", "-q", "-m", "worker commit");
    }
    if (dirty) writeFileSync(join(workspace, "scratch.txt"), "uncommitted\n");
    const snapshot = join(worktreesRoot, `${token}-snapshot`);
    mkdirSync(snapshot);
    return { workspace, snapshot };
  };
  return { root, worktreesRoot, run, branches, worker };
}
const sweepReal = async (repo: any, readAssignments?: () => any[]) => {
  const { sweepLocalLeftovers } = await load();
  const { git } = await loadGit();
  const events: any[] = [];
  const options: any = { root: repo.root, worktreesRoot: repo.worktreesRoot, git, docker: fakeDocker([]).docker, onEvent: (event: any) => events.push(event) };
  if (readAssignments) options.readAssignments = readAssignments;
  const counts = sweepLocalLeftovers(options);
  return { counts, messages: events.map((event) => event.message as string) };
};

test("sweep keeps a human-named aidlc/local branch (a)", async (t) => {
  const repo = realRepo(t);
  repo.run(repo.root, "branch", "aidlc/local/my-experiment");
  const { messages } = await sweepReal(repo, () => []);
  assert.ok(repo.branches().includes("aidlc/local/my-experiment"));
  assert.ok(messages.some((message) => /kept branch aidlc\/local\/my-experiment: unrecognised branch name/.test(message)), messages.join("\n"));
});

test("sweep keeps a human-named branch that is checked out in a worktree (a)", async (t) => {
  const repo = realRepo(t);
  const workspace = join(repo.worktreesRoot, "my-experiment");
  repo.run(repo.root, "worktree", "add", "-q", "-b", "aidlc/local/my-experiment", workspace, "HEAD");
  const { messages } = await sweepReal(repo, () => []);
  assert.ok(repo.branches().includes("aidlc/local/my-experiment"));
  assert.equal(existsSync(workspace), true);
  assert.ok(messages.some((message) => /kept worktree .*my-experiment.*unrecognised branch name/.test(message)), messages.join("\n"));
});

test("sweep keeps a loop-named branch with a commit that is not merged anywhere (b)", async (t) => {
  const repo = realRepo(t);
  const unmerged = repo.worker(UUID_UNMERGED, { commit: true });
  repo.run(repo.root, "worktree", "remove", "--force", unmerged.workspace);
  const { messages } = await sweepReal(repo, () => []);
  assert.ok(repo.branches().includes(`aidlc/local/${UUID_UNMERGED}`), "the commit is still reachable from its branch");
  assert.equal(existsSync(unmerged.snapshot), true);
  assert.ok(messages.some((message) => /kept branch .*bbbbbbbb.*1 commit\(s\) not merged into HEAD/.test(message)), messages.join("\n"));
});

test("sweep keeps a clean worktree whose branch carries an unmerged commit (b)", async (t) => {
  const repo = realRepo(t);
  const unmerged = repo.worker(UUID_UNMERGED, { commit: true });
  const { messages } = await sweepReal(repo, () => []);
  assert.equal(existsSync(unmerged.workspace), true);
  assert.ok(repo.branches().includes(`aidlc/local/${UUID_UNMERGED}`));
  assert.ok(messages.some((message) => /kept worktree .*bbbbbbbb.*not merged into HEAD/.test(message)), messages.join("\n"));
});

test("sweep with no assignments file (missing) deletes no unmerged work (c)", async (t) => {
  const repo = realRepo(t);
  const unmerged = repo.worker(UUID_UNMERGED, { commit: true });
  const { counts } = await sweepReal(repo); // the real readAllAssignments: this project never ran, so no assignments file exists
  assert.equal(counts.worktrees, 0);
  assert.equal(existsSync(unmerged.workspace), true);
  assert.ok(repo.branches().includes(`aidlc/local/${UUID_UNMERGED}`));
});

test("sweep with unreadable assignments deletes nothing (c)", async (t) => {
  const repo = realRepo(t);
  const unmerged = repo.worker(UUID_UNMERGED, { commit: true });
  const merged = repo.worker(UUID_MERGED);
  const { messages } = await sweepReal(repo, () => { throw new Error("corrupt"); });
  assert.equal(existsSync(unmerged.workspace), true);
  assert.equal(existsSync(merged.workspace), true);
  assert.ok(messages.some((message) => /unreadable/.test(message)));
});

test("sweep deletes a loop-named branch with no live assignment once it is fully merged", async (t) => {
  const repo = realRepo(t);
  repo.run(repo.root, "branch", `aidlc/local/${UUID_MERGED}`);
  const snapshot = join(repo.worktreesRoot, `${UUID_MERGED}-snapshot`);
  mkdirSync(snapshot);
  const { counts } = await sweepReal(repo, () => []);
  assert.equal(repo.branches().includes(`aidlc/local/${UUID_MERGED}`), false);
  assert.equal(existsSync(snapshot), false);
  assert.equal(counts.worktrees, 2);
});

test("sweep deletes a branch whose commit was cherry-picked into HEAD (integration)", async (t) => {
  const repo = realRepo(t);
  const picked = repo.worker(UUID_PICKED, { commit: true });
  repo.run(repo.root, "cherry-pick", `aidlc/local/${UUID_PICKED}`);
  await sweepReal(repo, () => []);
  assert.equal(existsSync(picked.workspace), false);
  assert.equal(repo.branches().includes(`aidlc/local/${UUID_PICKED}`), false);
});

test("sweep keeps a worktree with uncommitted changes and reports it", async (t) => {
  const repo = realRepo(t);
  const dirty = repo.worker(UUID_DIRTY, { dirty: true });
  const { messages } = await sweepReal(repo, () => []);
  assert.equal(existsSync(join(dirty.workspace, "scratch.txt")), true);
  assert.ok(repo.branches().includes(`aidlc/local/${UUID_DIRTY}`));
  assert.ok(messages.some((message) => /kept worktree .*cccccccc.*uncommitted changes/.test(message)), messages.join("\n"));
});

test("sweep removes a clean stale worktree whose branch is merged", async (t) => {
  const repo = realRepo(t);
  const merged = repo.worker(UUID_MERGED);
  const { counts } = await sweepReal(repo, () => []);
  assert.equal(existsSync(merged.workspace), false);
  assert.equal(existsSync(merged.snapshot), false);
  assert.equal(repo.branches().includes(`aidlc/local/${UUID_MERGED}`), false);
  assert.equal(counts.worktrees, 3);
});

test("sweep leaves the worktree and branch of a live assignment untouched", async (t) => {
  const repo = realRepo(t);
  const live = repo.worker(UUID_LIVE, { commit: true });
  const { messages } = await sweepReal(repo, () => [{ id: "a", branch: `aidlc/local/${UUID_LIVE}`, state: "leased" }]);
  assert.equal(existsSync(live.workspace), true);
  assert.ok(repo.branches().includes(`aidlc/local/${UUID_LIVE}`));
  assert.ok(messages.some((message) => /still live/.test(message)));
});
