import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { COMMAND, COMMANDS, usage } from "../../src/cli/argv.js";

const cli = resolve("dist/src/cli.js");

/** The help text exactly as the hand-written string produced it before it was generated from the command table. */
const ORIGINAL_USAGE = [
  "Usage:",
  "  npx @felixdotgo/aidlc-kit init [path] [--agent <name[,name]> | --all] [--loop-mode off|local|fleet] [--loop-lead codex|claude|opencode] [--loop-workers <id=provider,...>] [--yes] [--dry-run] [--force] [--verbose]",
  "  npx @felixdotgo/aidlc-kit upgrade [path] [--loop-mode off|local|fleet] [--loop-lead codex|claude|opencode] [--loop-workers <id=provider,...>] [--dry-run] [--verbose]",
  "  npx @felixdotgo/aidlc-kit uninstall [path] [--yes] [--dry-run] [--verbose]",
  "  npx @felixdotgo/aidlc-kit status [path] [--json]",
  "  npx @felixdotgo/aidlc-kit doctor [path] [--strict] [--json]",
  "  npx @felixdotgo/aidlc-kit profile validate [path]",
  "  npx @felixdotgo/aidlc-kit loop up [--root PATH] [--loop-env PATH] [--port 4173] [--host 127.0.0.1] [--open] [--no-ui]",
  "  npx @felixdotgo/aidlc-kit loop down|stop [--root PATH] [--now]",
  "  npx @felixdotgo/aidlc-kit loop env [--root PATH] [--loop-env PATH] [--json]",
  "  npx @felixdotgo/aidlc-kit loop status [--root PATH] [--json]          (daemon, dashboard, environment)",
  "  npx @felixdotgo/aidlc-kit loop start|status|intake [--task-id ID] [--title TITLE] [--root PATH] [--mode local|fleet] [--loop-env PATH]",
  "  npx @felixdotgo/aidlc-kit loop worker-image [--provider codex|claude|opencode] [--tag TAG] [--root PATH]",
  "  npx @felixdotgo/aidlc-kit loop leases [--task-id ID] [--root PATH] [--json] [--clear-stale]",
  "  npx @felixdotgo/aidlc-kit loop migrate-data [--root PATH] [--json] [--dry-run]   (move pre-runtime per-task loop files under .agents/data/tasks/<id>/runtime/)",
  "  npx @felixdotgo/aidlc-kit ui [path] [--port 4173] [--host 127.0.0.1] [--open] [--reviewer-token-file PATH]",
  "  npx @felixdotgo/aidlc-kit mcp setup [path] [--dry-run] [--yes] [--storage sqlite|postgres] [--deployment docker|remote] [--bind localhost|network] [--workspace <id>] [--poll-ms <n>] [--token-env <name>] [--providers <p,...>] [--enable]",
  "  npx @felixdotgo/aidlc-kit version",
  "  Global options: --help, --version, -v",
].join("\n");

/** Modules a command-less run such as `version` must not load: the installer, upgrade, loop and UI code. */
const HEAVY_MODULES = ["/installer.js", "/upgrade.js", "/cli/commands.js", "/cli/loop-launcher.js", "/cli/prompt.js", "/ui/", "/mcp-setup.js"];
const RESOLVE_TRACE_PREFIX = "RESOLVED ";
const TRACE_HOOK = encodeURIComponent(
  `import { registerHooks } from "node:module"; registerHooks({ resolve(specifier, context, next) { const result = next(specifier, context); process.stderr.write("${RESOLVE_TRACE_PREFIX}" + result.url + "\\n"); return result; } });`
);

const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
const resolvedModules = (...args: string[]): string[] =>
  spawnSync(process.execPath, ["--import", `data:text/javascript,${TRACE_HOOK}`, cli, ...args], { encoding: "utf8" }).stderr
    .split("\n").filter((line) => line.startsWith(RESOLVE_TRACE_PREFIX)).map((line) => line.slice(RESOLVE_TRACE_PREFIX.length));

test("usage generated from the command table equals the original hand-written text byte for byte", () => {
  assert.equal(usage, ORIGINAL_USAGE);
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.equal(help.stdout, `${ORIGINAL_USAGE}\n`);
  assert.equal(run(COMMAND.HELP).stdout, `${ORIGINAL_USAGE}\n`);
});

test("every command of the table appears in the usage, and every command with usage lines starts its lines with its name", () => {
  for (const command of COMMANDS) {
    if (command.name !== COMMAND.HELP) assert.ok(usage.includes(`aidlc-kit ${command.name}`), `${command.name} missing from usage`);
    for (const line of command.usage) assert.ok(line.startsWith(command.name), `${line} does not start with ${command.name}`);
  }
  assert.equal(new Set(COMMANDS.map((command) => command.name)).size, COMMANDS.length);
});

test("an unknown command fails with the same message and exit code as before", () => {
  const result = run("bogus");
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "aidlc-kit: Unknown command: bogus\n");
  const loop = run("loop", "bogus");
  assert.equal(loop.status, 1);
  assert.equal(loop.stderr, "aidlc-kit: Expected loop up, down, stop, env, start, status, intake, leases, migrate-data, or worker-image\n");
});

test("version and help do not load the installer, upgrade, loop or UI modules (measured with a resolve hook in a child process)", () => {
  for (const args of [["version"], ["help"], ["--version"], ["--help"]]) {
    const modules = resolvedModules(...args);
    assert.ok(modules.some((url) => url.endsWith("/src/cli.js")), "the hook must observe the entry module");
    const heavy = modules.filter((url) => HEAVY_MODULES.some((suffix) => url.includes(`/dist/src${suffix}`)));
    assert.deepEqual(heavy, [], `${args.join(" ")} loaded ${heavy.join(", ")}`);
  }
});

test("a command loads its implementation module only when it runs", () => {
  const modules = resolvedModules("profile");
  assert.ok(modules.some((url) => url.endsWith("/dist/src/cli/commands.js")));
  assert.ok(!modules.some((url) => url.endsWith("/dist/src/upgrade.js")));
  assert.ok(!modules.some((url) => url.includes("/dist/src/ui/")));
});
