import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-container.mjs"));
const ID = `sha256:${"a".repeat(64)}`;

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

test("assertDockerImageReady checks the engine and then the image", async () => {
  const { assertDockerImageReady } = await load();
  const ok = fake();
  assertDockerImageReady(ok.docker, "img");
  assert.deepEqual(ok.calls, [["info"], ["image", "inspect", "img"]]);
  assert.throws(() => assertDockerImageReady(fake(["info"]).docker, "img"), /info failed/);
  assert.throws(() => assertDockerImageReady(fake(["image"]).docker, "img"), /image failed/);
});

test("nameContainerArgs drops --rm at index 1 and inserts the name", async () => {
  const { nameContainerArgs } = await load();
  assert.deepEqual(nameContainerArgs(["run", "--rm", "img"], "n"), ["run", "--name", "n", "img"]);
  assert.deepEqual(nameContainerArgs(["run", "-i", "--rm"], "n"), ["run", "--name", "n", "-i", "--rm"]);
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
