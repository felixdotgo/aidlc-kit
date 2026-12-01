import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-container.mjs"));
const ID = `sha256:${"a".repeat(64)}`;
const OTHER_ID = `sha256:${"b".repeat(64)}`;
const UID = 1000;
const HOST_ENV = { PATH: "/host/bin", OPENAI_API_KEY: "test-only", ANTHROPIC_API_KEY: "test-only" };

/** Fake runner: records calls, fails the commands whose first word is in `failing`. */
const fake = (failing: string[] = [], output = ID) => {
  const calls: string[][] = [];
  const docker = (args: string[]) => {
    calls.push(args);
    if (failing.includes(args[0] ?? "")) throw new Error(`${args[0]} failed`);
    return output;
  };
  return { calls, docker };
};

/** A scratch directory removed after the test. */
const scratch = (t: any): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-container-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("createDockerRunner runs docker with a minimal PATH and trims captured output", async () => {
  const { createDockerRunner } = await load();
  const seen: any[] = [];
  const execFile = (command: string, args: string[], options: any) => { seen.push({ command, args, options }); return ` out\n`; };
  const docker = createDockerRunner({ hostPath: "/x", execFile, timeoutMs: 5 });
  docker(["info"]);
  assert.equal(docker(["ps"], { capture: true }), "out");
  assert.equal(seen[0].command, "docker");
  assert.deepEqual(seen[0].options, { env: { PATH: "/x" }, stdio: "ignore", timeout: 5 });
  assert.equal(seen[1].options.encoding, "utf8");
  createDockerRunner({ execFile })(["info"]);
  assert.equal(seen[2].options.env.PATH, "/usr/bin:/bin");
});

test("resolveImmutableImageId returns a sha256 ID and rejects anything else", async () => {
  const { resolveImmutableImageId } = await load();
  const ok = fake();
  assert.equal(resolveImmutableImageId(ok.docker, "img"), ID);
  assert.deepEqual(ok.calls[0], ["image", "inspect", "--format", "{{.Id}}", "img"]);
  assert.throws(() => resolveImmutableImageId(fake([], "latest").docker, "img"), /lacks immutable image ID/);
});

test("removeContainer reports whether the removal was confirmed", async () => {
  const { removeContainer } = await load();
  const ok = fake();
  assert.equal(removeContainer(ok.docker, "c"), true);
  assert.deepEqual(ok.calls[0], ["rm", "--force", "c"]);
  assert.equal(removeContainer(fake(["rm"]).docker, "c"), false);
});

test("removeContainerChecked classifies a failed removal", async () => {
  const { removeContainerChecked, CONTAINER_REMOVAL } = await load();
  assert.equal(removeContainerChecked(fake().docker, "c"), CONTAINER_REMOVAL.REMOVED);
  assert.equal(removeContainerChecked(fake(["rm", "info"]).docker, "c"), CONTAINER_REMOVAL.ENGINE_UNAVAILABLE);
  assert.equal(removeContainerChecked(fake(["rm"]).docker, "c"), CONTAINER_REMOVAL.REMAINS);
  assert.equal(removeContainerChecked(fake(["rm", "inspect"]).docker, "c"), CONTAINER_REMOVAL.GONE);
});

test("disposeContainer keeps its docker argv: rm -f, then info and inspect only after a failed removal", async () => {
  const { disposeContainer } = await load();
  const ok = fake();
  disposeContainer(ok.docker, "c1");
  assert.deepEqual(ok.calls, [["rm", "-f", "c1"]]);
  const gone = fake(["rm", "inspect"]);
  disposeContainer(gone.docker, "c1");
  assert.deepEqual(gone.calls, [["rm", "-f", "c1"], ["info"], ["inspect", "c1"]]);
});

test("disposeContainer throws cleanup-uncertain when the engine is down or the container remains", async () => {
  const { disposeContainer } = await load();
  assert.throws(() => disposeContainer(fake(["rm", "info"]).docker, "c1"), (error: any) => error.cleanupUncertain === true && /engine unavailable/.test(error.message));
  assert.throws(() => disposeContainer(fake(["rm"]).docker, "c1"), (error: any) => error.cleanupUncertain === true && /container remains/.test(error.message));
});

test("worker container labels carry task, item, worker, assignment and project, in that order", async () => {
  const { workerContainerLabels, projectLabelValue } = await load();
  const labels = workerContainerLabels({ root: "/some/project", taskId: "t", itemId: "i", workerId: "w", assignmentId: "a" });
  assert.deepEqual(Object.entries(labels), [
    ["aidlc.task", "t"], ["aidlc.item", "i"], ["aidlc.worker", "w"], ["aidlc.assignment", "a"], ["aidlc.project", projectLabelValue("/some/project")]
  ]);
  assert.match(projectLabelValue("/some/project"), /^[0-9a-f]{16}$/);
});

/** The exact `docker run` argument list of a worker turn; the label values and the workspace vary per call. */
const turnArgv = (workspace: string, labels: string[], sessionHome?: string[]) => [
  "run", "--rm", "--interactive", "--name", "aidlc-worker-fixed", ...labels.flatMap((label) => ["--label", label]),
  "--read-only", "--user", `${UID}:${UID}`, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--pids-limit", "256", "--memory", "2g", "--cpus", "2", "--tmpfs", "/tmp:rw,nosuid,nodev,size=256m",
  ...(sessionHome ?? ["--tmpfs", `/home/worker:rw,nosuid,nodev,size=128m,uid=${UID},gid=${UID}`]),
  "--env", "HOME=/home/worker", "--workdir", "/workspace", "--mount", `type=bind,src=${workspace},dst=/workspace`,
  "--env", "OPENAI_API_KEY", "--entrypoint", "codex", ID, "exec"
];

test("local and fleet turns start the identical container: same --rm, same labels including the project, same limits", async (t) => {
  const { createDockerSandbox, createPreflightCache, workerContainerLabels } = await load();
  const workspace = scratch(t);
  const spawned: { command: string; args: string[]; options: any }[] = [];
  const sandbox = createDockerSandbox({
    docker: fake().docker, hostEnv: HOST_ENV, uid: UID, gid: UID, preflightCache: createPreflightCache(),
    spawnProcess: (command: string, args: string[], options: any) => { spawned.push({ command, args, options }); return {}; }
  });
  const request = { workspace, image: ID, command: "codex", args: ["exec"], options: { detached: true }, credentialEnv: ["OPENAI_API_KEY"], containerName: "aidlc-worker-fixed" };
  // Both paths build their labels with the one helper; the local path names the batch root, the fleet path its checkout root.
  const root = "/the/project";
  const labelsOf = (workerId: string) => workerContainerLabels({ root, taskId: "task", itemId: "item", workerId, assignmentId: "assign" });
  sandbox.spawnTurn({ ...request, labels: labelsOf("local-worker") });
  sandbox.spawnTurn({ ...request, labels: labelsOf("fleet-worker") });
  const project = `aidlc.project=${workerContainerLabels({ root, taskId: "x", itemId: "x", workerId: "x", assignmentId: "x" })["aidlc.project"]}`;
  const expected = (worker: string) => turnArgv(workspace, ["aidlc.task=task", "aidlc.item=item", `aidlc.worker=${worker}`, "aidlc.assignment=assign", project]);
  assert.deepEqual(spawned[0]!.args, expected("local-worker"));
  assert.deepEqual(spawned[1]!.args, expected("fleet-worker"));
  assert.equal(spawned[0]!.command, "docker");
  assert.deepEqual(spawned[0]!.options.env, { PATH: "/host/bin", OPENAI_API_KEY: "test-only" });
  assert.equal(spawned[0]!.options.cwd, workspace);
  assert.equal(spawned[0]!.options.shell, false);
  assert.equal(spawned[0]!.options.detached, true);
});

test("a turn with a private session HOME mounts it instead of the HOME tmpfs", async (t) => {
  const { createDockerSandbox } = await load();
  const workspace = scratch(t), home = scratch(t);
  rmSync(home, { recursive: true });
  const { mkdirSync, chmodSync } = await import("node:fs");
  mkdirSync(home, { mode: 0o700 }); chmodSync(home, 0o700);
  const owner = process.getuid!();
  const seen: string[][] = [];
  const sandbox = createDockerSandbox({ docker: fake().docker, hostEnv: HOST_ENV, uid: owner, gid: owner, spawnProcess: (_c: string, args: string[]) => { seen.push(args); return {}; } });
  sandbox.spawnTurn({ workspace, image: ID, command: "codex", args: ["exec"], options: {}, credentialEnv: ["OPENAI_API_KEY"], sessionHome: home, containerName: "aidlc-worker-fixed" });
  const mount = seen[0]!.indexOf(`type=bind,src=${home},dst=/home/worker`);
  assert.ok(mount > 0 && seen[0]![mount - 1] === "--mount");
  assert.ok(!seen[0]!.some((arg) => arg.startsWith("/home/worker:")));
});

/** A sandbox with a recording docker runner and version-check runner; each test supplies its own cache. */
const sandboxWith = async (options: { docker?: any; execFile?: any; cache?: any } = {}) => {
  const { createDockerSandbox, createPreflightCache } = await load();
  const runs: any[] = [];
  const docker = options.docker ?? fake().docker;
  const execFile = options.execFile ?? ((command: string, args: string[]) => { runs.push([command, ...args]); });
  const sandbox = createDockerSandbox({ docker, hostEnv: HOST_ENV, uid: UID, gid: UID, execFile, preflightCache: options.cache ?? createPreflightCache() });
  return { sandbox, runs };
};

test("preflight runs the engine, image and provider checks once and returns the immutable image ID", async () => {
  const runner = fake();
  const { sandbox, runs } = await sandboxWith({ docker: runner.docker });
  assert.equal(sandbox.preflight({ agent: "codex", image: "worker:tag", credentialEnv: ["OPENAI_API_KEY"] }), ID);
  assert.deepEqual(runner.calls.slice(0, 2), [["image", "inspect", "--format", "{{.Id}}", "worker:tag"], ["info"]]);
  assert.equal(runs.length, 1);
  const args = runs[0].slice(1);
  assert.equal(runs[0][0], "docker");
  assert.deepEqual([args[0], args[1], args[2]], ["run", "--rm", "--interactive"]);
  assert.equal(args[3], "--name");
  assert.match(args[4], /^aidlc-worker-preflight-[0-9a-f-]{36}$/);
  assert.ok(!args.includes("--label"), "preflight containers carry no labels");
  assert.deepEqual(args.slice(-4), ["--entrypoint", "codex", ID, "--version"]);
  // The throwaway container is removed with the same checked removal as a turn container.
  assert.deepEqual(runner.calls.at(-1), ["rm", "-f", args[4]]);
});

test("preflight is cached per agent and image ID: a second call checks only the image ID, a changed ID checks again", async () => {
  const ids = [ID, ID, OTHER_ID, OTHER_ID];
  let call = 0;
  const calls: string[][] = [];
  const docker = (args: string[]) => { calls.push(args); return args[0] === "image" ? ids[call++]! : ""; };
  const { sandbox, runs } = await sandboxWith({ docker });
  const request = { agent: "codex", image: "worker:tag", credentialEnv: ["OPENAI_API_KEY"] };
  assert.equal(sandbox.preflight(request), ID);
  assert.equal(runs.length, 1);
  assert.equal(sandbox.preflight(request), ID);
  assert.equal(runs.length, 1, "a cached image ID is not preflighted again");
  assert.equal(calls.filter((args) => args[0] === "info").length, 1);
  assert.equal(sandbox.preflight(request), OTHER_ID);
  assert.equal(runs.length, 2, "a changed image ID preflights again");
  assert.equal(sandbox.preflight(request), OTHER_ID);
  assert.equal(runs.length, 2);
  // Another provider on the same image has its own CLI to prove.
  ids.push(OTHER_ID);
  sandbox.preflight({ ...request, agent: "claude", credentialEnv: ["ANTHROPIC_API_KEY"] });
  assert.equal(runs.length, 3);
});

test("a failed preflight is not cached and reports one generic message", async () => {
  let failVersionCheck = true;
  const runs: string[][] = [];
  const execFile = (_command: string, args: string[]) => { runs.push(args); if (failVersionCheck) throw new Error("exit 1"); };
  const runner = fake();
  const { sandbox } = await sandboxWith({ docker: runner.docker, execFile });
  const request = { agent: "codex", image: "worker:tag", credentialEnv: ["OPENAI_API_KEY"] };
  assert.throws(() => sandbox.preflight(request), /^Error: Docker engine, image, or provider CLI preflight failed$/);
  assert.deepEqual(runner.calls.at(-1)!.slice(0, 2), ["rm", "-f"], "the failed preflight container is still removed");
  failVersionCheck = false;
  assert.equal(sandbox.preflight(request), ID);
  assert.equal(runs.length, 2, "the failure was not remembered");
  const engineDown = (await sandboxWith({ docker: fake(["info"]).docker })).sandbox;
  assert.throws(() => engineDown.preflight(request), /preflight failed/);
  const notImmutable = (await sandboxWith({ docker: fake([], "latest").docker })).sandbox;
  assert.throws(() => notImmutable.preflight(request), /preflight failed/);
});

test("a preflight container whose removal cannot be confirmed fails the preflight as cleanup-uncertain", async () => {
  // The engine answers the preflight's own `info`; it is gone when the failed removal checks it again.
  let infoCalls = 0;
  const docker = (args: string[]) => {
    if (args[0] === "rm") throw new Error("rm failed");
    if (args[0] === "info" && ++infoCalls > 1) throw new Error("engine gone");
    return args[0] === "image" ? ID : "";
  };
  const { sandbox } = await sandboxWith({ docker });
  assert.throws(() => sandbox.preflight({ agent: "codex", image: "worker:tag", credentialEnv: ["OPENAI_API_KEY"] }), (error: any) => error.cleanupUncertain === true);
});

/** A fake WorkerSandbox: the three functions of the port, recording what the turn routine asks of it. */
const fakeSandbox = (script: string, { disposeFails = false }: { disposeFails?: boolean } = {}) => {
  const spawned: any[] = [], disposed: string[] = [];
  return {
    spawned,
    disposed,
    sandbox: {
      preflight: () => ID,
      spawnTurn: (request: any) => {
        spawned.push(request);
        return spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
      },
      dispose: (name: string) => { disposed.push(name); if (disposeFails) throw Object.assign(new Error("Docker cleanup uncertain: container remains"), { cleanupUncertain: true }); }
    }
  };
};
const SUCCESS = `process.stdin.resume();
console.log(JSON.stringify({type:"thread.started",thread_id:"t1"}));
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"Done."}}));
console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:1}}));
process.stdin.on("end",()=>process.exit(0));
setTimeout(()=>process.exit(0),200);`;
const FAILURE = `console.error("boom");process.exit(1);`;

const baseTurn = (extra: object = {}) => ({ agent: "codex", prompt: "go", timeoutMs: 20000, env: { PATH: process.env.PATH }, ...extra });

test("runContainerTurn starts one named container, logs it, runs the turn in /workspace and removes the container", async (t) => {
  const { runContainerTurn, workerContainerLabels } = await load();
  const workspace = scratch(t);
  const { sandbox, spawned, disposed } = fakeSandbox(SUCCESS);
  const log: string[] = [];
  const workerLog = { turnStart: (name: string, turn: number) => log.push(`start ${name} ${turn}`), tee: () => log.push("tee"), turnEnd: (code: number) => log.push(`end ${code}`) };
  const labels = workerContainerLabels({ root: workspace, taskId: "t", itemId: "i", workerId: "w", assignmentId: "a" });
  const order: string[] = [];
  const result = await runContainerTurn({
    sandbox, workspace, image: ID, credentialEnv: ["OPENAI_API_KEY"], sessionHome: "/home-dir", labels, workerLog, turnNumber: 3,
    beforeTurn: async (name: string) => { order.push(`before ${name}`); },
    newContainerName: () => "aidlc-worker-fixed", turn: baseTurn()
  });
  assert.equal(result.sessionId, "t1");
  assert.equal(spawned.length, 1);
  assert.deepEqual({ ...spawned[0], options: undefined }, {
    workspace, image: ID, command: "codex", args: spawned[0].args, options: undefined, credentialEnv: ["OPENAI_API_KEY"], sessionHome: "/home-dir", labels, containerName: "aidlc-worker-fixed"
  });
  assert.equal(spawned[0].options.cwd, "/workspace");
  assert.deepEqual(disposed, ["aidlc-worker-fixed"]);
  assert.deepEqual(order, ["before aidlc-worker-fixed"]);
  assert.equal(log[0], "start aidlc-worker-fixed 3");
  assert.ok(log.includes("tee") && log.includes("end 0"));
});

test("runContainerTurn removes the container when the turn fails and lets an uncertain removal win", async (t) => {
  const { runContainerTurn } = await load();
  const workspace = scratch(t);
  const failing = fakeSandbox(FAILURE);
  const request = { workspace, image: ID, credentialEnv: ["OPENAI_API_KEY"], labels: {}, turnNumber: 1, newContainerName: () => "aidlc-worker-fixed", turn: baseTurn() };
  await assert.rejects(() => runContainerTurn({ ...request, sandbox: failing.sandbox }), /codex exited 1/);
  assert.deepEqual(failing.disposed, ["aidlc-worker-fixed"]);
  const uncertain = fakeSandbox(FAILURE, { disposeFails: true });
  await assert.rejects(() => runContainerTurn({ ...request, sandbox: uncertain.sandbox }), (error: any) => error.cleanupUncertain === true);
});

test("runContainerTurn never removes a container it did not start", async (t) => {
  const { runContainerTurn } = await load();
  const workspace = scratch(t);
  const { sandbox, disposed } = fakeSandbox(SUCCESS);
  await assert.rejects(() => runContainerTurn({
    sandbox, workspace, image: ID, credentialEnv: [], labels: {}, turnNumber: 1, turn: baseTurn({ agent: "not-a-provider" })
  }));
  assert.deepEqual(disposed, []);
});
