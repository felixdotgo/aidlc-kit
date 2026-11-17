#!/usr/bin/env node
/**
 * AI-DLC lifecycle CLI. Parses argv, looks the command up in the command table, and runs it under the state lock;
 * handlers emit the JSON result with the nextAction for the lead.
 */
import { acquireStateLock, failEntry, parseArguments, rootOption, validateArguments } from "./lib/runtime.mjs";
import { requireLocalAuthority } from "./lib/authority.mjs";
import { createLifecycleStore } from "./lib/lifecycle-store.mjs";
import { USAGE, commandKey, commands, createCommandContext } from "./lib/state-commands.mjs";

try {
requireLocalAuthority();
const raw = process.argv.slice(2);
const valueOptions = ["--root", "--status", "--limit", "--cursor", "--query", "--title", "--type", "--language", "--risk", "--area", "--mode", "--reason", "--source", "--to", "--kind", "--successor", "--label", "--resolution", "--result", "--gate", "--detail", "--summary", "--prevention", "--example", "--promotion", "--guidance", "--phase", "--priority", "--source-task", "--source-lesson", "--approved-by", "--switch-from", "--feature", "--depends-on", "--branch", "--owns", "--requires", "--base-commit", "--final-commit"];
const parsed = parseArguments(raw, { valueOptions, booleanOptions: ["--include-archive", "--small", "--standard"] });
const [group, action] = parsed.positionals;
const command = commands[commandKey(group, action)];
if (!command) throw new Error(USAGE);
const { schema } = command;
validateArguments(parsed, { ...schema, maxPositionals: schema.maxPositionals ?? schema.minPositionals, usage: schema.usage ?? USAGE });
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
