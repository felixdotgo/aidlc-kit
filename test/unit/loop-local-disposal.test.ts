import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-disposal.mjs"));
const fulfilled = { status: "fulfilled", value: {} };
const rejected = (reason: any = new Error("failed")) => ({ status: "rejected", reason });

function fixture(t: any) {
  const parent = mkdtempSync(join(tmpdir(), "aidlc-disposal-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const worktreesRoot = join(parent, "worktrees");
  mkdirSync(worktreesRoot);
  return { parent, worktreesRoot };
}

test("jobDisposition: the keep/remove table", async () => {
  const { jobDisposition } = await load();
  const cases: Array<[string, any, boolean, string | null]> = [
    ["integrated", { integrated: true, reported: true, settled: fulfilled }, false, null],
    ["rejected, unreported, claim released", { released: true, settled: rejected() }, false, null],
    ["reported but not integrated (held or blocked)", { reported: true, settled: fulfilled }, true, "reported, not integrated"],
    ["fulfilled but not integrated", { settled: fulfilled }, true, "reported, not integrated"],
    ["rejected after reporting", { reported: true, released: false, settled: rejected() }, true, "reported, not integrated"],
    ["container cleanup uncertain", { released: true, settled: rejected(Object.assign(new Error("x"), { cleanupUncertain: true })) }, true, "container cleanup uncertain"],
    ["release failed or not attempted", { released: false, settled: rejected() }, true, "claim not released"]
  ];
  for (const [name, input, keep, reason] of cases) assert.deepEqual(jobDisposition(input), { keep, reason }, name);
});

test("removeJobArtifacts removes worktree, branch and snapshot through the injected runners", async (t) => {
  const { parent, worktreesRoot } = fixture(t), { removeJobArtifacts } = await load();
  const workspace = join(worktreesRoot, "tok"), snapshot = join(worktreesRoot, "tok-snapshot");
  mkdirSync(workspace); mkdirSync(snapshot); writeFileSync(join(snapshot, "f"), "x");
  const calls: string[][] = [];
  const result = removeJobArtifacts({ git: (_root: string, ...args: string[]) => { calls.push(args); return ""; }, root: parent, worktreesRoot, workspace, branch: "aidlc/local/tok", snapshot });
  assert.deepEqual(calls, [["worktree", "remove", "--force", workspace], ["branch", "-D", "aidlc/local/tok"]]);
  assert.deepEqual(result, { removed: ["worktree", "branch", "snapshot"], failures: [] });
  assert.equal(existsSync(snapshot), false);
});

test("removeJobArtifacts refuses paths outside the worktrees root and foreign branches, and keeps going after a failure", async (t) => {
  const { parent, worktreesRoot } = fixture(t), { removeJobArtifacts } = await load();
  const outside = join(parent, "outside"); mkdirSync(outside); writeFileSync(join(outside, "keep"), "x");
  const link = join(worktreesRoot, "link-snapshot"); symlinkSync(outside, link);
  const calls: string[][] = [];
  const git = (_root: string, ...args: string[]) => { calls.push(args); return ""; };
  const refused = removeJobArtifacts({ git, root: parent, worktreesRoot, workspace: outside, branch: "main", snapshot: link });
  assert.deepEqual(calls, [], "no git command for a foreign path or branch");
  assert.deepEqual(refused.removed, []);
  assert.deepEqual(refused.failures.map((failure: any) => failure.step), ["worktree", "branch"]);
  assert.equal(existsSync(join(outside, "keep")), true, "a snapshot symlink pointing outside is never followed");
  const workspace = join(worktreesRoot, "tok"); mkdirSync(workspace);
  const failing = removeJobArtifacts({ git: (_root: string, ...args: string[]) => { if (args[0] === "worktree") throw new Error("locked"); return ""; }, root: parent, worktreesRoot, workspace, branch: "aidlc/local/tok" });
  assert.deepEqual(failing.removed, ["branch"]);
  assert.deepEqual(failing.failures, [{ step: "worktree", message: "locked" }]);
});

test("realPathInside is strict and defaultWorktreesRoot honours the environment", async (t) => {
  const { parent, worktreesRoot } = fixture(t), { realPathInside, defaultWorktreesRoot } = await load();
  mkdirSync(join(worktreesRoot, "a"));
  assert.ok(realPathInside(worktreesRoot, join(worktreesRoot, "a")));
  assert.equal(realPathInside(worktreesRoot, worktreesRoot), null, "the root itself is not inside");
  assert.equal(realPathInside(worktreesRoot, parent), null);
  assert.equal(realPathInside(worktreesRoot, join(worktreesRoot, "missing")), null);
  assert.equal(defaultWorktreesRoot({ AIDLC_LOCAL_WORKTREES_ROOT: "/custom/root" }), "/custom/root");
  assert.match(defaultWorktreesRoot({}), /aidlc-local-worktrees$/);
});

test("defaultWorktreesRoot is the resolveWorktreesRoot of loop-env (one definition)", async () => {
  const { defaultWorktreesRoot } = await load();
  const { resolveWorktreesRoot } = await import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-env.mjs"));
  for (const env of [{}, { AIDLC_LOCAL_WORKTREES_ROOT: "/custom/root" }, { AIDLC_LOCAL_WORKTREES_ROOT: "relative/root" }]) {
    assert.equal(defaultWorktreesRoot(env), resolveWorktreesRoot({ env }));
  }
});
