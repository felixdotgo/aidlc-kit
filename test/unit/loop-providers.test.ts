import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const lib = resolve("dist/assets/.agents/aidlc/scripts/lib");
const providersModule = async (): Promise<any> => import(join(lib, "loop-providers.mjs"));
const dockerModule = async (): Promise<any> => import(join(lib, "loop-worker-docker.mjs"));
const batchModule = async (): Promise<any> => import(join(lib, "loop-local-batch.mjs"));
const envModule = async (): Promise<any> => import(join(lib, "loop-env.mjs"));

const NAMES = ["codex", "claude", "opencode"];
const OPENCODE_XDG = [
  "XDG_DATA_HOME=/home/worker/.local/share",
  "XDG_CONFIG_HOME=/home/worker/.config",
  "XDG_CACHE_HOME=/home/worker/.cache",
  "XDG_STATE_HOME=/home/worker/.local/state",
  "OPENCODE_DB=/home/worker/.local/share/opencode/opencode.db",
  "OPENCODE_CONFIG_CONTENT={}"
];

test("every provider descriptor has every field with the right type", async () => {
  const { providerOf } = await providersModule();
  for (const name of NAMES) {
    const descriptor = providerOf(name);
    assert.equal(descriptor.name, name);
    assert.equal(typeof descriptor.modelEnv, "string");
    assert.ok(descriptor.modelPattern instanceof RegExp);
    assert.equal(typeof descriptor.modelRule, "string");
    assert.equal(typeof descriptor.defaultModel, "function");
    assert.ok(descriptor.sharedModel === null || typeof descriptor.sharedModel === "object");
    assert.equal(typeof descriptor.credentialKeys, "function");
    assert.ok(Array.isArray(descriptor.credentialAllowlist));
    assert.equal(typeof descriptor.deriveCredentials, "function");
    assert.ok(Array.isArray(descriptor.containerEnv()));
  }
  assert.throws(() => providerOf("nope"), /Unknown provider/);
});

test("pinned model variables, forwarded credential keys and container environment per provider", async () => {
  const { providerOf } = await providersModule();
  const { workerCredentialKeys } = await dockerModule();
  assert.equal(providerOf("codex").modelEnv, "AIDLC_CODEX_MODEL");
  assert.equal(providerOf("claude").modelEnv, "ANTHROPIC_MODEL");
  assert.equal(providerOf("opencode").modelEnv, "AIDLC_OPENCODE_MODEL");
  assert.deepEqual(workerCredentialKeys("codex", {}), ["OPENAI_API_KEY"]);
  assert.deepEqual(workerCredentialKeys("claude", {}), ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(workerCredentialKeys("opencode", {}), ["OPENCODE_API_KEY"]);
  assert.deepEqual(workerCredentialKeys("opencode", { AIDLC_OPENCODE_MODEL: "openai/gpt-5" }), ["OPENAI_API_KEY"]);
  assert.deepEqual(workerCredentialKeys("opencode", { AIDLC_OPENCODE_MODEL: "anthropic/claude" }), ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(workerCredentialKeys("opencode", { AIDLC_OPENCODE_MODEL: "opencode-go/kimi" }), ["OPENCODE_API_KEY"]);
  assert.deepEqual(providerOf("codex").credentialAllowlist, ["OPENAI_API_KEY"]);
  assert.deepEqual(providerOf("claude").credentialAllowlist, ["ANTHROPIC_API_KEY"]);
  assert.deepEqual(providerOf("opencode").credentialAllowlist, ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY"]);
  assert.deepEqual(providerOf("codex").containerEnv(), []);
  assert.deepEqual(providerOf("claude").containerEnv(), []);
  assert.deepEqual(providerOf("opencode").containerEnv(), OPENCODE_XDG);
});

test("model validation and defaults per provider", async () => {
  const { providerOf, requiresModel } = await providersModule();
  assert.ok(providerOf("opencode").modelPattern.test("opencode-go/kimi-k2#high"));
  assert.equal(providerOf("opencode").modelPattern.test("gpt-5"), false);
  assert.match(`x.model ${providerOf("opencode").modelRule}`, /must look like provider\/model\[#variant\]/);
  for (const name of ["codex", "claude"]) {
    assert.ok(providerOf(name).modelPattern.test("gpt-5"));
    assert.equal(providerOf(name).modelPattern.test("has space"), false);
    assert.equal(providerOf(name).modelPattern.test("a".repeat(129)), false);
    assert.match(providerOf(name).modelRule, /non-empty model name/);
    assert.equal(providerOf(name).defaultModel({ [providerOf(name).modelEnv]: "x" }), undefined);
    assert.equal(requiresModel(name), false);
  }
  assert.equal(requiresModel("opencode"), true);
  assert.equal(providerOf("opencode").defaultModel({ AIDLC_OPENCODE_MODEL: " opencode-go/kimi " }), "opencode-go/kimi");
  assert.equal(providerOf("opencode").defaultModel({ AIDLC_OPENCODE_MODEL: "bad" }), undefined);
  assert.equal(providerOf("opencode").defaultModel({}), undefined);
});

test("docker invocation adds the container environment of the provider only", async () => {
  const { workerDockerInvocation } = await dockerModule();
  const dir = mkdtempSync(join(tmpdir(), "aidlc-providers-"));
  try {
    const hostEnv = { PATH: "/bin", OPENCODE_API_KEY: "k", OPENAI_API_KEY: "o" };
    const base = { workspace: dir, image: "trusted:tag", args: ["x"], hostEnv, uid: 1000, gid: 1000 };
    const opencode = workerDockerInvocation({ ...base, command: "opencode", credentialEnv: ["OPENCODE_API_KEY"] });
    const entries = opencode.args.flatMap((arg: string, index: number) => (opencode.args[index - 1] === "--env" ? [arg] : []));
    assert.deepEqual(entries, ["HOME=/home/worker", "OPENCODE_API_KEY", ...OPENCODE_XDG]);
    const codex = workerDockerInvocation({ ...base, command: "codex", credentialEnv: ["OPENAI_API_KEY"] });
    assert.deepEqual(codex.args.filter((_: string, index: number) => codex.args[index - 1] === "--env"), ["HOME=/home/worker", "OPENAI_API_KEY"]);
    assert.throws(() => workerDockerInvocation({ ...base, command: "codex", credentialEnv: ["OPENCODE_API_KEY"] }), /Unsupported/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("job model reaches the provider's own variable", async () => {
  const { jobModelEnv } = await batchModule();
  assert.deepEqual(jobModelEnv({ agent: "codex", model: " m " }, { A: "1" }), { A: "1", AIDLC_CODEX_MODEL: "m" });
  assert.deepEqual(jobModelEnv({ agent: "claude", model: "m" }, {}), { ANTHROPIC_MODEL: "m" });
  assert.deepEqual(jobModelEnv({ agent: "opencode", model: "a/b" }, {}), { AIDLC_OPENCODE_MODEL: "a/b" });
  assert.deepEqual(jobModelEnv({ agent: "codex" }, { A: "1" }), { A: "1" });
});

test("a fourth registered provider works in every generic code path without touching other modules", async () => {
  const { registerProvider, providerOf, envWithModel, hasProvider } = await providersModule();
  const { workerCredentialKeys, workerDockerInvocation } = await dockerModule();
  const { jobModelEnv } = await batchModule();
  const { agentModel } = await envModule();
  assert.equal(hasProvider("fake"), false);
  registerProvider("fake", {
    command: "fake",
    cliVersionArg: "FAKE_CLI_VERSION",
    dockerfile: "Dockerfile.fake",
    modelEnv: "FAKE_MODEL",
    modelPattern: /^fake-\d+$/,
    modelRule: "must look like fake-N",
    defaultModel: (env: any) => env.FAKE_MODEL,
    sharedModel: null,
    credentialKeys: () => ["FAKE_API_KEY"],
    credentialAllowlist: ["OPENAI_API_KEY"],
    deriveCredentials: () => [],
    containerEnv: () => ["FAKE_FLAG=1"]
  });
  assert.deepEqual(envWithModel("fake", { A: "1" }, "fake-1"), { A: "1", FAKE_MODEL: "fake-1" });
  assert.deepEqual(jobModelEnv({ agent: "fake", model: "fake-2" }, {}), { FAKE_MODEL: "fake-2" });
  assert.equal(agentModel({ agentId: "w", provider: "fake", models: { workers: { w: { model: "fake-3" } } } }), "fake-3");
  assert.equal(agentModel({ agentId: "w", provider: "fake", models: {}, env: { FAKE_MODEL: "fake-4" } }), "fake-4");
  assert.deepEqual(workerCredentialKeys("fake", {}), ["FAKE_API_KEY"]);
  const dir = mkdtempSync(join(tmpdir(), "aidlc-providers-"));
  try {
    const call = workerDockerInvocation({
      workspace: dir,
      image: "trusted:tag",
      command: "fake",
      args: ["x"],
      credentialEnv: ["OPENAI_API_KEY"],
      hostEnv: { OPENAI_API_KEY: "o" },
      uid: 1000,
      gid: 1000
    });
    assert.ok(call.args.join(" ").includes("--env FAKE_FLAG=1"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.throws(() => registerProvider("broken", { modelEnv: "X" }), /descriptor field/);
  assert.equal(providerOf("fake").name, "fake");
});
