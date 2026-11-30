/**
 * Command handlers for loop, MCP setup, status, doctor, and profile validate.
 * Interactive prompting stays in ./prompt.ts and is invoked from here after
 * argv parsing.
 */
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_ACTION, DIAGNOSTIC_LEVEL, ENV, LOOP_ACTION, LOOP_RESUME_REMOVED_MESSAGE, PROBLEM_LEVEL } from "../model.js";
import type { McpSetupOptions } from "../mcp-setup.js";
import { ARG_POLICY, argSpec, parseArgs, type ParsedArgs } from "./argv.js";

/* Each handler imports the modules it needs when it runs, so one command never loads another command's code. */
const installerModule = async () => import("../installer.js");
const mcpSetupModule = async () => import("../mcp-setup.js");
const profilesModule = async () => import("../profiles.js");
const uiOptionsModule = async () => import("../ui/options.js");
const loopLauncherModule = async () => import("./loop-launcher.js");
const promptModule = async () => import("./prompt.js");

/** `loop leases [--task-id ID] [--root PATH] [--json] [--clear-stale]` and
 * `loop migrate-data [--root PATH] [--json] [--dry-run]`: forwarded to
 * loop-entry.mjs as `<action> [task-id] <root> [switches]`. */
const LOOP_COMMAND_ACTIONS: readonly string[] = [
  LOOP_ACTION.UP, LOOP_ACTION.DOWN, LOOP_ACTION.STOP, LOOP_ACTION.ENV, LOOP_ACTION.START, LOOP_ACTION.STATUS,
  LOOP_ACTION.INTAKE, LOOP_ACTION.LEASES, LOOP_ACTION.MIGRATE_DATA, LOOP_ACTION.WORKER_IMAGE,
];

/** "Expected loop a, b, or c", derived from the action list. */
const loopActionsMessage = (): string => `Expected loop ${LOOP_COMMAND_ACTIONS.slice(0, -1).join(", ")}, or ${LOOP_COMMAND_ACTIONS.at(-1)}`;

const LOOP_LEASES_SPEC = argSpec({ values: ["--task-id", "--root"], switches: ["--json", "--clear-stale"] });
const LOOP_MIGRATE_SPEC = argSpec({ values: ["--root"], switches: ["--json", "--dry-run"] });
const LOOP_FORWARD_SPEC = argSpec({ values: ["--task-id", "--title", "--root", "--mode", "--provider", "--tag", "--loop-env"] });

const loopDiagnosticArgs = (action: typeof LOOP_ACTION.LEASES | typeof LOOP_ACTION.MIGRATE_DATA, args: string[]): { root: string; argv: string[] } => {
  const { values, switches } = parseArgs(args, action === LOOP_ACTION.LEASES ? LOOP_LEASES_SPEC : LOOP_MIGRATE_SPEC, ARG_POLICY.loopForward);
  const root = resolve(values.get("--root") ?? ".");
  return { root, argv: action === LOOP_ACTION.LEASES ? [LOOP_ACTION.LEASES, values.get("--task-id") ?? "", root, ...switches] : [LOOP_ACTION.MIGRATE_DATA, root, ...switches] };
};

export const runLoopCommand = async (args: string[]): Promise<void> => {
  const action = args[0] ?? "";
  if (action === LOOP_ACTION.RESUME) throw new Error(LOOP_RESUME_REMOVED_MESSAGE);
  if (!LOOP_COMMAND_ACTIONS.includes(action)) throw new Error(loopActionsMessage());
  if (action === LOOP_ACTION.UP) return (await loopLauncherModule()).loopUp(args.slice(1));
  if (action === LOOP_ACTION.DOWN) return (await loopLauncherModule()).loopDown(args.slice(1));
  if (action === LOOP_ACTION.STOP) return (await loopLauncherModule()).loopStop(args.slice(1));
  if (action === LOOP_ACTION.ENV) return (await loopLauncherModule()).loopEnv(args.slice(1));
  if (action === LOOP_ACTION.STATUS && !args.includes("--task-id")) return (await loopLauncherModule()).loopOverview(args.slice(1));
  if (action === LOOP_ACTION.LEASES || action === LOOP_ACTION.MIGRATE_DATA) {
    const { root, argv } = loopDiagnosticArgs(action, args.slice(1));
    const child = spawn(process.execPath, [join(root, ".agents", "aidlc", "scripts", "loop-entry.mjs"), ...argv], { stdio: "inherit" });
    const code = await new Promise<number | null>((resolveExit, rejectExit) => { child.once("error", rejectExit); child.once("exit", (exitCode) => resolveExit(exitCode)); });
    if (code !== 0) process.exitCode = code ?? 1;
    return;
  }
  const { values: parsed } = parseArgs(args.slice(1), LOOP_FORWARD_SPEC, ARG_POLICY.loopForward);
  const root = resolve(parsed.get("--root") ?? ".");
  const script = join(root, ".agents", "aidlc", "scripts", "loop-entry.mjs");
  const child = spawn(process.execPath, [script, action, parsed.get("--task-id") ?? "", root, parsed.get("--mode") ?? "", parsed.get("--provider") ?? "", parsed.get("--tag") ?? "", parsed.get("--title") ?? ""], { stdio: "inherit", env: { ...process.env, ...(parsed.has("--loop-env") ? { [ENV.AIDLC_ENV_FILE]: resolve(parsed.get("--loop-env") ?? "") } : {}) } });
  // Stay alive while the child runs so its own staged shutdown (stop after the
  // current turn → cancel the turn → exit) stays reachable. A terminal Ctrl-C
  // already reaches the child through the process group, so SIGINT is only
  // swallowed here (forwarding it would count twice); SIGTERM sent to this
  // wrapper alone (e.g. `kill <pid>`) is forwarded instead of orphaning the child.
  const onInterrupt = (): void => {};
  const onTerminate = (): void => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); };
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("exit", (exitCode, exitSignal) => resolveExit({ code: exitCode, signal: exitSignal }));
    });
    if (code !== 0) process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
};

const UI_SPEC = argSpec({ values: ["--port", "--host", "--reviewer-token-file"], switches: ["--open"] });

export const runUi = async (args: string[]): Promise<void> => {
  const parsed = parseArgs(args, UI_SPEC, ARG_POLICY.legacy);
  const reviewerTokenFile = parsed.values.get("--reviewer-token-file");
  const { resolveUiSettings } = await uiOptionsModule();
  const { serveDashboard } = await loopLauncherModule();
  const settings = resolveUiSettings({ port: parsed.values.get("--port"), host: parsed.values.get("--host") });
  await serveDashboard({
    root: resolve(parsed.positionals[0] ?? "."), host: settings.host, port: settings.port, allowedOrigins: settings.allowedOrigins, open: parsed.switches.has("--open"),
    ...(reviewerTokenFile ? { reviewerTokenFile } : {}),
  });
};

const MCP_SPEC = argSpec({
  values: ["--storage", "--deployment", "--bind", "--workspace", "--poll-ms", "--token-env", "--providers"],
  switches: ["--dry-run", "--yes", "--enable"],
});

const mcpSetupOptions = async (parsed: ParsedArgs): Promise<McpSetupOptions> => {
  const { mcpSetupSelections } = await promptModule();
  const selected = await mcpSetupSelections(parsed);
  return { root: parsed.positionals[0] ?? ".", template: join(fileURLToPath(new URL("../../services/aidlc-coordination", import.meta.url))), dryRun: parsed.switches.has("--dry-run"), deployment: selected.deployment!, storage: selected.storage!, bind: selected.bind!, workspace: selected.workspace!, pollMs: selected.pollMs!, tokenEnv: selected.tokenEnv!, providers: selected.providers!, enable: parsed.switches.has("--enable") };
};

export const runMcpSetup = async (args: string[]): Promise<void> => {
  const parsed = parseArgs(args.slice(1), MCP_SPEC, ARG_POLICY.legacy);
  const options = await mcpSetupOptions(parsed);
  const { applyMcpSetup, planMcpSetup } = await mcpSetupModule();
  const { confirmPlan } = await promptModule();
  const plan = planMcpSetup(options);
  console.log(`◆ MCP SETUP preview — ${options.dryRun ? "no files will be written" : "review before applying"}`);
  console.log(JSON.stringify(plan, null, 2));
  if (options.dryRun) return;
  if (!await confirmPlan({ dryRun: options.dryRun, yes: parsed.switches.has("--yes") }, "Apply MCP setup", true)) return;
  applyMcpSetup(options);
  console.log(`MCP setup written to ${plan.target}. MCP remains ${options.enable ? "enabled" : "disabled"}; start Docker explicitly with docker compose --env-file .env -f ${join(plan.target, "compose.yaml")} up -d.`);
};

export const runMcp = async (args: string[]): Promise<void> => { if (args[0] !== CLI_ACTION.SETUP) throw new Error("Unknown command: mcp"); return runMcpSetup(args); };

const STATUS_SPEC = argSpec({ switches: ["--json"] });
const DOCTOR_SPEC = argSpec({ switches: ["--strict", "--json"] });
const PROFILE_VALIDATE_SPEC = argSpec({});

export const runStatus = async (args: string[]): Promise<void> => {
  const { status, statusData } = await installerModule();
  const parsed = parseArgs(args, STATUS_SPEC, ARG_POLICY.legacy);
  const root = parsed.positionals[0] ?? ".";
  if (parsed.switches.has("--json")) console.log(JSON.stringify(statusData(root)));
  else console.log(status(root));
};

export const runDoctor = async (args: string[]): Promise<void> => {
  const { doctor, doctorData } = await installerModule();
  const parsed = parseArgs(args, DOCTOR_SPEC, ARG_POLICY.legacy);
  const root = parsed.positionals[0] ?? ".";
  const strict = parsed.switches.has("--strict");
  if (parsed.switches.has("--json")) {
    const data = doctorData(root, strict);
    console.log(JSON.stringify(data));
    if (data.level === PROBLEM_LEVEL.ERROR) process.exitCode = 1;
  } else {
    const result = doctor(root, strict);
    console.log(result);
    if (result.startsWith(`${DIAGNOSTIC_LEVEL.ERROR}:`)) process.exitCode = 1;
  }
};

export const runProfileValidate = async (args: string[]): Promise<void> => {
  const { loadProjectConfig, resolveProfiles } = await profilesModule();
  const root = parseArgs(args.slice(1), PROFILE_VALIDATE_SPEC, ARG_POLICY.legacy).positionals[0] ?? ".";
  const config = loadProjectConfig(root);
  const profiles = resolveProfiles(root, config.extends);
  console.log(`OK: ${profiles.map((item) => item.id).join(" → ")}`);
};

export const runProfile = async (args: string[]): Promise<void> => { if (args[0] !== CLI_ACTION.VALIDATE) throw new Error("Unknown command: profile"); return runProfileValidate(args); };
