import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

const store: any = await import(pathToFileURL(resolve("dist/assets/.agents/aidlc/scripts/lib/store.mjs")).href);
const SCRIPT = resolve("dist/assets/.agents/aidlc/scripts/stop-guard.mjs");

/** A build task with an open item: its next action is run_phase. */
const actionableTask = (id: string) => ({
  id, title: id, type: "infra", phase: "build", gate: "G2_codereview", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—",
  artifacts: {}, decisions: [], tasks: [{ id: "T1", label: "First", status: "todo" }], evidence: [] as Array<Record<string, string>>,
  createdAt: "2026-08-14T00:00:00.000Z", updatedAt: "2026-08-14T00:00:00.000Z"
});

/** A build task with every item done, verified, and waiting at the review gate: its next action is await_user. */
const waitingTask = (id: string) => ({
  ...actionableTask(id), status: "blocked_on_user", tasks: [{ id: "T1", label: "First", status: "done" }],
  evidence: [
    { kind: "approval", gate: "G1_review", source: "human", result: "pass", recordedAt: "2026-08-14T00:00:01.000Z" },
    { kind: "test", area: "root", source: "test", result: "pass", recordedAt: "2026-08-14T00:00:02.000Z" },
    { kind: "review", source: "review", result: "pass", recordedAt: "2026-08-14T00:00:03.000Z" }
  ]
});

/** One JSONL transcript line holding a Bash tool call, the way Claude Code records it (the guard does not depend on this shape). */
const bashLine = (command: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command } }] } });

const withProject = (tasks: Array<{ id: string }>, body: (root: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-stop-guard-"));
  try {
    mkdirSync(join(root, ".agents/data/state"), { recursive: true });
    mkdirSync(join(root, ".agents/aidlc"), { recursive: true });
    store.saveState(root, { schemaVersion: 3, tasks: Object.fromEntries(tasks.map((task) => [task.id, task])), archive: {} });
    body(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
};

const writeTranscript = (root: string, lines: string[]): string => {
  const path = join(root, "transcript.jsonl");
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
};

const { AIDLC_FLEET_URL: _fleet, ...localEnv } = process.env;
const runGuard = (root: string, input: string, env: NodeJS.ProcessEnv = localEnv) =>
  spawnSync(process.execPath, [SCRIPT, "--root", root], { input, encoding: "utf8", env });
const hookInput = (transcriptPath: string, stopHookActive = false) =>
  JSON.stringify({ session_id: "s1", transcript_path: transcriptPath, cwd: "/tmp", hook_event_name: "Stop", stop_hook_active: stopHookActive });

test("stop guard blocks with exit 2 and the continuation command for the task named in the transcript", () => {
  withProject([actionableTask("alpha-task")], (root) => {
    const transcript = writeTranscript(root, [bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task")]);
    const result = runGuard(root, hookInput(transcript));
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    const record = JSON.parse((result.stderr.split("\n")[0] ?? "").replace(/^CONTINUATION_REQUIRED: /, ""));
    assert.equal(record.taskId, "alpha-task");
    assert.match(record.command, /context\.mjs/);
    assert.match(record.command, /--item T1/);
    assert.match(result.stderr, /not at a stop point/);
  });
});

test("stop guard lets Claude stop when a stop hook already forced a continuation", () => {
  withProject([actionableTask("alpha-task")], (root) => {
    const transcript = writeTranscript(root, [bashLine("node .agents/aidlc/scripts/task-next.mjs alpha-task --require-stop")]);
    const result = runGuard(root, hookInput(transcript, true));
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });
});

test("stop guard exits 0 when the transcript names no actionable task", () => {
  withProject([actionableTask("alpha-task")], (root) => {
    const transcript = writeTranscript(root, [
      bashLine("node .agents/aidlc/scripts/state.mjs task list"),
      bashLine("git log alpha-task"),
      JSON.stringify({ type: "user", message: { content: "please look at alpha-task" } })
    ]);
    const result = runGuard(root, hookInput(transcript));
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });
});

test("stop guard exits 0 when the named task waits at a human gate", () => {
  withProject([waitingTask("gate-task")], (root) => {
    assert.equal(store.nextAction(waitingTask("gate-task"), root).classification, "await_user");
    const transcript = writeTranscript(root, [bashLine("node .agents/aidlc/scripts/gate-view.mjs gate-task")]);
    const result = runGuard(root, hookInput(transcript));
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });
});

test("stop guard fails open on a missing transcript, garbage stdin, or fleet authority", () => {
  withProject([actionableTask("alpha-task")], (root) => {
    const missing = runGuard(root, hookInput(join(root, "absent.jsonl")));
    assert.equal(missing.status, 0);
    assert.equal(missing.stderr, "");
    for (const garbage of ["not json", "", "[1,2]", "null"]) {
      const result = runGuard(root, garbage);
      assert.equal(result.status, 0, garbage);
      assert.equal(result.stderr, "", garbage);
    }
    const transcript = writeTranscript(root, [bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task")]);
    const fleet = runGuard(root, hookInput(transcript), { ...localEnv, AIDLC_FLEET_URL: "http://127.0.0.1:1" });
    assert.equal(fleet.status, 0);
    assert.equal(fleet.stderr, "");
  });
});

test("stop guard fails open on corrupt state", () => {
  withProject([actionableTask("alpha-task")], (root) => {
    rmSync(join(root, ".agents/data/state"), { recursive: true, force: true });
    mkdirSync(join(root, ".agents/data/state"), { recursive: true });
    writeFileSync(join(root, ".agents/data/state/aidlc-state.json"), "{ corrupt");
    const transcript = writeTranscript(root, [bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task")]);
    const result = runGuard(root, hookInput(transcript));
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });
});

test("stop guard picks the last-mentioned of two actionable tasks", () => {
  withProject([actionableTask("alpha-task"), actionableTask("beta-task")], (root) => {
    const first = writeTranscript(root, [
      bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task"),
      bashLine("node .agents/aidlc/scripts/context.mjs beta-task --phase build"),
      bashLine("node .agents/aidlc/scripts/task-next.mjs alpha-task --require-stop")
    ]);
    const taskOf = (result: ReturnType<typeof runGuard>) => JSON.parse((result.stderr.split("\n")[0] ?? "").replace(/^CONTINUATION_REQUIRED: /, "")).taskId;
    const alpha = runGuard(root, hookInput(first));
    assert.equal(alpha.status, 2);
    assert.equal(taskOf(alpha), "alpha-task");
    const second = writeTranscript(root, [
      bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task"),
      bashLine("node .agents/aidlc/scripts/gate-check.mjs \"beta-task\"")
    ]);
    const beta = runGuard(root, hookInput(second));
    assert.equal(beta.status, 2);
    assert.equal(taskOf(beta), "beta-task");
  });
});

/** Asserts the guard lets Claude stop silently. */
const assertStops = (result: ReturnType<typeof runGuard>) => {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
};

test("stop guard does not block for a loop-owned task and never falls back to an earlier task", () => {
  for (const intake of [".agents/data/tasks/loop-task/runtime/intake.json", ".agents/data/tasks/loop-task/loop-intake.json"]) {
    withProject([actionableTask("alpha-task"), actionableTask("loop-task")], (root) => {
      mkdirSync(join(root, intake, ".."), { recursive: true });
      writeFileSync(join(root, intake), "{}");
      const transcript = writeTranscript(root, [
        bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task"),
        bashLine("node .agents/aidlc/scripts/state.mjs task next loop-task")
      ]);
      assertStops(runGuard(root, hookInput(transcript)));
    });
  }
});

test("stop guard does not block for a task switched away from while the new task waits at a gate", () => {
  withProject([actionableTask("old-task"), waitingTask("new-task")], (root) => {
    const transcript = writeTranscript(root, [
      bashLine("node .agents/aidlc/scripts/state.mjs task next old-task"),
      bashLine("node .agents/aidlc/scripts/state.mjs task create new-task --title New --switch-from old-task"),
      bashLine("node .agents/aidlc/scripts/gate-view.mjs new-task")
    ]);
    assertStops(runGuard(root, hookInput(transcript)));
    // The subject of a switching create is the new task, even before any later command names it.
    const created = writeTranscript(root, [
      bashLine("node .agents/aidlc/scripts/state.mjs task next old-task"),
      bashLine("node .agents/aidlc/scripts/state.mjs task create new-task --title New --switch-from old-task")
    ]);
    assertStops(runGuard(root, hookInput(created)));
  });
});

test("stop guard ignores task IDs that appear in tool output without a node invocation", () => {
  withProject([waitingTask("mine"), actionableTask("other-task")], (root) => {
    const transcript = writeTranscript(root, [
      bashLine("node .agents/aidlc/scripts/gate-view.mjs mine"),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "scripts: context.mjs other-task\nstate.mjs task next other-task" }] } })
    ]);
    assertStops(runGuard(root, hookInput(transcript)));
  });
});

test("stop guard ignores escaped bare script names in tool output after a quoted own invocation", () => {
  for (const ownScript of ["/home/me/proj/.agents/aidlc/scripts/gate-view.mjs", String.raw`C:\Users\me\proj\.agents\aidlc\scripts\gate-view.mjs`]) {
    withProject([waitingTask("mine"), actionableTask("other-task")], (root) => {
      const transcript = writeTranscript(root, [
        // An earlier invocation of other-task: if the own invocation below were missed, other-task would be driven and block.
        bashLine("node .agents/aidlc/scripts/state.mjs task next other-task"),
        bashLine(`node "${ownScript}" mine`),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "scripts: \"context.mjs\" other-task\n'state.mjs' task next other-task" }] } })
      ]);
      assertStops(runGuard(root, hookInput(transcript)));
    });
  }
});

test("stop guard matches Windows script paths in raw and JSON-escaped form", () => {
  const commands = [String.raw`node "C:\Users\me\proj\.agents\aidlc\scripts\context.mjs" old-task --phase build`, String.raw`node .agents\aidlc\scripts\state.mjs task next old-task`];
  for (const command of commands) {
    for (const line of [command, bashLine(command)]) {
      withProject([actionableTask("old-task")], (root) => {
        const result = runGuard(root, hookInput(writeTranscript(root, [line])));
        assert.equal(result.status, 2, line);
        assert.match(result.stderr, /"taskId":"old-task"/);
      });
    }
  }
});

test("stop guard exits 0 when the latest-mentioned task is done", () => {
  const closed = { ...waitingTask("closed-task"), phase: "done", gate: "none", status: "done" };
  withProject([actionableTask("alpha-task"), closed], (root) => {
    // Control: the state loads and alpha-task alone would block.
    assert.equal(runGuard(root, hookInput(writeTranscript(root, [bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task")]))).status, 2);
    const transcript = writeTranscript(root, [
      bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task"),
      bashLine("node .agents/aidlc/scripts/state.mjs task close closed-task --reason done")
    ]);
    assertStops(runGuard(root, hookInput(transcript)));
  });
});

test("stop guard recognizes a quoted absolute script path as an invocation", () => {
  withProject([actionableTask("alpha-task")], (root) => {
    const transcript = writeTranscript(root, [bashLine(`node "${join(root, ".agents/aidlc/scripts/context.mjs")}" alpha-task --phase build`)]);
    const result = runGuard(root, hookInput(transcript));
    assert.equal(result.status, 2);
    assert.match(result.stderr, /"taskId":"alpha-task"/);
  });
});

test("stop guard reads only the transcript tail", () => {
  withProject([actionableTask("alpha-task")], (root) => {
    const padding = JSON.stringify({ type: "user", message: { content: "x".repeat(5 * 1024 * 1024) } });
    const transcript = writeTranscript(root, [bashLine("node .agents/aidlc/scripts/state.mjs task next alpha-task"), padding]);
    const result = runGuard(root, hookInput(transcript));
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });
});
