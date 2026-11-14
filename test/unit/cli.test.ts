import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const source = readFileSync(resolve("src/cli.ts"), "utf8");

test("CLI loads Inquirer checkbox prompts only for interactive terminals while retaining non-interactive flag guidance", () => {
  assert.match(source, /const prompts = async \(\) => import\("@inquirer\/prompts"\)/);
  assert.match(source, /message: "Select one or more agents"/);
  assert.match(source, /required: true/);
  assert.match(source, /Use --agent <name> or --all/);
  assert.match(source, /◆ \$\{operation\} preview/);
});

test("CLI preserves the human-only upgrade boundary", () => {
  assert.match(source, /upgrade does not support --yes or --force/);
  assert.match(source, /Upgrade apply requires an interactive TTY/);
  assert.match(source, /Upgrade AI-DLC \$\{from\} → \$\{packageVersion\(\)\}\?/);
});

test("CLI confirmations use a Yes/No selection UI with a clearly labelled default", () => {
  const promptSource = readFileSync(resolve("src/cli/prompt.ts"), "utf8");
  assert.match(promptSource, /const confirmYesNo = async/);
  assert.match(promptSource, /name: label\("Yes", true\)/);
  assert.match(promptSource, /name: label\("No", false\)/);
  assert.match(promptSource, /\$\{name\} \(default\)/);
});

test("loop facade fails closed on missing worker config or authority mismatch before reading a requirement", async () => {
  const { mkdtempSync, rmSync, existsSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { planInit, applyPlan } = await import("../../src/installer.js");
  const root = mkdtempSync(join(tmpdir(), "aidlc-loop-cli-"));
  try {
    applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false, loop: { mode: "local", lead: { provider: "codex" }, workers: {} } }));
    const cli = resolve("dist/src/cli.js");
    const result = spawnSync(process.execPath, [cli, "loop", "start", "--root", root, "--task-id", "example"], { input: "sensitive requirement", encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /worker providers/);
    assert.doesNotMatch(result.stderr + result.stdout, /sensitive requirement/);
    assert.equal(existsSync(join(root, ".agents/data/tasks/example")), false);
    const fleet = spawnSync(process.execPath, [cli, "loop", "start", "--root", root, "--mode", "fleet"], { input: "", encoding: "utf8" });
    assert.notEqual(fleet.status, 0);
    assert.match(fleet.stderr, /does not match configured authority/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI --version prints packageVersion and exits 0", async () => {
  const { packageVersion } = await import("../../src/workflow.js");
  const cli = resolve("dist/src/cli.js");
  const result = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), packageVersion());
  const result2 = spawnSync(process.execPath, [cli, "version"], { encoding: "utf8" });
  assert.equal(result2.status, 0);
  assert.equal(result2.stdout.trim(), packageVersion());
});

test("CLI rejects a missing value for a value flag", () => {
  const cli = resolve("dist/src/cli.js");
  const result = spawnSync(process.execPath, [cli, "init", "--agent"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /requires a value/);
});

test("CLI rejects an unknown option", () => {
  const cli = resolve("dist/src/cli.js");
  const result = spawnSync(process.execPath, [cli, "status", "--foo"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /Unknown option/);
});

test("CLI usage has no --token-file (the dashboard has no session token); ui keeps --reviewer-token-file", () => {
  const cli = resolve("dist/src/cli.js");
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.doesNotMatch(help.stdout, /--token-file/);
  assert.match(help.stdout, /aidlc-kit ui \[path\] \[--port 4173\] \[--host 127\.0\.0\.1\] \[--open\] \[--reviewer-token-file PATH\]/);
  assert.doesNotMatch(help.stdout, /loop up .*--token-file/);
  const removed = spawnSync(process.execPath, [cli, "ui", "--token-file", "/tmp/never-read"], { encoding: "utf8" });
  assert.notEqual(removed.status, 0);
  assert.match(removed.stderr + removed.stdout, /Unknown option: --token-file/);
  const loop = spawnSync(process.execPath, [cli, "loop", "up", "--token-file", "/tmp/never-read"], { encoding: "utf8" });
  assert.notEqual(loop.status, 0);
  assert.match(loop.stderr + loop.stdout, /Unknown loop option: --token-file/);
});

test("CLI status --json emits parseable JSON with the expected fields", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "aidlc-status-json-"));
  try {
    const cli = resolve("dist/src/cli.js");
    const result = spawnSync(process.execPath, [cli, "status", root, "--json"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    const data = JSON.parse(result.stdout);
    assert.equal(typeof data.workflow, "string");
    assert.equal(typeof data.installedVersion, "string");
    assert.equal(typeof data.schema, "string");
    assert.ok(Array.isArray(data.detectedAgents));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("CLI doctor --json emits parseable JSON with level, message, and strict", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "aidlc-doctor-json-"));
  try {
    const cli = resolve("dist/src/cli.js");
    const result = spawnSync(process.execPath, [cli, "doctor", root, "--json"], { encoding: "utf8" });
    const data = JSON.parse(result.stdout);
    assert.ok(["ok", "warn", "error"].includes(data.level));
    assert.equal(typeof data.message, "string");
    assert.equal(typeof data.strict, "boolean");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("rootArg no longer drops positionals that look like command names", async () => {
  const { rootArg } = await import("../../src/cli/argv.js");
  assert.equal(rootArg(["status"]), "status");
  assert.equal(rootArg(["init"]), "init");
  assert.equal(rootArg([]), ".");
  assert.equal(rootArg(["--agent", "codex", "proj"]), "proj");
  assert.equal(rootArg(["--json"], "fallback"), "fallback");
});

test("a path after a stripped subcommand resolves as the root, and its absence falls back to the current directory", async () => {
  const { rootArg } = await import("../../src/cli/argv.js");
  assert.equal(rootArg(["validate"].slice(1)), ".");
  assert.equal(rootArg(["validate", "some/dir"].slice(1)), "some/dir");
  assert.equal(rootArg(["setup", "--dry-run"].slice(1)), ".");
  assert.equal(rootArg(["setup", "some/dir", "--dry-run"].slice(1)), "some/dir");
});

test("loop resume is rejected with the removal message before any spawning, and unknown actions keep their message", async () => {
  const { runLoopCommand } = await import("../../src/cli/commands.js");
  const { LOOP_RESUME_REMOVED_MESSAGE } = await import("../../src/model.js");
  const previous = process.cwd();
  const empty = mkdtempSync(join(tmpdir(), "aidlc-loop-resume-"));
  try {
    process.chdir(empty);
    await assert.rejects(runLoopCommand(["resume"]), (error: Error) => error.message === LOOP_RESUME_REMOVED_MESSAGE);
    await assert.rejects(runLoopCommand(["bogus"]), { message: "Expected loop up, down, stop, env, start, status, intake, leases, migrate-data, or worker-image" });
  } finally {
    process.chdir(previous);
    rmSync(empty, { recursive: true, force: true });
  }
});

test("loop wrappers state the Node major version required by package.json engines", () => {
  const engines = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { engines: { node: string } }).engines.node;
  const major = /(\d+)/.exec(engines)?.[1];
  assert.ok(major, "engines.node has a major version");
  for (const wrapper of ["loop.sh", "loop.cmd"]) {
    const text = readFileSync(resolve("assets/aidlc/scripts", wrapper), "utf8");
    assert.ok(text.includes(`Node.js ${major} or newer is required`), `${wrapper} states Node.js ${major}`);
    assert.ok(!text.includes("20.17"), `${wrapper} has no stale 20.17`);
  }
});
