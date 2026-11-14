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
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { requireLocalAuthority } from "./lib/authority.mjs";
import { isLoopProvider } from "./lib/loop-drivers.mjs";
import { createLoopAuthority } from "./lib/loop-authority.mjs";
import { runLoopDaemon } from "./lib/loop-daemon.mjs";
import { streamLog } from "./lib/loop-stream.mjs";
import * as localSupervisor from "./lib/loop-supervisor-run-local.mjs";
import { buildWorkerImage, defaultWorkerImageTag, recordWorkerImage } from "./lib/loop-worker-image.mjs";
import { formatLeases, runLeases } from "./lib/loop-leases.mjs";
import { migrateAllTaskRuntime } from "./lib/task-runtime-migrate.mjs";
import { formatLoopEnvReport, loadLoopEnv, loopRoster, publicReport } from "./lib/loop-env.mjs";
import { EXIT_CODE, FAIL_FORMAT, fail } from "./lib/cli.mjs";
import { callRemoteTool } from "./lib/remote-state-client.mjs";
import { ENV, ID_PATTERN, LOOP_ACTION, LOOP_MODE, LOOP_RESUME_REMOVED_MESSAGE, MCP_TOOL, PROBLEM_LEVEL, PROVIDER, REQUIREMENT_MAX_BYTES, RUNTIME_MIGRATION_ACTION } from "./lib/constants/index.mjs";

const LOOP_PREFIX = "loop: ";
const rawArgv = process.argv.slice(2);
/** `intake` option flags (the dashboard adds `--derive-model` and `--title`); the
 * remaining tokens keep their positional meaning (`action taskId root mode ...`). */
const parseIntakeOptions = (argv) => {
  const rest = [];
  let deriveModel = false;
  let title;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--derive-model") { deriveModel = true; continue; }
    if (token === "--title") {
      const value = argv[index + 1];
      if (typeof value !== "string") throw new Error("--title requires a value");
      title = value; index += 1; continue;
    }
    if (token.startsWith("--")) throw new Error(`Unknown intake option: ${token}`);
    rest.push(token);
  }
  return { deriveModel, title, rest };
};
let intakeOptions = null;
let positionalArgv = rawArgv;
try {
  intakeOptions = rawArgv[0] === "intake" ? parseIntakeOptions(rawArgv.slice(1)) : null;
  positionalArgv = intakeOptions ? [rawArgv[0], ...intakeOptions.rest] : rawArgv;
} catch (error) {
  fail(error, { format: FAIL_FORMAT.TEXT, prefix: LOOP_PREFIX });
  process.exit(EXIT_CODE.ERROR);
}
const [action, taskArg, rootArg, modeArg, providerArg, tagArg, titleArg] = positionalArgv;
const root = resolve(rootArg || ".");
const ID = ID_PATTERN;
const ACTIONS = [LOOP_ACTION.START, LOOP_ACTION.RESUME, LOOP_ACTION.STATUS, LOOP_ACTION.INTAKE, LOOP_ACTION.TASKS, LOOP_ACTION.TASK, LOOP_ACTION.GATE, LOOP_ACTION.RESUME_TASK, LOOP_ACTION.APPROVE, LOOP_ACTION.FEEDBACK];
const readStdin = async (prompt) => {
  if (stdin.isTTY) { const rl = createInterface({ input: stdin, output: stdout }); try { return await rl.question(prompt); } finally { rl.close(); } }
  const chunks = []; for await (const chunk of stdin) { chunks.push(chunk); if (chunks.reduce((n, c) => n + c.length, 0) > REQUIREMENT_MAX_BYTES) throw new Error("Input exceeds 8192 bytes"); } return Buffer.concat(chunks).toString("utf8");
};
const requireTaskId = () => { if (!ID.test(taskArg ?? "")) throw new Error("Valid task ID required"); return taskArg; };
const print = (value) => console.log(JSON.stringify(value, null, 2));

/** `leases [task-id] [root] [--json] [--clear-stale]`; empty positionals are skipped. */
async function runLeasesAction(argv) {
  const flagSet = new Set(argv.filter((value) => value.startsWith("--")));
  for (const flag of flagSet) if (!["--json", "--clear-stale"].includes(flag)) throw new Error(`Unknown leases option: ${flag}`);
  const [taskValue = "", rootValue = ""] = argv.filter((value) => !value.startsWith("--"));
  if (taskValue && !ID.test(taskValue)) throw new Error("Valid task ID required");
  const leasesRoot = resolve(rootValue || ".");
  let config = null;
  try { config = JSON.parse(readFileSync(join(leasesRoot, ".agents", "config.json"), "utf8")); } catch { config = null; }
  const env = process.env;
  const fleetReader = config?.loop?.mode === LOOP_MODE.FLEET && env[ENV.AIDLC_FLEET_URL] && env[ENV.AIDLC_FLEET_TOKEN] && env[ENV.AIDLC_FLEET_WORKSPACE]
    ? () => callRemoteTool({ url: env[ENV.AIDLC_FLEET_URL], token: env[ENV.AIDLC_FLEET_TOKEN] }, MCP_TOOL.FLEET_GET, { workspace: env[ENV.AIDLC_FLEET_WORKSPACE] })
    : undefined;
  const report = await runLeases({ root: leasesRoot, taskId: taskValue || undefined, clearStale: flagSet.has("--clear-stale"), fleetReader });
  if (config?.loop?.mode === LOOP_MODE.FLEET && !fleetReader) report.fleet = { revision: null, entries: [], error: "lead credential not set (AIDLC_FLEET_URL, AIDLC_FLEET_TOKEN, AIDLC_FLEET_WORKSPACE); fleet leases not shown" };
  if (flagSet.has("--json")) print(report);
  else console.log(formatLeases(report));
}

/** `migrate-data [root] [--dry-run] [--json]`: move pre-runtime per-task files under `runtime/`. */
function runMigrateDataAction(argv) {
  const flagSet = new Set(argv.filter((value) => value.startsWith("--")));
  for (const flag of flagSet) if (!["--json", "--dry-run"].includes(flag)) throw new Error(`Unknown migrate-data option: ${flag}`);
  const [rootValue = ""] = argv.filter((value) => !value.startsWith("--"));
  const migrateRoot = resolve(rootValue || ".");
  const result = migrateAllTaskRuntime(migrateRoot, { dryRun: flagSet.has("--dry-run") });
  if (flagSet.has("--json")) { print({ schemaVersion: 1, root: migrateRoot, ...result }); return; }
  const verb = result.dryRun ? "would move" : "moved";
  if (!result.entries.length) { console.log(`Nothing to migrate: every task runtime file is already under .agents/data/tasks/<id>/runtime/ (${migrateRoot})`); return; }
  for (const entry of result.entries) console.log(`${entry.action === RUNTIME_MIGRATION_ACTION.SKIPPED ? "skipped" : verb}: ${entry.from} -> ${entry.to}${entry.reason ? ` (${entry.reason})` : ""}`);
  console.log(`${result.dryRun ? "Would move" : "Moved"} ${result.entries.filter((entry) => entry.action !== RUNTIME_MIGRATION_ACTION.SKIPPED).length} file(s), skipped ${result.skipped}.`);
}

/** `env [root] [--json]`: the local daemon environment report (no secret values). */
function runEnvAction(argv) {
  const flagSet = new Set(argv.filter((value) => value.startsWith("--")));
  for (const flag of flagSet) if (flag !== "--json") throw new Error(`Unknown env option: ${flag}`);
  const [rootValue = ""] = argv.filter((value) => !value.startsWith("--"));
  const envRoot = resolve(rootValue || ".");
  let config = null;
  try { config = JSON.parse(readFileSync(join(envRoot, ".agents", "config.json"), "utf8")); } catch { config = null; }
  const report = publicReport(loadLoopEnv({ root: envRoot, config }));
  if (flagSet.has("--json")) print(report); else console.log(formatLoopEnvReport(report));
  if (!report.ok) process.exitCode = EXIT_CODE.ERROR;
}

try {
  if (action === LOOP_ACTION.ENV) {
    runEnvAction(process.argv.slice(3));
  } else if (action === LOOP_ACTION.LEASES) {
    await runLeasesAction(process.argv.slice(3));
  } else if (action === LOOP_ACTION.MIGRATE_DATA) {
    runMigrateDataAction(process.argv.slice(3));
  } else if (action === LOOP_ACTION.WORKER_IMAGE) {
    // Build (or rebuild) a worker image without requiring loop configuration.
    const provider = providerArg || PROVIDER.OPENCODE;
    if (!isLoopProvider(provider)) throw new Error("Expected --provider codex, claude, or opencode");
    const image = tagArg || defaultWorkerImageTag(provider);
    buildWorkerImage({ root, provider, image });
    recordWorkerImage({ root, provider, image });
    console.log(`Built worker image: ${image}`);
    console.log("Recorded worker image; the loop supervisor will use it automatically.");
  } else {
    if (!ACTIONS.includes(action)) throw new Error("Expected loop start, status, intake, env, leases, migrate-data, or worker-image");
    const config = JSON.parse(readFileSync(join(root, ".agents", "config.json"), "utf8"));
    const mode = modeArg || config.loop?.mode || LOOP_MODE.OFF;
    if (![LOOP_MODE.LOCAL, LOOP_MODE.FLEET].includes(mode)) throw new Error("Loop mode is off; configure an enabled loop mode first");
    if (mode !== config.loop?.mode) throw new Error("Requested mode does not match configured authority");
    const { lead: agent, workers, problems: rosterProblems } = loopRoster(config);
    if (rosterProblems.length) throw new Error(`Loop requires a configured lead and worker providers: ${rosterProblems.join("; ")}`);
    if (!isLoopProvider(agent) || !Object.keys(workers).length) throw new Error("Loop requires a configured lead and worker providers");
    if (action === LOOP_ACTION.RESUME) throw new Error(LOOP_RESUME_REMOVED_MESSAGE);
    if (mode === LOOP_MODE.LOCAL) requireLocalAuthority();
    if (mode === LOOP_MODE.LOCAL && action === LOOP_ACTION.START) {
      // Zero-config start: shell > AIDLC env file > values derived from the providers' own config.
      const loaded = loadLoopEnv({ root, config });
      for (const problem of loaded.problems) process.stderr.write(`loop: ${problem.level === PROBLEM_LEVEL.ERROR ? PROBLEM_LEVEL.ERROR : PROBLEM_LEVEL.WARNING}: ${problem.message}\n`);
      if (!loaded.ok) throw new Error("environment is incomplete; fix the errors above (check with: aidlc-kit loop env)");
      Object.assign(process.env, loaded.applied);
    }
    if (mode === LOOP_MODE.LOCAL && action === LOOP_ACTION.INTAKE && intakeOptions?.deriveModel) {
      // The optional model-derived title needs the configured lead model; load the
      // env file like `start` does. Problems never block intake — the slugify fallback applies.
      Object.assign(process.env, loadLoopEnv({ root, config }).applied);
    }
    if (mode === LOOP_MODE.LOCAL && action === LOOP_ACTION.STATUS) {
      const supervisor = await localSupervisor.createIsolatedLocalSupervisor({ root, taskId: requireTaskId(), agent, workers, workerImages: config.loop?.workerImage, onEvent: streamLog });
      print(await supervisor.status());
    } else {
      const authority = await createLoopAuthority({ root, config });
      if (action === LOOP_ACTION.START) {
        // Two-stage shutdown: 1st signal stops after the current turn, 2nd cancels
        // the in-flight agent turn, 3rd exits immediately. Runs end as `stopped`
        // (tasks are not paused) and resume on the next daemon start.
        const stop = new AbortController(), cancel = new AbortController();
        let received = 0;
        const onSignal = () => {
          received += 1;
          if (received === 1) { process.stderr.write("\nloop: stopping after the current turn — send the signal again (Ctrl-C) to cancel it\n"); stop.abort(); }
          else if (received === 2) { process.stderr.write("\nloop: cancelling the in-flight turn — send the signal again to exit immediately\n"); cancel.abort(); }
          else process.exit(EXIT_CODE.INTERRUPTED);
        };
        for (const name of ["SIGINT", "SIGTERM"]) process.on(name, onSignal);
        if (typeof authority.preflight === "function") await authority.preflight();
        print(await runLoopDaemon({ root, authority, pollMs: config.loop?.pollMs, signal: stop.signal, cancelSignal: cancel.signal, onEvent: streamLog }));
      } else if (action === LOOP_ACTION.INTAKE) {
        print(await authority.intake({ requirement: await readStdin("Requirement: "), taskId: taskArg || undefined, title: intakeOptions.title || titleArg || undefined, deriveModel: intakeOptions.deriveModel }));
      } else if (action === LOOP_ACTION.RESUME_TASK) {
        print(await authority.resumeTask(requireTaskId()));
      } else if (mode !== LOOP_MODE.FLEET) {
        throw new Error(`loop ${action} is a fleet dashboard action; local dashboards read canonical local state directly`);
      } else if (action === LOOP_ACTION.STATUS) {
        const taskId = requireTaskId();
        const snapshot = await authority.getTask(taskId);
        print({ taskId, authority: "fleet", task: snapshot.task, nextAction: snapshot.nextAction, checkpoint: await authority.repository.readGateCheckpoint({ taskId }) });
      } else if (action === LOOP_ACTION.TASKS) {
        print({ ok: true, authority: "fleet", tasks: await authority.listTasks() });
      } else if (action === LOOP_ACTION.TASK) {
        print({ ok: true, authority: "fleet", ...(await authority.getTask(requireTaskId())) });
      } else if (action === LOOP_ACTION.GATE) {
        print({ ok: true, authority: "fleet", ...(await authority.gate(requireTaskId())) });
      } else if (action === LOOP_ACTION.APPROVE) {
        const taskId = requireTaskId();
        print(await authority.approve({ taskId, source: (await readStdin("Approval source: ")).trim(), reviewerToken: process.env[ENV.AIDLC_FLEET_REVIEWER_TOKEN] }));
      } else if (action === LOOP_ACTION.FEEDBACK) {
        // Human guidance that keeps the task at its current gate; no reviewer credential is involved.
        const taskId = requireTaskId();
        let input; try { input = JSON.parse(await readStdin("Feedback JSON: ")); } catch { throw new Error("Feedback must be a JSON object { reason, source }"); }
        const reason = typeof input?.reason === "string" ? input.reason.trim() : "", source = typeof input?.source === "string" ? input.source.trim() : "";
        if (!input || typeof input !== "object" || Array.isArray(input) || !reason || !source) throw new Error("Feedback must be a JSON object { reason, source } with non-empty strings");
        print(await authority.feedback({ taskId, reason, source }));
      }
    }
  }
} catch (error) { fail(error, { format: FAIL_FORMAT.TEXT, prefix: LOOP_PREFIX }); }
