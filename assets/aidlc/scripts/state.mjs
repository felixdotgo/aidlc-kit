#!/usr/bin/env node
/**
 * AI-DLC lifecycle CLI. Parses argv, looks the command up in the command table, and runs it under the state lock;
 * handlers emit the JSON result with the nextAction for the lead.
 */
import { acquireStateLock, failEntry, parseArguments, rootOption, validateArguments } from "./lib/runtime.mjs";
import { requireLocalAuthority } from "./lib/authority.mjs";
import { createLifecycleStore } from "./lib/lifecycle-store.mjs";
import { readFileSync } from "node:fs";
import { USAGE, commandKey, commandOptionNames, commands, createCommandContext } from "./lib/state-commands.mjs";
import { LIFECYCLE_ERROR_CODE, LifecycleError } from "./lib/core/errors.mjs";

/**
 * Flags that take an option's value from standard input instead of the command line, so free text (a user's approval
 * message, review feedback) need not appear in the process list: `--source-stdin` supplies `--source`, and so on.
 * A command accepts a flag exactly when its schema accepts the option the flag supplies.
 */
const STDIN_OPTION = Object.freeze({ "--source-stdin": "--source", "--reason-stdin": "--reason" });
const STDIN_FILE_DESCRIPTOR = 0;
const TRAILING_NEWLINE = /\r?\n$/;

/**
 * Apply the stdin flags present in `parsed`: the named option gets the text read from standard input (one trailing
 * newline removed). Returns the stdin flags this command accepts, for argument validation.
 */
const readStdinOptions = (parsed, schema) => {
  const accepted = Object.entries(STDIN_OPTION).filter(([, target]) => (schema.valueOptions ?? []).includes(target));
  const used = accepted.filter(([flag]) => parsed.flags.has(flag));
  if (used.length > 1) {
    throw new LifecycleError(LIFECYCLE_ERROR_CODE.STDIN_OPTION_CONFLICT, `Only one of ${used.map(([flag]) => flag).join(", ")} can read standard input in one command`);
  }
  for (const [flag, target] of used) {
    if (parsed.present.has(target)) throw new Error(`Duplicate option: ${target} (also given as ${flag})`);
    const text = readFileSync(STDIN_FILE_DESCRIPTOR, "utf8").replace(TRAILING_NEWLINE, "");
    if (text === "") throw new Error(`${target} requires a value`);
    parsed.values.set(target, text);
    parsed.present.add(target);
  }
  return accepted.map(([flag]) => flag);
};

try {
requireLocalAuthority();
const raw = process.argv.slice(2);
const known = commandOptionNames();
const parsed = parseArguments(raw, { valueOptions: known.valueOptions, booleanOptions: [...known.booleanOptions, ...Object.keys(STDIN_OPTION)] });
const [group, action] = parsed.positionals;
const command = commands[commandKey(group, action)];
if (!command) throw new Error(USAGE);
const { schema } = command;
const stdinOptions = readStdinOptions(parsed, schema);
validateArguments(parsed, {
  ...schema,
  booleanOptions: [...(schema.booleanOptions ?? []), ...stdinOptions],
  maxPositionals: schema.maxPositionals ?? schema.minPositionals,
  usage: schema.usage ?? USAGE
});
const root = rootOption(parsed);
let releaseStateLock = () => {};
if (command.lock) releaseStateLock = acquireStateLock(root);
let released = false;
const releaseOnce = () => { if (!released) { releaseStateLock(); released = true; } };
process.once("exit", releaseOnce);
try {
  const store = createLifecycleStore({ root });
  const { state } = await store.load();
  await command.run(createCommandContext({ root, state, parsed, store }));
} finally {
  process.off("exit", releaseOnce);
  releaseOnce();
}
} catch (error) { failEntry(error); }
