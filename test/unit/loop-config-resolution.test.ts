import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { applyPlan, planInit } from "../../src/installer.js";

const lib = resolve("dist/assets/.agents/aidlc/scripts/lib");
const loadImage = async (): Promise<any> => import(join(lib, "loop-worker-image.mjs"));
const loadEnv = async (): Promise<any> => import(join(lib, "loop-env.mjs"));
const IMAGE_ENV = "AIDLC_WORKER_DOCKER_IMAGE";

function project(dockerfile = "FROM scratch\n") {
  const root = mkdtempSync(join(tmpdir(), "aidlc-lcfg-"));
  const dockerDir = join(root, ".agents", "aidlc", "docker");
  mkdirSync(dockerDir, { recursive: true });
  writeFileSync(join(dockerDir, "Dockerfile.codex"), dockerfile);
  return { root, dockerDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("resolveWorkerImage: explicit > environment > config.json > derived default", async () => {
  const { resolveWorkerImage } = await loadEnv();
  const workerImages = { codex: "cfg:1" };
  const env = { [IMAGE_ENV]: "env:1" };
  assert.deepEqual(resolveWorkerImage({ provider: "codex", env, workerImages, explicit: "x:1" }), { image: "x:1", source: "explicit" });
  assert.deepEqual(resolveWorkerImage({ provider: "codex", env, workerImages }), { image: "env:1", source: "shell" });
  assert.deepEqual(resolveWorkerImage({ provider: "codex", env, envSources: { [IMAGE_ENV]: "file" }, workerImages }), { image: "env:1", source: "file" });
  assert.deepEqual(resolveWorkerImage({ provider: "codex", env: {}, workerImages }), { image: "cfg:1", source: "config" });
  const derived = resolveWorkerImage({ provider: "claude", env: {}, workerImages });
  assert.equal(derived.source, "derived");
  assert.match(derived.image, /^aidlc-worker-claude:[0-9a-f]{12}$/);
});

test("loop.limits.maxTotalTokens is optional in the JS config validation: absent or valid accepted, invalid rejected", async () => {
  const { createLoopAuthority } = await import(join(lib, "loop-authority.mjs")) as any;
  const root = mkdtempSync(join(tmpdir(), "aidlc-lcfg-budget-"));
  try {
    applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false }));
    const roster = { lead: { provider: "codex" }, workers: { w: { provider: "codex" } } };
    const authority = (limits?: unknown) => createLoopAuthority({ root, config: { loop: { mode: "local", ...roster, ...(limits === undefined ? {} : { limits }) } } });
    assert.equal((await authority()).mode, "local");
    assert.equal((await authority({ maxTurns: 5 })).mode, "local");
    assert.equal((await authority({ maxTotalTokens: 2000000 })).mode, "local");
    for (const maxTotalTokens of [0, -5, 1.5, 1e13, "many"]) {
      await assert.rejects(() => authority({ maxTotalTokens }), /maxTotalTokens must be an integer from 1 to 1000000000000/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resolveWorktreesRoot: explicit > environment > temp directory", async () => {
  const { resolveWorktreesRoot } = await loadEnv();
  assert.equal(resolveWorktreesRoot({ explicit: "/a/b", env: { AIDLC_LOCAL_WORKTREES_ROOT: "/c" } }), resolve("/a/b"));
  assert.equal(resolveWorktreesRoot({ env: { AIDLC_LOCAL_WORKTREES_ROOT: "/c" } }), resolve("/c"));
  assert.equal(resolveWorktreesRoot({ env: {} }), join(tmpdir(), "aidlc-local-worktrees"));
});

test("defaultWorkerImageTag is content-addressed over the Dockerfile and the effective build args", async (t) => {
  const { defaultWorkerImageTag } = await loadImage();
  const box = project("FROM scratch\n");
  t.after(box.cleanup);
  const base = defaultWorkerImageTag("codex", { root: box.root, env: {} });
  assert.match(base, /^aidlc-worker-codex:[0-9a-f]{12}$/);
  assert.equal(defaultWorkerImageTag("codex", { root: box.root, env: {} }), base);
  writeFileSync(join(box.dockerDir, "Dockerfile.codex"), "FROM scratch\nRUN true\n");
  const changed = defaultWorkerImageTag("codex", { root: box.root, env: {} });
  assert.notEqual(changed, base);
  const pinned = defaultWorkerImageTag("codex", { root: box.root, env: { AIDLC_WORKER_CLI_VERSION: "1.2.3" } });
  assert.notEqual(pinned, changed);
  const nodePinned = defaultWorkerImageTag("codex", { root: box.root, env: { AIDLC_WORKER_NODE_IMAGE: "node:24.1-slim" } });
  assert.notEqual(nodePinned, changed);
  assert.notEqual(nodePinned, pinned);
});

test("workerBuildArgs maps pins to the provider's ARGs and rejects anything that is not an image reference or version", async () => {
  const { workerBuildArgs } = await loadImage();
  assert.deepEqual(workerBuildArgs("codex", {}), []);
  assert.deepEqual(workerBuildArgs("codex", { AIDLC_WORKER_NODE_IMAGE: "node:24-slim", AIDLC_WORKER_CLI_VERSION: "1.2.3" }), [["NODE_IMAGE", "node:24-slim"], ["CODEX_CLI_VERSION", "1.2.3"]]);
  assert.deepEqual(workerBuildArgs("claude", { AIDLC_WORKER_CLI_VERSION: "latest" }), [["CLAUDE_CLI_VERSION", "latest"]]);
  assert.deepEqual(workerBuildArgs("opencode", { AIDLC_WORKER_CLI_VERSION: "2.0.0-beta.1" }), [["OPENCODE_CLI_VERSION", "2.0.0-beta.1"]]);
  for (const bad of ["node 24", "node;rm -rf /", "node$(x)", "a|b", "a&b", "`x`", "-flag", "a\nb"]) {
    assert.throws(() => workerBuildArgs("codex", { AIDLC_WORKER_NODE_IMAGE: bad }), /AIDLC_WORKER_NODE_IMAGE/, bad);
  }
  for (const bad of ["1.2 3", "1;2", "$(x)", "1|2", "^1.2", "1=2", "-x", "latest\nx"]) {
    assert.throws(() => workerBuildArgs("codex", { AIDLC_WORKER_CLI_VERSION: bad }), /AIDLC_WORKER_CLI_VERSION/, bad);
  }
});

test("buildWorkerImage passes pins as --build-arg argv elements; ensureWorkerImage rebuilds only when the tag is missing", async (t) => {
  const { buildWorkerImage, ensureWorkerImage } = await loadImage();
  const box = project();
  t.after(box.cleanup);
  const calls: string[][] = [];
  const present = new Set<string>();
  const exec = (command: string, args: string[]) => {
    assert.equal(command, "docker");
    calls.push(args);
    if (args[0] === "image") {
      if (!present.has(args[args.length - 1]!)) throw new Error("no such image");
      return "";
    }
    present.add(args[args.indexOf("-t") + 1]!);
    return "";
  };
  const env = { PATH: "/usr/bin", AIDLC_WORKER_NODE_IMAGE: "node:24-slim", AIDLC_WORKER_CLI_VERSION: "1.2.3" };
  buildWorkerImage({ root: box.root, provider: "codex", image: "img:1", env, exec });
  const build = calls[0]!;
  assert.deepEqual(build.slice(build.indexOf("--build-arg") - 0, build.indexOf("--build-arg") + 4), ["--build-arg", "NODE_IMAGE=node:24-slim", "--build-arg", "CODEX_CLI_VERSION=1.2.3"]);
  assert.throws(() => buildWorkerImage({ root: box.root, provider: "codex", image: "img:2", env: { AIDLC_WORKER_CLI_VERSION: "1 2" }, exec }), /AIDLC_WORKER_CLI_VERSION/);
  calls.length = 0;
  const tag = "img:content";
  assert.equal(ensureWorkerImage({ root: box.root, provider: "codex", image: tag, env: {}, exec }), tag);
  assert.equal(calls.filter((args) => args[0] === "build").length, 1);
  assert.equal(ensureWorkerImage({ root: box.root, provider: "codex", image: tag, env: {}, exec }), tag);
  assert.equal(calls.filter((args) => args[0] === "build").length, 1, "an existing content tag is reused");
});

test("recordWorkerImage writes config.json atomically (2-space JSON, trailing newline) and skips an unchanged value", async (t) => {
  const { recordWorkerImage } = await loadImage();
  const box = project();
  t.after(box.cleanup);
  const configPath = join(box.root, ".agents", "config.json");
  writeFileSync(configPath, `${JSON.stringify({ loop: { mode: "local" } }, null, 2)}\n`);
  recordWorkerImage({ root: box.root, provider: "codex", image: "img:1" });
  const text = readFileSync(configPath, "utf8");
  assert.equal(text, `${JSON.stringify({ loop: { mode: "local", workerImage: { codex: "img:1" } } }, null, 2)}\n`);
  assert.deepEqual(readdirSync(join(box.root, ".agents")).filter((name) => name.includes(".tmp-")), []);
  const old = new Date(2020, 0, 1);
  utimesSync(configPath, old, old);
  recordWorkerImage({ root: box.root, provider: "codex", image: "img:1" });
  assert.equal(statSync(configPath).mtimeMs, old.getTime(), "unchanged value must not rewrite the file");
  recordWorkerImage({ root: box.root, provider: "codex", image: "img:2" });
  assert.equal(JSON.parse(readFileSync(configPath, "utf8")).loop.workerImage.codex, "img:2");
});

const localConfig = { loop: { mode: "local", lead: { provider: "codex" }, workers: { w: { provider: "codex" } } } };
const baseEnv = { PATH: "", OPENAI_API_KEY: "x" };

function envBox() {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-lenv-"));
  const root = join(dir, "project");
  mkdirSync(join(root, ".agents"), { recursive: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  return { root, home: join(dir, "home"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("loop env: an unsupported platform or missing docker is an error when local workers are configured", async (t) => {
  const { loadLoopEnv } = await loadEnv();
  const box = envBox();
  t.after(box.cleanup);
  const run = (platform: string, docker: boolean, config: any = localConfig) =>
    loadLoopEnv({ root: box.root, home: box.home, config, env: baseEnv, commandExists: () => docker, platform });
  const linux = run("linux", true);
  assert.equal(linux.problems.some((problem: any) => problem.level === "error"), false);
  for (const platform of ["darwin", "win32"]) {
    const report = run(platform, true);
    assert.equal(report.ok, false);
    assert.ok(report.problems.some((problem: any) => problem.level === "error" && problem.message.includes(platform) && /fleet mode or a Linux host/.test(problem.message)));
  }
  const noDocker = run("linux", false);
  assert.equal(noDocker.ok, false);
  assert.ok(noDocker.problems.some((problem: any) => problem.level === "error" && /docker was not found/.test(problem.message)));
  const noWorkers = run("linux", false, { loop: { mode: "local", lead: { provider: "codex" } } });
  assert.ok(noWorkers.problems.some((problem: any) => problem.level === "warning" && /docker was not found/.test(problem.message)));
  const fleet = run("darwin", false, { loop: { ...localConfig.loop, mode: "fleet" } });
  assert.equal(fleet.problems.some((problem: any) => /not supported on|docker was not found/.test(problem.message)), false);
});

test("loop env reports which source won the worker image", async (t) => {
  const { loadLoopEnv, formatLoopEnvReport } = await loadEnv();
  const box = envBox();
  t.after(box.cleanup);
  const withConfig = { loop: { ...localConfig.loop, workerImage: { codex: "cfg:1" } } };
  const row = (report: any) => report.entries.find((entry: any) => entry.key === "image.codex");
  const common = { root: box.root, home: box.home, commandExists: () => true, platform: "linux" };
  const fromConfig = loadLoopEnv({ ...common, config: withConfig, env: baseEnv });
  assert.deepEqual([row(fromConfig).value, row(fromConfig).source], ["cfg:1", "config"]);
  const fromShell = loadLoopEnv({ ...common, config: withConfig, env: { ...baseEnv, [IMAGE_ENV]: "env:1" } });
  assert.deepEqual([row(fromShell).value, row(fromShell).source], ["env:1", "shell"]);
  writeFileSync(join(box.root, ".agents", "loop.env"), `${IMAGE_ENV}=file:1\n`);
  const fromFile = loadLoopEnv({ ...common, config: withConfig, env: baseEnv });
  assert.deepEqual([row(fromFile).value, row(fromFile).source], ["file:1", "file"]);
  rmSync(join(box.root, ".agents", "loop.env"));
  const derived = loadLoopEnv({ ...common, config: localConfig, env: baseEnv });
  assert.equal(row(derived).source, "derived");
  assert.match(formatLoopEnvReport(derived), /image\.codex .*aidlc-worker-codex:[0-9a-f]{12}.*\[derived\]/);
});
