#!/usr/bin/env node
/**
 * Loop entry point shared by `aidlc-kit loop`, the web dashboard, and operators.
 *
 *   start         start the singleton loop daemon for the configured mode (local or fleet)
 *   intake        create a loop-owned task from a stdin requirement (≤ 8192 bytes) without running it
 *   status        print the canonical task, loop record/checkpoint, and next action
 *   worker-image  build and record a provider worker image
 *   env           report the daemon environment: providers, env file, each variable's
 *                 source (shell/file/derived) and missing values; secrets are never
 *                 printed. `env [root] [--json]`; exits 1 when the daemon could not start.
 *   leases        list loop leases, locks and claims: who holds what, until when,
 *                 what it blocks, and how to clear it. Works with any loop mode.
 *                 `leases [task-id] [root] [--json] [--clear-stale]`; --clear-stale
 *                 removes only stale/old-corrupt lease, lock and guard files.
 *   migrate-data  move per-task runtime files of older versions (loop assignments,
 *                 events, run records, intake) under .agents/data/tasks/<id>/runtime/.
 *                 `migrate-data [root] [--dry-run] [--json]`; idempotent, never
 *                 overwrites or deletes (the daemon also runs it at start).
 * Dashboard JSON actions (fleet authority; local dashboards read local state in-process):
 *   tasks | task <id> | gate <id> | resume-task <id> | approve <id> (source on stdin,
 *   reviewer credential only from AIDLC_FLEET_REVIEWER_TOKEN of this process) |
 *   feedback <id> (JSON `{ reason, source }` on stdin; keeps the task at its gate
 *   and never needs the reviewer credential)
 *
 * Positional arguments: [action, taskId, root, mode, provider, tag, title].
 * `intake` also accepts `--derive-model` (model-derived title/id, fallback on any
 * failure) and `--title <title>` (overrides the derived title) after the action.
 * Gate approval for local tasks stays on the trusted terminal (`loop-gate.mjs`).
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { requireLocalAuthority } from "./lib/authority.mjs";
import { isLoopProvider, LOOP_PROVIDER_LIST } from "./lib/loop-drivers.mjs";
import { createDockerRunner } from "./lib/loop-container.mjs";
import { CONTAINER_PREFIX, PROJECT_LABEL_KEY, projectLabelValue } from "./lib/loop-local-docker.mjs";
import { createLoopAuthority } from "./lib/loop-authority.mjs";
import { runLoopDaemon } from "./lib/loop-daemon.mjs";
import { streamLog } from "./lib/loop-stream.mjs";
import { buildWorkerImageAsync, defaultWorkerImageTag, recordWorkerImage } from "./lib/loop-worker-image.mjs";
import { formatLeases, runLeases } from "./lib/loop-leases.mjs";
import { migrateAllTaskRuntime, migrateTaskRuntimeBeforeRead } from "./lib/task-runtime-migrate.mjs";
import { formatLoopEnvReport, loadLoopEnv, loopRoster, publicReport } from "./lib/loop-env.mjs";
import { EXIT_CODE, FAIL_FORMAT, fail } from "./lib/cli.mjs";
import { callRemoteTool } from "./lib/remote-state-client.mjs";
import { resolveMcpTimeoutMs } from "./lib/mcp-client.mjs";
import {
  ENV,
  ID_PATTERN,
  LOOP_ACTION,
  LOOP_MODE,
  LOOP_RESUME_REMOVED_MESSAGE,
  MCP_TOOL,
  PROVIDER,
  REQUIREMENT_MAX_BYTES,
  RUNTIME_MIGRATION_ACTION,
} from "./lib/constants/index.mjs";

const LOOP_PREFIX = "loop: ";
const FLAG_JSON = "--json";
const FLAG_CLEAR_STALE = "--clear-stale";
const FLAG_DRY_RUN = "--dry-run";
const FLAG_DERIVE_MODEL = "--derive-model";
const FLAG_TITLE = "--title";
const FLAG_PREFIX = "--";
/** Arguments after `loop-entry.mjs <action>` for the actions that parse their own switches. */
const ACTION_ARGV_OFFSET = 3;
const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"];
/** Sent when the terminal closes; it used to end the agent too, which now runs in its own process group. */
const HANGUP_SIGNAL = "SIGHUP";
/** The third shutdown signal must not hang: every cleanup command is bounded by this. */
const FORCE_EXIT_COMMAND_TIMEOUT_MS = 3000;
const WINDOWS_PLATFORM = "win32";
const PROCESS_TABLE_COLUMNS = 3;
const KILL_SIGNAL = "SIGKILL";
const DOCKER_REMOVE_ARGS = ["rm", "-f"];
const FLEET_LEASES_MISSING_CREDENTIAL = "lead credential not set (AIDLC_FLEET_URL, AIDLC_FLEET_TOKEN, AIDLC_FLEET_WORKSPACE); fleet leases not shown";
const FEEDBACK_SHAPE_MESSAGE = "Feedback must be a JSON object { reason, source }";
const rawArgv = process.argv.slice(2);

/** `intake` option flags (the dashboard adds `--derive-model` and `--title`); the
 * remaining tokens keep their positional meaning (`action taskId root mode ...`). */
const parseIntakeOptions = (argv) => {
  const rest = [];
  let deriveModel = false;
  let title;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === FLAG_DERIVE_MODEL) {
      deriveModel = true;
      continue;
    }
    if (token === FLAG_TITLE) {
      const value = argv[index + 1];
      if (typeof value !== "string") throw new Error("--title requires a value");
      title = value;
      index += 1;
      continue;
    }
    if (token.startsWith(FLAG_PREFIX)) throw new Error(`Unknown intake option: ${token}`);
    rest.push(token);
  }
  return { deriveModel, title, rest };
};
let intakeOptions = null;
let positionalArgv = rawArgv;
try {
  intakeOptions = rawArgv[0] === LOOP_ACTION.INTAKE ? parseIntakeOptions(rawArgv.slice(1)) : null;
  positionalArgv = intakeOptions ? [rawArgv[0], ...intakeOptions.rest] : rawArgv;
} catch (error) {
  fail(error, { format: FAIL_FORMAT.TEXT, prefix: LOOP_PREFIX });
  process.exit(EXIT_CODE.ERROR);
}
const [action, taskArg, rootArg, modeArg, providerArg, tagArg, titleArg] = positionalArgv;
const root = resolve(rootArg || ".");

const readStdin = async (prompt) => {
  if (stdin.isTTY) {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      return await rl.question(prompt);
    } finally {
      rl.close();
    }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of stdin) {
    chunks.push(chunk);
    size = chunks.reduce((total, part) => total + part.length, 0);
    if (size > REQUIREMENT_MAX_BYTES) throw new Error("Input exceeds 8192 bytes");
  }
  return Buffer.concat(chunks).toString("utf8");
};
const requireTaskId = () => {
  if (!ID_PATTERN.test(taskArg ?? "")) throw new Error("Valid task ID required");
  return taskArg;
};
const print = (value) => console.log(JSON.stringify(value, null, 2));

/**
 * The one reader of `.agents/config.json` under `projectRoot`. With `optional`, a missing or unreadable
 * file yields null; otherwise the read or parse error propagates.
 */
function readLoopConfig(projectRoot, { optional = false } = {}) {
  try {
    return JSON.parse(readFileSync(join(projectRoot, ".agents", "config.json"), "utf8"));
  } catch (error) {
    if (optional) return null;
    throw error;
  }
}

/** Split `argv` into its `--` switches and positionals, rejecting a switch outside `allowed`. */
function parseSwitches(argv, allowed, label) {
  const flagSet = new Set(argv.filter((value) => value.startsWith(FLAG_PREFIX)));
  for (const flag of flagSet) {
    if (!allowed.includes(flag)) throw new Error(`Unknown ${label} option: ${flag}`);
  }
  return { flagSet, positionals: argv.filter((value) => !value.startsWith(FLAG_PREFIX)) };
}

/** `leases [task-id] [root] [--json] [--clear-stale]`; empty positionals are skipped. */
async function runLeasesAction(argv) {
  const { flagSet, positionals } = parseSwitches(argv, [FLAG_JSON, FLAG_CLEAR_STALE], "leases");
  const [taskValue = "", rootValue = ""] = positionals;
  if (taskValue && !ID_PATTERN.test(taskValue)) throw new Error("Valid task ID required");
  const leasesRoot = resolve(rootValue || ".");
  const config = readLoopConfig(leasesRoot, { optional: true });
  const env = process.env;
  const fleetMode = config?.loop?.mode === LOOP_MODE.FLEET;
  const fleetReader = fleetMode && env[ENV.AIDLC_FLEET_URL] && env[ENV.AIDLC_FLEET_TOKEN] && env[ENV.AIDLC_FLEET_WORKSPACE]
    ? () => callRemoteTool(
      { url: env[ENV.AIDLC_FLEET_URL], token: env[ENV.AIDLC_FLEET_TOKEN], timeoutMs: resolveMcpTimeoutMs(env) },
      MCP_TOOL.FLEET_GET,
      { workspace: env[ENV.AIDLC_FLEET_WORKSPACE] },
    )
    : undefined;
  const report = await runLeases({ root: leasesRoot, taskId: taskValue || undefined, clearStale: flagSet.has(FLAG_CLEAR_STALE), fleetReader });
  if (fleetMode && !fleetReader) report.fleet = { revision: null, entries: [], error: FLEET_LEASES_MISSING_CREDENTIAL };
  if (flagSet.has(FLAG_JSON)) print(report);
  else console.log(formatLeases(report));
}

/** `migrate-data [root] [--dry-run] [--json]`: move pre-runtime per-task files under `runtime/`. */
function runMigrateDataAction(argv) {
  const { flagSet, positionals } = parseSwitches(argv, [FLAG_JSON, FLAG_DRY_RUN], LOOP_ACTION.MIGRATE_DATA);
  const [rootValue = ""] = positionals;
  const migrateRoot = resolve(rootValue || ".");
  const result = migrateAllTaskRuntime(migrateRoot, { dryRun: flagSet.has(FLAG_DRY_RUN) });
  if (flagSet.has(FLAG_JSON)) {
    print({ schemaVersion: 1, root: migrateRoot, ...result });
    return;
  }
  const verb = result.dryRun ? "would move" : "moved";
  if (!result.entries.length) {
    console.log(`Nothing to migrate: every task runtime file is already under .agents/data/tasks/<id>/runtime/ (${migrateRoot})`);
    return;
  }
  for (const entry of result.entries) {
    const label = entry.action === RUNTIME_MIGRATION_ACTION.SKIPPED ? "skipped" : verb;
    console.log(`${label}: ${entry.from} -> ${entry.to}${entry.reason ? ` (${entry.reason})` : ""}`);
  }
  const moved = result.entries.filter((entry) => entry.action !== RUNTIME_MIGRATION_ACTION.SKIPPED).length;
  console.log(`${result.dryRun ? "Would move" : "Moved"} ${moved} file(s), skipped ${result.skipped}.`);
}

/** `env [root] [--json]`: the local daemon environment report (no secret values). */
function runEnvAction(argv) {
  const { flagSet, positionals } = parseSwitches(argv, [FLAG_JSON], "env");
  const [rootValue = ""] = positionals;
  const envRoot = resolve(rootValue || ".");
  const config = readLoopConfig(envRoot, { optional: true });
  const report = publicReport(loadLoopEnv({ root: envRoot, config }));
  if (flagSet.has(FLAG_JSON)) print(report);
  else console.log(formatLoopEnvReport(report));
  if (!report.ok) process.exitCode = EXIT_CODE.ERROR;
}

/** `worker-image`: build (or rebuild) a worker image without requiring loop configuration. */
async function runWorkerImageAction() {
  const provider = providerArg || PROVIDER.OPENCODE;
  if (!isLoopProvider(provider)) throw new Error(`Expected --provider ${LOOP_PROVIDER_LIST}`);
  const image = tagArg || defaultWorkerImageTag(provider);
  await buildWorkerImageAsync({ root, provider, image });
  recordWorkerImage({ root, provider, image });
  console.log(`Built worker image: ${image}`);
  console.log("Recorded worker image; the loop supervisor will use it automatically.");
}

/** Actions that need no loop configuration: each receives the arguments after the action. */
const STANDALONE_ACTIONS = Object.freeze({
  [LOOP_ACTION.ENV]: (argv) => runEnvAction(argv),
  [LOOP_ACTION.LEASES]: (argv) => runLeasesAction(argv),
  [LOOP_ACTION.MIGRATE_DATA]: (argv) => runMigrateDataAction(argv),
  [LOOP_ACTION.WORKER_IMAGE]: () => runWorkerImageAction(),
});

// --- Configured actions: each receives `ctx = { config, authority() }` --------------------------------------------

/**
 * Two-stage shutdown: 1st signal stops after the current turn, 2nd cancels the in-flight agent turn,
 * 3rd exits immediately. Runs end as `stopped` (tasks are not paused) and resume on the next daemon start.
 */
/**
 * Last-resort cleanup before the immediate exit: each agent CLI runs in its own process group (the group leader is a direct
 * child of this daemon), so the exit alone would leave it and its descendants running. Kills the group of every direct
 * child that leads one (other direct children are killed alone) and force-removes this project's worker containers.
 * Every step is bounded and best effort; nothing here may throw or hang the exit.
 * Not covered: a descendant that left its process group, and containers of other projects.
 */
function killChildProcessGroups() {
  if (process.platform === WINDOWS_PLATFORM) return;
  try {
    const table = execFileSync("ps", ["-eo", "pid=,ppid=,pgid="], { encoding: "utf8", timeout: FORCE_EXIT_COMMAND_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
    for (const line of table.split("\n")) {
      const columns = line.trim().split(/\s+/).map(Number);
      if (columns.length !== PROCESS_TABLE_COLUMNS) continue;
      const [pid, parent, group] = columns;
      if (parent !== process.pid) continue;
      try { process.kill(group === pid ? -pid : pid, KILL_SIGNAL); } catch { /* already gone */ }
    }
  } catch { /* no ps, or it timed out: nothing more can be done */ }
}

function removeWorkerContainers() {
  try {
    const docker = createDockerRunner({ hostPath: process.env[ENV.PATH], timeoutMs: FORCE_EXIT_COMMAND_TIMEOUT_MS });
    const filter = `label=${PROJECT_LABEL_KEY}=${projectLabelValue(root)}`;
    const rows = docker(["ps", "-a", "--filter", filter, "--format", "{{.Names}}"], { capture: true }).split("\n");
    for (const name of rows.map((row) => row.trim()).filter((row) => row.startsWith(CONTAINER_PREFIX) && ID_PATTERN.test(row))) {
      try { docker([...DOCKER_REMOVE_ARGS, name]); } catch { /* keep removing the others */ }
    }
  } catch { /* no docker, or it timed out */ }
}

function installShutdownHandlers() {
  const stop = new AbortController();
  const cancel = new AbortController();
  let received = 0;
  const onSignal = () => {
    received += 1;
    if (received === 1) {
      process.stderr.write("\nloop: stopping after the current turn — send the signal again (Ctrl-C) to cancel it\n");
      stop.abort();
    } else if (received === 2) {
      process.stderr.write("\nloop: cancelling the in-flight turn — send the signal again to exit immediately\n");
      cancel.abort();
    } else {
      killChildProcessGroups();
      removeWorkerContainers();
      process.exit(EXIT_CODE.INTERRUPTED);
    }
  };
  for (const name of SHUTDOWN_SIGNALS) process.on(name, onSignal);
  // A closed terminal ended the daemon and its agent together; keep that by taking the children down before exiting.
  if (process.platform !== WINDOWS_PLATFORM) {
    process.on(HANGUP_SIGNAL, () => {
      killChildProcessGroups();
      removeWorkerContainers();
      process.exit(EXIT_CODE.INTERRUPTED);
    });
  }
  return { stop: stop.signal, cancel: cancel.signal };
}

async function startAction(ctx) {
  const authority = await ctx.authority();
  await authority.prepare();
  const signals = installShutdownHandlers();
  print(await runLoopDaemon({ root, authority, pollMs: ctx.config.loop?.pollMs, signal: signals.stop, cancelSignal: signals.cancel, onEvent: streamLog }));
}

/** Outside `start`, a terminal signal used to end the agent together with this process; keep that now the agent has its own group. */
function endChildrenOnTerminalSignal() {
  if (process.platform === WINDOWS_PLATFORM) return;
  for (const name of [...SHUTDOWN_SIGNALS, HANGUP_SIGNAL]) {
    process.on(name, () => {
      killChildProcessGroups();
      process.exit(EXIT_CODE.INTERRUPTED);
    });
  }
}

async function intakeAction(ctx) {
  endChildrenOnTerminalSignal();
  const authority = await ctx.authority();
  const requirement = await readStdin("Requirement: ");
  const title = intakeOptions.title || titleArg || undefined;
  print(await authority.intake({ requirement, taskId: taskArg || undefined, title, deriveModel: intakeOptions.deriveModel }));
}

async function resumeTaskAction(ctx) {
  const authority = await ctx.authority();
  print(await authority.resumeTask(requireTaskId()));
}

/** Wrap a dashboard action: the authority is created first, then authorities without a ReviewPort are refused. */
const reviewAction = (action, handler) => async (ctx) => {
  const authority = await ctx.authority();
  if (!authority.review) throw new Error(`loop ${action} is a fleet dashboard action; local dashboards read canonical local state directly`);
  await handler(authority.review, authority);
};

async function statusAction(ctx) {
  const authority = await ctx.authority({ deferValidation: true });
  const taskId = requireTaskId();
  if (authority.mode === LOOP_MODE.LOCAL) migrateTaskRuntimeBeforeRead(root, taskId);
  print(await authority.status(taskId, { onEvent: streamLog }));
}

/** Human guidance that keeps the task at its current gate; no reviewer credential is involved. */
async function reviewFeedback(review) {
  const taskId = requireTaskId();
  let input;
  try {
    input = JSON.parse(await readStdin("Feedback JSON: "));
  } catch {
    throw new Error(FEEDBACK_SHAPE_MESSAGE);
  }
  const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
  const source = typeof input?.source === "string" ? input.source.trim() : "";
  if (!input || typeof input !== "object" || Array.isArray(input) || !reason || !source) throw new Error(`${FEEDBACK_SHAPE_MESSAGE} with non-empty strings`);
  print(await review.feedback({ taskId, reason, source }));
}

async function reviewApprove(review) {
  const taskId = requireTaskId();
  const source = (await readStdin("Approval source: ")).trim();
  print(await review.approve({ taskId, source, reviewerToken: process.env[ENV.AIDLC_FLEET_REVIEWER_TOKEN] }));
}

const rejectResume = () => {
  throw new Error(LOOP_RESUME_REMOVED_MESSAGE);
};

/** Actions that run against the configured loop mode, keyed by action name. */
const CONFIGURED_ACTIONS = Object.freeze({
  [LOOP_ACTION.START]: startAction,
  [LOOP_ACTION.RESUME]: rejectResume,
  [LOOP_ACTION.STATUS]: statusAction,
  [LOOP_ACTION.INTAKE]: intakeAction,
  [LOOP_ACTION.RESUME_TASK]: resumeTaskAction,
  [LOOP_ACTION.TASKS]: reviewAction(LOOP_ACTION.TASKS, async (review, authority) => {
    print({ ok: true, authority: authority.mode, tasks: await review.listTasks() });
  }),
  [LOOP_ACTION.TASK]: reviewAction(LOOP_ACTION.TASK, async (review, authority) => {
    print({ ok: true, authority: authority.mode, ...(await review.getTask(requireTaskId())) });
  }),
  [LOOP_ACTION.GATE]: reviewAction(LOOP_ACTION.GATE, async (review, authority) => {
    print({ ok: true, authority: authority.mode, ...(await review.gate(requireTaskId())) });
  }),
  [LOOP_ACTION.APPROVE]: reviewAction(LOOP_ACTION.APPROVE, reviewApprove),
  [LOOP_ACTION.FEEDBACK]: reviewAction(LOOP_ACTION.FEEDBACK, reviewFeedback),
});

/** Read the configuration and require an enabled, matching mode and a configured roster; returns the action context. */
function prepareConfigured() {
  const config = readLoopConfig(root);
  const mode = modeArg || config.loop?.mode || LOOP_MODE.OFF;
  if (![LOOP_MODE.LOCAL, LOOP_MODE.FLEET].includes(mode)) throw new Error("Loop mode is off; configure an enabled loop mode first");
  if (mode !== config.loop?.mode) throw new Error("Requested mode does not match configured authority");
  const { lead: agent, workers, problems: rosterProblems } = loopRoster(config);
  if (rosterProblems.length) throw new Error(`Loop requires a configured lead and worker providers: ${rosterProblems.join("; ")}`);
  if (!isLoopProvider(agent) || !Object.keys(workers).length) throw new Error("Loop requires a configured lead and worker providers");
  if (action === LOOP_ACTION.RESUME) rejectResume();
  if (mode === LOOP_MODE.LOCAL) requireLocalAuthority();
  let authority;
  return { config, authority: async (options) => (authority ??= await createLoopAuthority({ root, config, ...options })) };
}

try {
  if (Object.hasOwn(STANDALONE_ACTIONS, action)) {
    await STANDALONE_ACTIONS[action](process.argv.slice(ACTION_ARGV_OFFSET));
  } else {
    if (!Object.hasOwn(CONFIGURED_ACTIONS, action)) throw new Error("Expected loop start, status, intake, env, leases, migrate-data, or worker-image");
    await CONFIGURED_ACTIONS[action](prepareConfigured());
  }
} catch (error) {
  fail(error, { format: FAIL_FORMAT.TEXT, prefix: LOOP_PREFIX });
}
