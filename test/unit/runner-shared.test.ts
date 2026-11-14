import assert from "node:assert/strict";
import test from "node:test";
import type { SpawnSyncReturns } from "node:child_process";
import { CONTINUATION_EXIT_CODE, MAX_CONTROL_RESUMES, RUNNER_EVENT, TRANSPORT } from "../../dev/evaluator/eval.js";
import { DIAGNOSTIC_CODE } from "../../src/model.js";
import {
  classifyRunFailure,
  continuationCommand,
  continuationInstruction,
  runDriver,
  type DriverSpec,
  type SpawnFn
} from "../../dev/evaluator/runners/shared.js";

const ok = (stdout = ""): SpawnSyncReturns<string> => ({ status: 0, stdout, stderr: "", error: undefined } as unknown as SpawnSyncReturns<string>);

const harness = (parse: (call: number) => string | undefined, spawn: SpawnFn, turns = 1) => {
  const events: Array<Record<string, unknown>> = [];
  const diagnostics: string[] = [];
  const prompts: string[] = [];
  let parsed = 0;
  const spec: DriverSpec = {
    label: "Fake",
    binary: "fake",
    workspace: ".",
    turns: Array.from({ length: turns }, (_, index) => ({ input: `turn ${index}` })),
    instruction: "INSTRUCTION",
    events,
    diagnostics,
    missingResumeIdDetail: "no session",
    getResumeId: () => "session-1",
    buildArgs: ({ prompt }) => {
      prompts.push(prompt);
      return [prompt];
    },
    parseTurn: () => parse(parsed++),
    spawn
  };
  return { spec, events, diagnostics, prompts };
};

test("runDriver stops after one spawn when the continuation guard allows a stop", () => {
  let spawns = 0;
  const { spec, prompts } = harness(() => undefined, () => { spawns += 1; return ok(); });
  assert.equal(runDriver(spec), TRANSPORT.COMPLETED);
  assert.equal(spawns, 1);
  assert.equal(prompts[0], "INSTRUCTION\n\nScenario request:\nturn 0");
});

test("runDriver resumes with a control prompt while the continuation guard fires", () => {
  const { spec, prompts } = harness((call) => (call < 2 ? `node task-next.mjs ${call}` : undefined), () => ok());
  assert.equal(runDriver(spec), TRANSPORT.COMPLETED);
  assert.equal(prompts.length, 3);
  assert.ok(prompts[1]!.startsWith("Evaluator control turn:"));
  assert.ok(prompts[1]!.endsWith("node task-next.mjs 0"));
  assert.ok(prompts[2]!.endsWith("node task-next.mjs 1"));
});

test("runDriver gives up after MAX_CONTROL_RESUMES", () => {
  const { spec, events, diagnostics, prompts } = harness(() => "node task-next.mjs", () => ok());
  assert.equal(runDriver(spec), TRANSPORT.ERROR);
  assert.equal(prompts.length, MAX_CONTROL_RESUMES + 1);
  const detail = `Fake continuation control limit exceeded (${MAX_CONTROL_RESUMES})`;
  assert.deepEqual(events.at(-1), { type: RUNNER_EVENT.RUNNER_ERROR, detail });
  assert.equal(diagnostics.at(-1), detail);
});

test("runDriver propagates a timeout and stops spawning", () => {
  let spawns = 0;
  const timeout = { error: Object.assign(new Error("spawnSync fake ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null, stdout: "", stderr: "" };
  const { spec, events } = harness(() => undefined, () => { spawns += 1; return timeout as unknown as SpawnSyncReturns<string>; }, 3);
  assert.equal(runDriver(spec), TRANSPORT.TIMEOUT);
  assert.equal(spawns, 1);
  assert.equal(events[0]!.type, RUNNER_EVENT.RUNNER_ERROR);
});

test("runDriver reports a missing resume id on later turns", () => {
  const { spec, diagnostics } = harness(() => undefined, () => ok(), 2);
  spec.getResumeId = () => undefined;
  assert.equal(runDriver(spec), TRANSPORT.ERROR);
  assert.deepEqual(diagnostics, ["no session"]);
});

test("classifyRunFailure reports exit status and stderr", () => {
  assert.equal(classifyRunFailure({ status: 0, stderr: "", error: undefined }, "Fake"), undefined);
  assert.deepEqual(classifyRunFailure({ status: 3, stderr: " boom \n", error: undefined }, "Fake"), { transport: TRANSPORT.ERROR, detail: "boom" });
  assert.deepEqual(classifyRunFailure({ status: 3, stderr: "", error: undefined }, "Fake"), { transport: TRANSPORT.ERROR, detail: "Fake runner exited 3" });
});

test("continuationInstruction keeps the provider sentence in the middle and continuationCommand validates the guard", () => {
  assert.ok(!continuationInstruction().includes("Run shell commands"));
  assert.match(continuationInstruction(["EXTRA."]), /host configuration\. EXTRA\. A task-next/);
  const output = JSON.stringify({ ok: true, continuation: { required: true, code: DIAGNOSTIC_CODE.CONTINUATION_REQUIRED, command: "next" } });
  const item = { command: "node task-next.mjs --require-stop", exit_code: CONTINUATION_EXIT_CODE, aggregated_output: output };
  assert.equal(continuationCommand(item), "next");
  assert.equal(continuationCommand({ ...item, exit_code: 0 }), undefined);
  assert.equal(continuationCommand({ ...item, aggregated_output: "not json" }), undefined);
});
