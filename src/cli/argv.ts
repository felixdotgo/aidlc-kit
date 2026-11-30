/**
 * Pure argv layer: usage text, value/flag parsing, and per-command option
 * allowlists. No prompting, no side effects.
 */
import { DATABASE_BACKENDS, DEFAULT_UI_PORT, LOOP_MODES, LOOP_PROVIDERS } from "../model.js";

/** Every command name the CLI dispatches. */
export const COMMAND = {
  INIT: "init",
  UPGRADE: "upgrade",
  UNINSTALL: "uninstall",
  STATUS: "status",
  DOCTOR: "doctor",
  PROFILE: "profile",
  LOOP: "loop",
  UI: "ui",
  MCP: "mcp",
  VERSION: "version",
  HELP: "help",
} as const;
export type CommandName = (typeof COMMAND)[keyof typeof COMMAND];

/** One command of the CLI: its name and the usage lines it contributes (without the shared `npx` prefix). */
export interface CommandSpec { readonly name: CommandName; readonly usage: readonly string[] }

/** The single command table. The usage text is generated from it; the dispatcher keys its lazy loaders on the same names. */
export const COMMANDS: readonly CommandSpec[] = [
  { name: COMMAND.INIT, usage: [`init [path] [--agent <name[,name]> | --all] [--loop-mode ${LOOP_MODES.join("|")}] [--loop-lead ${LOOP_PROVIDERS.join("|")}] [--loop-workers <id=provider,...>] [--yes] [--dry-run] [--force] [--verbose]`] },
  { name: COMMAND.UPGRADE, usage: [`upgrade [path] [--loop-mode ${LOOP_MODES.join("|")}] [--loop-lead ${LOOP_PROVIDERS.join("|")}] [--loop-workers <id=provider,...>] [--dry-run] [--verbose]`] },
  { name: COMMAND.UNINSTALL, usage: [`uninstall [path] [--yes] [--dry-run] [--verbose]`] },
  { name: COMMAND.STATUS, usage: [`status [path] [--json]`] },
  { name: COMMAND.DOCTOR, usage: [`doctor [path] [--strict] [--json]`] },
  { name: COMMAND.PROFILE, usage: [`profile validate [path]`] },
  { name: COMMAND.LOOP, usage: [
    `loop up [--root PATH] [--loop-env PATH] [--port ${DEFAULT_UI_PORT}] [--host 127.0.0.1] [--open] [--no-ui]`,
    `loop down|stop [--root PATH] [--now]`,
    `loop env [--root PATH] [--loop-env PATH] [--json]`,
    `loop status [--root PATH] [--json]          (daemon, dashboard, environment)`,
    `loop start|status|intake [--task-id ID] [--title TITLE] [--root PATH] [--mode local|fleet] [--loop-env PATH]`,
    `loop worker-image [--provider ${LOOP_PROVIDERS.join("|")}] [--tag TAG] [--root PATH]`,
    `loop leases [--task-id ID] [--root PATH] [--json] [--clear-stale]`,
    `loop migrate-data [--root PATH] [--json] [--dry-run]   (move pre-runtime per-task loop files under .agents/data/tasks/<id>/runtime/)`,
  ] },
  { name: COMMAND.UI, usage: [`ui [path] [--port ${DEFAULT_UI_PORT}] [--host 127.0.0.1] [--open] [--reviewer-token-file PATH]`] },
  { name: COMMAND.MCP, usage: [`mcp setup [path] [--dry-run] [--yes] [--storage ${DATABASE_BACKENDS.join("|")}] [--deployment docker|remote] [--bind localhost|network] [--workspace <id>] [--poll-ms <n>] [--token-env <name>] [--providers <p,...>] [--enable]`] },
  { name: COMMAND.VERSION, usage: [`version`] },
  { name: COMMAND.HELP, usage: [] },
];

const USAGE_LINE_PREFIX = "  npx @felixdotgo/aidlc-kit ";
const USAGE_FOOTER = "  Global options: --help, --version, -v";

/** The help text, generated from {@link COMMANDS}. */
export const usage = ["Usage:", ...COMMANDS.flatMap((command) => command.usage.map((line) => `${USAGE_LINE_PREFIX}${line}`)), USAGE_FOOTER].join("\n");

const OPTION_PREFIX = "--";
const LOOP_OPTION_INVALID_MESSAGE = "Invalid or duplicate loop option";

/** The options one command understands: which take a value and which are plain switches. */
export interface ArgSpec { readonly values: readonly string[]; readonly switches: readonly string[] }

/** Result of {@link parseArgs}: first value per option, switches seen, and bare tokens in order. */
export interface ParsedArgs { values: Map<string, string>; switches: Set<string>; positionals: string[] }

/** How strict a parse is. Every command keeps the rules it had before the parsers were merged. */
export interface ArgPolicy {
  /** Bare tokens (not starting with `--`) are positionals; otherwise they are unknown options. */
  readonly positionals: boolean;
  /** An empty string is an acceptable option value. */
  readonly emptyValue: boolean;
  /** A repeated value option is tolerated (the first one wins, the repeat consumes its token unchecked). */
  readonly duplicateValues: boolean;
  /** A repeated switch is tolerated. */
  readonly duplicateSwitches: boolean;
  /** Unknown options are skipped instead of rejected. */
  readonly ignoreUnknown: boolean;
  /** Error text for an option the spec does not declare. */
  readonly unknownMessage: (token: string) => string;
  /** Error text for a missing, `--`-prefixed, empty or duplicate option value. */
  readonly invalidMessage: (name: string) => string;
}

export const ARG_POLICY = {
  /** init/upgrade/uninstall/status/doctor/mcp/ui/profile: positionals allowed, repeats tolerated. */
  legacy: Object.freeze<ArgPolicy>({
    positionals: true, emptyValue: true, duplicateValues: true, duplicateSwitches: true, ignoreUnknown: false,
    unknownMessage: (token) => `Unknown option: ${token}`,
    invalidMessage: (name) => `${name} requires a value`,
  }),
  /** Same rules as `legacy`, but unknown options are skipped (helpers that run after validation). */
  legacyTolerant: Object.freeze<ArgPolicy>({
    positionals: true, emptyValue: true, duplicateValues: true, duplicateSwitches: true, ignoreUnknown: true,
    unknownMessage: (token) => `Unknown option: ${token}`,
    invalidMessage: (name) => `${name} requires a value`,
  }),
  /** loop up/down/stop/env/status launcher: no positionals, a repeated value is an error. */
  launcher: Object.freeze<ArgPolicy>({
    positionals: false, emptyValue: true, duplicateValues: false, duplicateSwitches: true, ignoreUnknown: false,
    unknownMessage: (token) => `Unknown loop option: ${token}`,
    invalidMessage: (name) => `${name} requires a value`,
  }),
  /** loop start/status/intake/worker-image/leases/migrate-data: nothing repeated, nothing empty. */
  loopForward: Object.freeze<ArgPolicy>({
    positionals: false, emptyValue: false, duplicateValues: false, duplicateSwitches: false, ignoreUnknown: false,
    unknownMessage: () => LOOP_OPTION_INVALID_MESSAGE,
    invalidMessage: () => LOOP_OPTION_INVALID_MESSAGE,
  }),
} as const;

/** Declares a frozen option spec. */
export const argSpec = (spec: { values?: readonly string[]; switches?: readonly string[] }): ArgSpec =>
  Object.freeze({ values: Object.freeze([...(spec.values ?? [])]), switches: Object.freeze([...(spec.switches ?? [])]) });

/** The union of several specs. */
export const mergeSpecs = (...specs: readonly ArgSpec[]): ArgSpec =>
  argSpec({ values: [...new Set(specs.flatMap((spec) => spec.values))], switches: [...new Set(specs.flatMap((spec) => spec.switches))] });

/**
 * The single argv parser of the CLI. Walks `args` once against `spec` under `policy`: switches and value
 * options (`--name value`, the value must not start with `--`) are collected, bare tokens become positionals
 * when the policy allows them, and anything else throws the policy's error text.
 */
export const parseArgs = (args: readonly string[], spec: ArgSpec, policy: ArgPolicy): ParsedArgs => {
  const parsed: ParsedArgs = { values: new Map(), switches: new Set(), positionals: [] };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? "";
    if (policy.positionals && !token.startsWith(OPTION_PREFIX)) { parsed.positionals.push(token); continue; }
    if (spec.switches.includes(token)) {
      if (parsed.switches.has(token) && !policy.duplicateSwitches) throw new Error(policy.invalidMessage(token));
      parsed.switches.add(token);
      continue;
    }
    if (spec.values.includes(token)) {
      index += 1;
      if (parsed.values.has(token) && policy.duplicateValues) continue;
      const entry = args[index];
      if (entry === undefined || entry.startsWith(OPTION_PREFIX) || (!policy.emptyValue && entry === "")) throw new Error(policy.invalidMessage(token));
      if (parsed.values.has(token)) throw new Error(policy.invalidMessage(token));
      parsed.values.set(token, entry);
      continue;
    }
    if (!policy.ignoreUnknown) throw new Error(policy.unknownMessage(token));
  }
  return parsed;
};

export const flags = (args: string[]): Set<string> => new Set(args.filter((item) => item.startsWith(OPTION_PREFIX)));

export const INIT_FLAGS = argSpec({
  values: ["--agent", "--loop-mode", "--loop-lead", "--loop-workers"],
  switches: ["--all", "--yes", "--dry-run", "--force", "--verbose"],
});
export const UPGRADE_FLAGS = argSpec({ values: ["--loop-mode", "--loop-lead", "--loop-workers"], switches: ["--dry-run", "--verbose"] });
export const UNINSTALL_FLAGS = argSpec({ switches: ["--yes", "--dry-run", "--verbose"] });

/** Every option init, upgrade and uninstall accept; used by helpers that run on already validated argv. */
const INSTALLER_OPTIONS = mergeSpecs(INIT_FLAGS, UPGRADE_FLAGS, UNINSTALL_FLAGS);

/** Rejects options the command's spec does not declare (and malformed values) with the command's error text. */
export const assertKnownOptions = (args: string[], spec: ArgSpec): void => { parseArgs(args, spec, ARG_POLICY.legacy); };

/** The first positional (the project path), else `fallback`. Parses with `spec`, by default the installer commands' options. */
export const rootArg = (args: string[], fallback = ".", spec: ArgSpec = INSTALLER_OPTIONS): string =>
  parseArgs(args, spec, ARG_POLICY.legacyTolerant).positionals[0] ?? fallback;

/** Parses already validated installer argv (init, upgrade, uninstall) tolerantly. */
export const parseInstallerArgs = (args: string[]): ParsedArgs => parseArgs(args, INSTALLER_OPTIONS, ARG_POLICY.legacyTolerant);
