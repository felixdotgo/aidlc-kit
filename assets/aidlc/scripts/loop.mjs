#!/usr/bin/env node
import { resolve } from "node:path";
import { loopStatus, runLoop } from "./lib/loop-runtime.mjs";
import { LOOP_PROVIDERS, runAgentTurn } from "./lib/loop-drivers.mjs";
import { streamLog } from "./lib/loop-stream.mjs";
import { EXIT_CODE, FAIL_FORMAT, fail } from "./lib/cli.mjs";
import { requireLocalAuthority } from "./lib/authority.mjs";
import { LOOP_ACTION, LOOP_EVENT, LOOP_RUN_STATE } from "./lib/constants/index.mjs";

function parse(argv) {
  const [command, taskId, ...tail] = argv;
  const providers = LOOP_PROVIDERS.join("|");
  if (![LOOP_ACTION.RUN, LOOP_ACTION.RESUME, LOOP_ACTION.STATUS].includes(command) || !taskId) throw new Error(`Usage: loop.mjs run <task-id> --agent ${providers} [--max-turns N] [--turn-timeout-ms N] [--max-stall-turns N] [--max-total-tokens N] [--root PATH] | resume <task-id> [--max-turns N] [--turn-timeout-ms N] [--max-stall-turns N] [--max-total-tokens N] [--root PATH] | status <task-id> [--root PATH]`);
  const options = {};
  const supported = new Set(["--root", "--agent", "--max-turns", "--turn-timeout-ms", "--max-stall-turns", "--max-total-tokens"]);
  for (let i = 0; i < tail.length; i += 2) {
    const name = tail[i], value = tail[i + 1];
    if (!supported.has(name) || !value || value.startsWith("--") || options[name] !== undefined) throw new Error(`Invalid option: ${name}`);
    options[name] = value;
  }
  if (command === LOOP_ACTION.STATUS && Object.keys(options).some((key) => key !== "--root")) throw new Error("status only accepts --root");
  if (command === LOOP_ACTION.RUN && !LOOP_PROVIDERS.includes(options["--agent"])) throw new Error(`run requires --agent ${LOOP_PROVIDERS.join("|")}`);
  const limits = {};
  if (options["--max-turns"] !== undefined) limits.maxTurns = Number(options["--max-turns"]);
  if (options["--turn-timeout-ms"] !== undefined) limits.turnTimeoutMs = Number(options["--turn-timeout-ms"]);
  if (options["--max-stall-turns"] !== undefined) limits.maxStallTurns = Number(options["--max-stall-turns"]);
  if (options["--max-total-tokens"] !== undefined) limits.maxTotalTokens = Number(options["--max-total-tokens"]);
  return { command, taskId, root: resolve(options["--root"] ?? process.cwd()), agent: options["--agent"], limits };
}

try {
  requireLocalAuthority();
  const options = parse(process.argv.slice(2));
  const result = options.command === LOOP_ACTION.STATUS ? loopStatus(options.root, options.taskId) : await runLoop({ root: options.root, taskId: options.taskId, agent: options.agent, mode: options.command, limits: options.limits, driver: runAgentTurn, preflight: true, onEvent: (event) => { streamLog(event); if (event?.type === LOOP_EVENT.DIAGNOSTIC) console.error(event.message); if (event?.type === LOOP_EVENT.RESUME || event?.type === LOOP_EVENT.CONTEXT_CHANGED) console.error(JSON.stringify(event)); } });
  console.log(JSON.stringify({ ok: true, result }, null, 2));
  if (result.status && ![LOOP_RUN_STATE.COMPLETE, LOOP_RUN_STATE.GATE].includes(result.status)) process.exitCode = EXIT_CODE.CONTINUATION_REQUIRED;
} catch (error) {
  fail(error, { format: FAIL_FORMAT.JSON_STRING });
}
