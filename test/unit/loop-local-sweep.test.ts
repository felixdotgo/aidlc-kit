import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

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
    return "";
  };
  return { git, calls, mutations: () => calls.filter((args) => args[0] === "branch" || (args[0] === "worktree" && args[1] === "remove")) };
};
const fakeDocker = (rows: string[]) => {
  const calls: string[][] = [];
  return { calls, docker: { output: (...args: string[]) => { calls.push(args); return rows.join("\n"); }, run: (...args: string[]) => { calls.push(args); } } };
};

test("sweep removes worktrees, branches and snapshots of dead runs and keeps live claims", async (t) => {
  const { root, worktreesRoot } = fixture(t), { sweepLocalLeftovers } = await load();
  const dead = dirs(worktreesRoot, "dead-1"), live = dirs(worktreesRoot, "live-1"), reportedDone = dirs(worktreesRoot, "done-1");
  const otherProject = join(worktreesRoot, "other-project-1-snapshot"); mkdirSync(otherProject);
  const lonelySnapshot = join(worktreesRoot, "lonely-snapshot"); mkdirSync(lonelySnapshot);
  const git = fakeGit(
    [{ path: root, branch: "main" }, { path: dead.workspace, branch: "aidlc/local/dead-1" }, { path: live.workspace, branch: "aidlc/local/live-1" }, { path: reportedDone.workspace, branch: "aidlc/local/done-1" }],
    ["aidlc/local/dead-1", "aidlc/local/live-1", "aidlc/local/done-1", "aidlc/local/lonely"]
  );
  const { docker } = fakeDocker([]);
  const assignments = [
    { id: "a1", branch: "aidlc/local/dead-1", state: "released" },
    { id: "a2", branch: "aidlc/local/live-1", state: "reported" },
    { id: "a3", branch: "aidlc/local/done-1", state: "reported", integrationCommit: "a".repeat(40) }
  ];
  const events: any[] = [];
  const counts = sweepLocalLeftovers({ root, worktreesRoot, git: git.git, docker, readAssignments: () => assignments, onEvent: (event: any) => events.push(event) });
  assert.deepEqual(git.mutations(), [
    ["worktree", "remove", "--force", dead.workspace], ["branch", "-D", "aidlc/local/dead-1"],
    ["worktree", "remove", "--force", reportedDone.workspace], ["branch", "-D", "aidlc/local/done-1"],
    ["branch", "-D", "aidlc/local/lonely"]
  ]);
  assert.equal(existsSync(dead.snapshot), false); assert.equal(existsSync(reportedDone.snapshot), false); assert.equal(existsSync(lonelySnapshot), false, "a snapshot whose branch is in this repository and not live is removed");
  assert.equal(existsSync(otherProject), true, "a snapshot with no worktree or branch here may belong to another project and is left alone");
  assert.equal(existsSync(live.snapshot), true, "a live claim keeps its snapshot");
  assert.equal(counts.worktrees, 8, "worktree, branch and snapshot steps of two dead jobs plus the lonely branch and snapshot");
  assert.ok(events.every((event) => event.type === "diagnostic"));
  assert.ok(!events.some((event) => event.message.includes("other-project-1")), "no event for a directory this repository does not own");
  assert.ok(events.some((event) => /kept worktree .*live-1.*still live/.test(event.message)), JSON.stringify(events));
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
  const second = fakeGit([{ path: join(worktreesRoot, "t"), branch: "aidlc/local/t" }], ["aidlc/local/t"]);
  const kept: any[] = [];
  dirs(worktreesRoot, "t");
  sweepLocalLeftovers({ root, worktreesRoot, git: second.git, docker: fakeDocker([]).docker, readAssignments: () => { throw new Error("corrupt"); }, onEvent: (event: any) => kept.push(event) });
  assert.deepEqual(second.mutations(), []);
  assert.equal(existsSync(join(worktreesRoot, "t-snapshot")), true);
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
