import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const importCore = (name: string): Promise<any> => import(pathToFileURL(resolve(`dist/assets/.agents/aidlc/scripts/lib/${name}`)).href);
const commands: any = await importCore("core/commands.mjs");
const nextActionModule: any = await importCore("core/next-action.mjs");
const { LIFECYCLE_COMMAND, COMMAND_PLACEHOLDER, formatCommand, formatRemoteCommand, rewriteLocalCommandsInText, commandDescriptor } = commands;
const { nextAction } = nextActionModule;

/** The retired regex rewrite of the fleet CLI, kept as the equivalence oracle. */
const oracleRemoteCommand = (value: string): string => value
  .replace(/node (?:"([^"]*\/)context\.mjs"|([^\s"]*\/)context\.mjs)/g, (_m, quoted, bare) => quoted ? `node "${quoted}remote-state.mjs" phase context` : `node ${bare}remote-state.mjs phase context`)
  .replace(/node (?:"([^"]*\/)state\.mjs"|([^\s"]*\/)state\.mjs)/g, (_m, quoted, bare) => quoted ? `node "${quoted}remote-state.mjs"` : `node ${bare}remote-state.mjs`)
  .replace(/node (?:"([^"]*\/)gate-check\.mjs"|([^\s"]*\/)gate-check\.mjs)/g, (_m, quoted, bare) => quoted ? `node "${quoted}remote-state.mjs" gate check` : `node ${bare}remote-state.mjs gate check`)
  .replace(/ --root (?:"[^"]*"|[^\s]+)/g, "");

const baseTask = (overrides: Record<string, unknown>): any => ({
  id: "t1", phase: "build", gate: "none", status: "active", tasks: [], decisions: [], evidence: [], areas: ["root"], ...overrides
});
const item = (id: string, status: string, dependsOn: string[] = []) => ({ id, status, dependsOn, ownedPaths: [] });
const failedReviews = Array.from({ length: 5 }, (_, index) => ({
  kind: "review", result: "fail", source: "r", recordedAt: `2026-01-01T00:00:0${index}.000Z`
}));

const scenarios: Record<string, any> = {
  complete: baseTask({ phase: "done" }),
  terminal: baseTask({ status: "closed", closure: { reason: "x" } }),
  handoffBuild: baseTask({ handoff: { reason: "stuck" } }),
  handoffPlan: baseTask({ phase: "plan", handoff: { reason: "stuck" } }),
  paused: baseTask({ status: "paused" }),
  repairExhausted: baseTask({ evidence: failedReviews, tasks: [item("T1", "done")] }),
  g1Premature: baseTask({
    phase: "plan", gate: "G1_review", status: "blocked_on_user", decisions: [{ id: "D1", status: "unresolved" }]
  }),
  g2PrematureItem: baseTask({ gate: "G2_codereview", status: "blocked_on_user", tasks: [item("T1", "in_progress")] }),
  g2PrematureFinished: baseTask({ gate: "G2_codereview", status: "blocked_on_user", tasks: [item("T1", "done")] }),
  gatelessWait: baseTask({ phase: "wrap", status: "blocked_on_user" }),
  awaitUser: baseTask({ phase: "plan", gate: "G1_review", status: "blocked_on_user" }),
  buildItem: baseTask({ tasks: [item("T1", "todo")] }),
  buildWaiting: baseTask({ tasks: [item("T1", "todo", ["T2"]), item("T2", "todo", ["T3"]), item("T3", "deferred")] }),
  buildFinished: baseTask({ tasks: [item("T1", "done")] }),
  clarify: baseTask({ phase: "clarify" })
};

test("every nextAction scenario formats remote commands identically to the retired regex rewrite", () => {
  const roots = [undefined, "/work/project", "/work/my project"];
  const seen = new Set<string>();
  for (const [name, task] of Object.entries(scenarios)) {
    for (const root of roots) {
      const local = nextAction(task, root);
      const remote = nextAction(task, root, { format: formatRemoteCommand });
      seen.add(name);
      const followUps = (result: any) => [result, ...(result.actions ?? [])].filter((entry) => entry.command);
      const localUps = followUps(local);
      const remoteUps = followUps(remote);
      assert.equal(remoteUps.length, localUps.length, name);
      localUps.forEach((entry, index) => {
        assert.deepEqual(entry.action, remoteUps[index].action, name);
        assert.equal(remoteUps[index].command, oracleRemoteCommand(entry.command), `${name} ${root}`);
        assert.equal(formatCommand(entry.action, { root }), entry.command);
        assert.equal(formatRemoteCommand(entry.action, { root }), oracleRemoteCommand(entry.command));
      });
    }
  }
  for (const name of ["complete", "terminal", "handoffBuild", "handoffPlan", "paused", "repairExhausted", "g1Premature", "g2PrematureItem",
    "g2PrematureFinished", "gatelessWait", "awaitUser", "buildItem", "buildWaiting", "buildFinished", "clarify"]) {
    assert.ok(seen.has(name), `scenario ${name} must run`);
  }
});

test("local commands keep their exact historical text", () => {
  const approve = nextAction(scenarios.awaitUser, "/p");
  assert.equal(approve.command, 'node "/p/.agents/aidlc/scripts/state.mjs" gate approve t1 --gate G1_review --source <explicit-user-approval> --root "/p"');
  assert.deepEqual(approve.action, { op: LIFECYCLE_COMMAND.GATE_APPROVE, taskId: "t1", args: { gate: "G1_review", source: COMMAND_PLACEHOLDER.USER_APPROVAL_SOURCE } });
  const next = nextAction(scenarios.buildItem);
  assert.equal(next.command, "node .agents/aidlc/scripts/context.mjs t1 --phase build --item T1");
  const supersede = nextAction(scenarios.handoffBuild).actions.find((entry: any) => entry.id === "supersede");
  assert.equal(supersede.command, "node .agents/aidlc/scripts/state.mjs task supersede t1 --successor <new-task-id> --reason <reason> --source <explicit-user-request>");
});

test("nextAction results without a command carry no action", () => {
  assert.equal(nextAction(scenarios.complete).action, undefined);
  assert.equal(nextAction(scenarios.terminal).action, undefined);
});

test("formatRemoteCommand maps each script and drops --root", () => {
  const context = commandDescriptor(LIFECYCLE_COMMAND.PHASE_CONTEXT, "t1", { phase: "plan" });
  assert.equal(formatRemoteCommand(context, { root: "/p" }), 'node "/p/.agents/aidlc/scripts/remote-state.mjs" phase context t1 --phase plan');
  const status = commandDescriptor(LIFECYCLE_COMMAND.TASK_STATUS, "t1", { status: "active" });
  assert.equal(formatRemoteCommand(status), "node .agents/aidlc/scripts/remote-state.mjs task status t1 --status active");
});

test("rewriteLocalCommandsInText rewrites documentation with the same mapping table", () => {
  const text = 'run node .agents/aidlc/scripts/state.mjs task show x --root "/a b" and node "/p/.agents/aidlc/scripts/gate-check.mjs" x '
    + "then node /p/context.mjs x --phase plan --root /p";
  assert.equal(rewriteLocalCommandsInText(text), oracleRemoteCommand(text));
  assert.match(rewriteLocalCommandsInText(text) as string, /remote-state\.mjs" gate check x/);
  assert.equal(rewriteLocalCommandsInText(undefined), undefined);
});
