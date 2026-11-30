#!/usr/bin/env node
import { assertKnownOptions, COMMAND, flags, INIT_FLAGS, rootArg, UNINSTALL_FLAGS, UPGRADE_FLAGS, usage } from "./cli/argv.js";
import type { CommandName } from "./cli/argv.js";
import type { planInit } from "./installer.js";
import { PLAN_ACTION } from "./model.js";
import type { InitOptions } from "./model.js";
import { packageVersion } from "./workflow.js";

/* Kept in this file: test/unit/cli.test.ts pins these prompt sources (and the upgrade boundary strings below) to src/cli.ts; the shared interactive flows live in ./cli/prompt.ts. */
const prompts = async () => import("@inquirer/prompts");

/* Each command imports its implementation modules when it runs, so `version` and `help` never load the installer, upgrade, loop or UI code. */
const installerModule = async () => import("./installer.js");
const upgradeModule = async () => import("./upgrade.js");
const promptModule = async () => import("./cli/prompt.js");
const optionsModule = async () => import("./cli/options.js");
const loopLauncherModule = async () => import("./cli/loop-launcher.js");
const commandsModule = async () => import("./cli/commands.js");

/* --- Agent selection and plan preview -------------------------------------- */

const chooseAgents = async (options: InitOptions): Promise<InitOptions> => {
  const { detectedAgents, selectAgents } = await installerModule();
  const { interactive } = await promptModule();
  const selected = selectAgents(options);
  if (selected.length) return { ...options, agents: selected };
  const detected = detectedAgents(options.root);
  if (detected.length === 1) return { ...options, agents: detected };
  if (!interactive()) throw new Error(`Unable to select an agent automatically. Use --agent <name> or --all. Detected: ${detected.join(", ") || "none"}`);
  const { checkbox } = await prompts();
  const { resolvedAdapters } = await import("./adapters.js");
  const choices = resolvedAdapters();
  const agents = await checkbox({
    message: "Select one or more agents",
    choices: choices.map((adapter) => ({
      name: `${adapter.displayName}${detected.includes(adapter.id) ? " (detected)" : ""}`,
      value: adapter.id
    })),
    required: true
  });
  return { ...options, agents };
};

const preview = async (operation: string, plan: ReturnType<typeof planInit>, verbose: boolean): Promise<void> => {
  const { formatPlan } = await installerModule();
  console.log(`◆ ${operation} preview — changes have NOT been applied`);
  console.log(formatPlan(plan, { verbose }));
};

/* --- Command handlers that consume the pinned prompts above ----------------- */

const runInit = async (args: string[]): Promise<void> => {
  assertKnownOptions(args, INIT_FLAGS);
  const { applyPlan, planInit } = await installerModule();
  const { applyUpgrade } = await upgradeModule();
  const { initOptions } = await optionsModule();
  const { recordInstallerCli } = await loopLauncherModule();
  const { chooseLoop, confirmPlan } = await promptModule();
  const options = { ...await chooseAgents(initOptions(args)), loop: await chooseLoop(args, false) };
  const plan = planInit(options);
  await preview("INIT", plan, flags(args).has("--verbose"));
  if (plan.some((item) => item.action === PLAN_ACTION.CONFLICT)) throw new Error("No files were written because the plan contains conflicts.");
  if (!await confirmPlan(options, "Apply", true)) return;
  if (plan.some((item) => item.action === PLAN_ACTION.MIGRATE || item.action === PLAN_ACTION.DELETE)) {
    const result = applyUpgrade(options.root, plan);
    console.log(`Installed local AI-DLC workflow assets and migrated legacy data. Backup: ${result.backup}; changed: ${result.changed}`);
  } else {
    applyPlan(options.root, plan);
    console.log("Installed local AI-DLC workflow assets.");
  }
  recordInstallerCli(options.root);
};

const runUninstall = async (args: string[]): Promise<void> => {
  assertKnownOptions(args, UNINSTALL_FLAGS);
  const { applyPlan, planUninstall } = await installerModule();
  const { initOptions } = await optionsModule();
  const { confirmPlan } = await promptModule();
  const options = initOptions(args);
  const plan = planUninstall(options.root);
  await preview("UNINSTALL", plan, flags(args).has("--verbose"));
  if (!await confirmPlan(options, "Remove", false)) return;
  applyPlan(options.root, plan);
  console.log("Removed eligible managed assets; project config and state were preserved.");
};

const runUpgrade = async (args: string[]): Promise<void> => {
  assertKnownOptions(args, UPGRADE_FLAGS);
  if (flags(args).has("--yes") || flags(args).has("--force")) throw new Error("upgrade does not support --yes or --force; apply requires a human interactive TTY confirmation");
  const { readManifest } = await installerModule();
  const { applyUpgrade, planUpgrade } = await upgradeModule();
  const { recordInstallerCli } = await loopLauncherModule();
  const { chooseLoop, confirmYesNo, interactive } = await promptModule();
  const root = rootArg(args);
  const plan = planUpgrade(root, await chooseLoop(args, true));
  await preview("UPGRADE", plan, flags(args).has("--verbose"));
  if (plan.some((item) => item.action === PLAN_ACTION.CONFLICT)) throw new Error("Upgrade contains conflicts; no files were written.");
  if (flags(args).has("--dry-run")) return;
  if (!interactive()) throw new Error("Upgrade apply requires an interactive TTY. AI and non-interactive processes must not apply upgrades.");
  const installed = readManifest(root);
  const from = installed ? installed.packageVersion : "legacy install";
  if (!await confirmYesNo({ message: `Upgrade AI-DLC ${from} → ${packageVersion()}?`, default: false })) return;
  const result = applyUpgrade(root, plan);
  console.log(`Upgrade complete. Backup: ${result.backup}; changed: ${result.changed}`);
  recordInstallerCli(root);
};

/* --- Command loaders and entry ---------------------------------------------- */

type CommandHandler = (args: string[]) => void | Promise<void>;
type CommandLoader = () => Promise<CommandHandler>;
const runHelp = (): void => console.log(usage);
const runVersion = (): void => console.log(packageVersion());

/** One lazy loader per command of the command table in ./cli/argv.ts; the key type makes a missing or extra command a compile error. */
const LOADERS: Record<CommandName, CommandLoader> = {
  [COMMAND.INIT]: async () => runInit,
  [COMMAND.UPGRADE]: async () => runUpgrade,
  [COMMAND.UNINSTALL]: async () => runUninstall,
  [COMMAND.STATUS]: async () => (await commandsModule()).runStatus,
  [COMMAND.DOCTOR]: async () => (await commandsModule()).runDoctor,
  [COMMAND.LOOP]: async () => (await commandsModule()).runLoopCommand,
  [COMMAND.UI]: async () => (await commandsModule()).runUi,
  [COMMAND.MCP]: async () => (await commandsModule()).runMcp,
  [COMMAND.PROFILE]: async () => (await commandsModule()).runProfile,
  [COMMAND.VERSION]: async () => runVersion,
  [COMMAND.HELP]: async () => runHelp,
};

const main = async (): Promise<void> => {
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) return void console.log(packageVersion());
  if (argv.includes("--help")) return void console.log(usage);
  const [command = COMMAND.HELP, ...args] = argv;
  const loader = Object.hasOwn(LOADERS, command) ? LOADERS[command as CommandName] : undefined;
  if (!loader) throw new Error(`Unknown command: ${command}`);
  return void await (await loader())(args);
};

main().catch((error: unknown) => { console.error(`aidlc-kit: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
