/**
 * Agent driver adapters: preflight, turn execution, and provider-specific
 * command construction for codex/claude/opencode.
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { MODEL_NAME_PATTERN, providerNames, providerOf } from "./loop-providers.mjs";
import { redact, redactSecretText, secretValues } from "./loop-redact.mjs";
import { COMMAND_STATUS, DRIVER_EVENT, DRIVER_TOOL, ENV, LOOP_EVENT, OPENCODE_MODEL_PATTERN, OPENCODE_PROMPT_MAX_BYTES, PROVIDER, SIGKILL_GRACE_MS, STEP_FINISH_REASON } from "./constants/index.mjs";

const MAX_LINE_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 4096;
const MAX_RESULT_CHARS = 8192;
const MAX_STREAM_CHARS = 4096;
const MAX_DIAGNOSTICS = 16;
const WINDOWS_PLATFORM = "win32";
/** On Windows `detached` opens a console window, so the agent only gets its own process group elsewhere. */
const OWN_PROCESS_GROUP = process.platform !== WINDOWS_PLATFORM;
const LINUX_PLATFORM = "linux";
/** Only Linux caps a single argv element; elsewhere the operating system's own limit keeps applying, as before. */
const ARGV_ELEMENT_CAPPED = process.platform === LINUX_PLATFORM;
/** Upper bound for the human-readable `summary` carried by live-log events. */
export const MAX_SUMMARY_CHARS = 240;

/** One runtime enumeration for every loop provider. Host gates import this
 * list; container paths reject providers that need file-based credentials. */
export const LOOP_PROVIDERS = Object.freeze(providerNames());
export const LOOP_PROVIDER_LIST = `${LOOP_PROVIDERS.slice(0, -1).join(", ")}, or ${LOOP_PROVIDERS[LOOP_PROVIDERS.length - 1]}`;
export const isLoopProvider = (value) => typeof value === "string" && LOOP_PROVIDERS.includes(value);
export const OPENCODE_MODEL = OPENCODE_MODEL_PATTERN;

const record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : null;
const diagnostic = (value) => redact(value).slice(0, 512);
/** Human-readable, secret-redacted, single-line event summary (at most
 * MAX_SUMMARY_CHARS). Returns undefined for empty input so callers can omit the
 * field. Shared by every live-log event producer (lead drivers and workers). */
const SUMMARY_SCAN_CHARS = 4096;
export function summarize(value) {
  if (value === undefined || value === null) return undefined;
  // Only the first MAX_SUMMARY_CHARS survive, so redacting a bounded prefix leaks
  // nothing and keeps the regexes linear-time on huge inputs (e.g. base64 blobs).
  const raw = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const text = redact(raw.slice(0, SUMMARY_SCAN_CHARS));
  if (!text) return undefined;
  return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text;
}
const SUMMARY_INPUT_FIELDS = ["command", "file_path", "filePath", "path", "notebook_path"];
/** Summary of a tool invocation from its structured input: the shell command or
 * the touched file when present, otherwise the tool name and its input keys
 * (never the values of unknown inputs). */
export function toolSummary(name, input) {
  const fields = record(input);
  for (const key of SUMMARY_INPUT_FIELDS) if (typeof fields?.[key] === "string" && fields[key].trim()) return summarize(fields[key]);
  const keys = fields ? Object.keys(fields).slice(0, 8) : [];
  return summarize(keys.length ? `${name ?? "tool"} ${JSON.stringify(keys)}` : name);
}
/** A reported cost: a finite, non-negative number; anything else counts as absent. */
const usageCost = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
/** A reported count (tokens, turns): a non-negative safe integer; anything else counts as absent. */
const usageCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const sumPresent = (values) => {
  const present = values.filter((value) => value !== undefined);
  return present.length ? present.reduce((sum, value) => sum + value, 0) : undefined;
};
/** Sum of the valid token counts among `values`; undefined when none is valid (the provider reported nothing). */
const reportedTokens = (...values) => sumPresent(values.map(usageCount));
/** The zero usage tally of one turn: no tokens, and no cost until a provider reports one. */
export const emptyUsage = () => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null });
/** The zero usage tally of several turns (a run record, a worker job, a build batch): `emptyUsage` plus a turn count. */
export const emptyTurnsUsage = () => ({ ...emptyUsage(), turns: 0 });
/** Additive token fields of a usage tally: uncached input, prompt-cache input (reads and writes), and output (reasoning included). */
const TOKEN_FIELDS = Object.freeze(["inputTokens", "cachedInputTokens", "outputTokens"]);
/**
 * Sum two usage tallies (`{ inputTokens, cachedInputTokens, outputTokens, costUsd, turns? }`). Missing or invalid
 * fields add nothing (a tally written before `cachedInputTokens` existed reads it as zero); `costUsd` stays null until
 * either side reports a cost, and `turns` is summed only when either side carries it.
 */
export function addUsage(total, usage) {
  const costUsd = sumPresent([usageCost(total?.costUsd), usageCost(usage?.costUsd)]);
  const turns = reportedTokens(total?.turns, usage?.turns);
  const tokens = Object.fromEntries(TOKEN_FIELDS.map((field) => [field, reportedTokens(total?.[field], usage?.[field]) ?? 0]));
  return { ...tokens, costUsd: costUsd ?? null, ...(turns === undefined ? {} : { turns }) };
}
/** Every token a usage tally counts: uncached input + cached input + output. This is what `maxTotalTokens` bounds. */
export const totalTokens = (usage) => TOKEN_FIELDS.reduce((sum, field) => sum + (usageCount(usage?.[field]) ?? 0), 0);

/**
 * Codex `turn.completed.usage`: `input_tokens` already includes the cache subsets `cached_input_tokens` and
 * `cache_write_input_tokens`, and `output_tokens` includes `reasoning_output_tokens` (codex-rs exec_events.rs and
 * sse/responses.rs), so the cache subsets are split out of the input instead of being added on top.
 */
function codexUsage(usage) {
  const cached = reportedTokens(usage?.cached_input_tokens, usage?.cache_write_input_tokens);
  const input = usageCount(usage?.input_tokens);
  return { inputTokens: input === undefined ? undefined : Math.max(0, input - (cached ?? 0)), cachedInputTokens: cached, outputTokens: usage?.output_tokens };
}
/** Claude `result.usage`: `input_tokens` excludes the cache reads and cache writes, which are reported beside it. */
const claudeUsage = (usage, costUsd) => ({
  inputTokens: usage?.input_tokens,
  cachedInputTokens: reportedTokens(usage?.cache_read_input_tokens, usage?.cache_creation_input_tokens),
  outputTokens: usage?.output_tokens,
  costUsd,
});
/** OpenCode `step_finish.part.tokens`: cache reads/writes sit under `cache`, and reasoning tokens count as output. */
const opencodeUsage = (tokens, costUsd) => {
  const cache = record(tokens?.cache);
  return {
    inputTokens: tokens?.input,
    cachedInputTokens: reportedTokens(cache?.read, cache?.write),
    outputTokens: reportedTokens(tokens?.output, tokens?.reasoning),
    costUsd,
  };
};
const isId = (value) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\s\x00-\x1f]/.test(value);
const emit = async (callback, event) => { if (callback) await callback(event); };

// Adapters are registered by trusted application code, never loaded from a
// project configuration or shell string. Each adapter owns its CLI protocol.
const adapters = new Map();
export function registerAgentAdapter(name, adapter) {
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(name) || adapters.has(name)) throw new Error("invalid or duplicate agent adapter");
  if (!adapter || typeof adapter.command !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(adapter.command) || typeof adapter.arguments !== "function" || typeof adapter.parse !== "function" || (adapter.preflight !== undefined && typeof adapter.preflight !== "function") || (adapter.completesOnExit !== undefined && typeof adapter.completesOnExit !== "boolean")) throw new Error("agent adapter requires a command, arguments, parser, and optional preflight");
  adapters.set(name, Object.freeze({ ...adapter }));
}
export async function preflightAgentAdapter(name, { env = process.env, root } = {}) {
  const adapter = adapters.get(name);
  if (!adapter) throw new Error(`Unknown agent adapter: ${name}`);
  const paths = (env[ENV.PATH] ?? process.env[ENV.PATH] ?? "").split(delimiter);
  if (!paths.some((entry) => { try { accessSync(join(entry || ".", adapter.command), constants.X_OK); return true; } catch { return false; } /* intentional: missing/unreadable executable is treated as unavailable */ })) throw new Error(`Worker provider CLI is unavailable: ${name}`);
  if (adapter.preflight) await adapter.preflight({ env, root });
}
registerAgentAdapter(PROVIDER.CODEX, {
  command: providerOf(PROVIDER.CODEX).command,
  arguments: ({ root, sessionId, env }) => {
    const model = (env ?? process.env)[providerOf(PROVIDER.CODEX).modelEnv];
    if (model !== undefined && (typeof model !== "string" || !MODEL_NAME_PATTERN.test(model))) throw new Error("codex model must be a non-empty model name (at most 128 characters, no spaces)");
    return ["exec", "--json", "--sandbox", "workspace-write", "--skip-git-repo-check", ...(typeof model === "string" && model ? ["--model", model] : []), "-C", root, ...(sessionId ? ["resume", sessionId] : []), "-"];
  },
  input: (prompt) => prompt,
  parse: async (event, context) => {
    if (event.type === DRIVER_EVENT.THREAD_STARTED) await context.captureId(event.thread_id);
    if (event.type === DRIVER_EVENT.TURN_COMPLETED) {
      // Shape from the codex-rs source, not from a captured live stream: read tolerantly, and `usage` may be absent.
      context.usage(codexUsage(record(event.usage)));
      context.complete();
    }
    if (event.type === DRIVER_EVENT.TURN_FAILED || event.type === DRIVER_EVENT.ERROR) throw new Error(`codex reported ${event.type}: ${diagnostic(JSON.stringify(event.error ?? event.message ?? "unknown"))}`);
    const item = record(event.item);
    if (event.type === DRIVER_EVENT.ITEM_COMPLETED && item?.type === DRIVER_EVENT.AGENT_MESSAGE && typeof item.text === "string") { context.result(item.text); await context.stream(item.text); }
    if (event.type === DRIVER_EVENT.ITEM_COMPLETED && item?.type === DRIVER_EVENT.COMMAND_EXECUTION) {
      const command = typeof item.command === "string" ? item.command : undefined;
      await context.tool(DRIVER_TOOL.SHELL, summarize(command));
      await context.commandEvent(item.exit_code, item.status, command);
    }
    if (event.type === DRIVER_EVENT.ITEM_COMPLETED && item?.type === DRIVER_EVENT.FILE_CHANGE && Array.isArray(item.changes)) {
      const paths = item.changes.map((change) => record(change)?.path).filter((path) => typeof path === "string" && path);
      await context.tool(DRIVER_EVENT.FILE_CHANGE, summarize(paths.join(", ")));
    }
  }
});
registerAgentAdapter(PROVIDER.CLAUDE, {
  command: providerOf(PROVIDER.CLAUDE).command,
  requiresResult: true,
  arguments: ({ sessionId, env }) => {
    const model = (env ?? process.env)[providerOf(PROVIDER.CLAUDE).modelEnv];
    if (model !== undefined && (typeof model !== "string" || !MODEL_NAME_PATTERN.test(model))) throw new Error("claude model must be a non-empty model name (at most 128 characters, no spaces)");
    return ["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json", "--permission-mode", "acceptEdits", ...(typeof model === "string" && model ? ["--model", model] : []), ...(sessionId ? ["--resume", sessionId] : [])];
  },
  input: (prompt) => `${JSON.stringify({ type: "user", message: { role: "user", content: prompt } })}\n`,
  parse: async (event, context) => {
    if (event.session_id !== undefined) await context.captureId(event.session_id);
    if (event.type === DRIVER_EVENT.RESULT) {
      if (event.is_error === true) throw new Error(`claude reported an error: ${diagnostic(event.result)}`);
      context.complete();
      context.usage(claudeUsage(record(event.usage), event.total_cost_usd));
      if (typeof event.result === "string") context.result(event.result);
    }
    const message = record(event.message);
    if (Array.isArray(message?.content)) for (const block of message.content) {
      if (!record(block)) continue;
      if (block.type === DRIVER_EVENT.TOOL_USE && typeof block.name === "string" && block.name) {
        await context.tool(block.name, toolSummary(block.name, block.input));
        // Only shell commands map to lifecycle_command; remember the command for the result.
        if (typeof block.id === "string" && block.name === "Bash") context.toolUses.set(block.id, typeof record(block.input)?.command === "string" ? block.input.command : "");
      }
      if (block.type === DRIVER_EVENT.TOOL_RESULT && typeof block.tool_use_id === "string" && context.toolUses.has(block.tool_use_id)) {
        const command = context.toolUses.get(block.tool_use_id);
        context.toolUses.delete(block.tool_use_id);
        await context.commandEvent(block.is_error === true ? 1 : 0, block.is_error === true ? COMMAND_STATUS.FAILED : COMMAND_STATUS.COMPLETED, command);
      }
    }
  }
});

registerAgentAdapter(PROVIDER.OPENCODE, {
  command: providerOf(PROVIDER.OPENCODE).command,
  completesOnExit: true,
  arguments: ({ sessionId, prompt, env }) => {
    const model = (env ?? process.env)[providerOf(PROVIDER.OPENCODE).modelEnv];
    if (typeof model !== "string" || !OPENCODE_MODEL_PATTERN.test(model)) throw new Error("opencode provider requires AIDLC_OPENCODE_MODEL (provider/model[#variant]; set it or \"model\" on loop.lead / loop.workers.<id> in .agents/config.json)");
    const promptBytes = Buffer.byteLength(prompt);
    if (ARGV_ELEMENT_CAPPED && promptBytes > OPENCODE_PROMPT_MAX_BYTES) throw new Error(`prompt is too long for the opencode command line: ${promptBytes} bytes, at most ${OPENCODE_PROMPT_MAX_BYTES} bytes`);
    // "--" ends option parsing so a prompt that starts with "-" is not read as a flag.
    return ["run", "--format", "json", "--standalone", "--auto", ...(sessionId ? ["--session", sessionId] : []), "--model", model, "--", prompt];
  },
  parse: async (event, context) => {
    if (event.sessionID !== undefined) await context.captureId(event.sessionID);
    if (event.type === DRIVER_EVENT.ERROR) {
      const info = record(event.error);
      throw new Error(`opencode reported an error: ${diagnostic(info?.message ?? info?.type ?? JSON.stringify(event.error ?? "unknown"))}`);
    }
    const part = record(event.part);
    if (event.type === DRIVER_EVENT.TEXT && typeof part?.text === "string") { context.result(part.text); await context.stream(part.text); }
    const state = record(part?.state);
    if (event.type === DRIVER_EVENT.TOOL_USE && typeof part?.tool === "string") await context.tool(part.tool, toolSummary(part.tool, state?.input));
    if (event.type === DRIVER_EVENT.TOOL_USE && part?.tool === DRIVER_TOOL.SHELL) {
      const metadata = record(record(state?.metadata)?.metadata);
      const command = record(state?.input)?.command;
      await context.commandEvent(metadata?.exit, state?.status === COMMAND_STATUS.ERROR ? COMMAND_STATUS.FAILED : state?.status, typeof command === "string" ? command : undefined);
    }
    if (event.type === DRIVER_EVENT.STEP_FINISH) {
      context.usage(opencodeUsage(record(part?.tokens), part?.cost));
    }
    if (event.type === DRIVER_EVENT.STEP_FINISH && part?.reason === STEP_FINISH_REASON.STOP) context.complete();
  }
});

/**
 * Run exactly one agent turn for a registered provider. The returned session ID
 * is the CLI's exact ID; onSessionId observes it immediately. Callers decide when
 * a checkpoint is durable. Transport and protocol failures reject with a bounded,
 * redacted error message. The result carries the turn's `usage: { inputTokens, cachedInputTokens, outputTokens, costUsd }`
 * as the provider reported it (`costUsd` is null when the provider reports none).
 */
/** Host turn environment: drops the worker credentials `loop-env.mjs` added from the env file
 * or provider config (listed in AIDLC_LEAD_ENV_EXCLUDE); shell-exported values stay. */
export function leadEnv(env) {
  const exclude = String(env[ENV.AIDLC_LEAD_ENV_EXCLUDE] ?? "").split(",").map((key) => key.trim()).filter(Boolean);
  if (!exclude.length && env[ENV.AIDLC_LEAD_ENV_EXCLUDE] === undefined) return env;
  const copy = { ...env };
  for (const key of [...exclude, ENV.AIDLC_LEAD_ENV_EXCLUDE]) delete copy[key];
  return copy;
}

/** The credential values a turn's process holds (provider credential keys); unknown providers hold none. */
function turnSecrets(agent, env) {
  try {
    return secretValues(providerOf(agent).credentialKeys(env), env);
  } catch {
    return [];
  }
}

export async function runAgentTurn({ agent, root, sessionId, prompt, timeoutMs, onSessionId, onEvent, signal, env, spawnProcess = spawn } = {}) {
  // --- Validate inputs and resolve the adapter -------------------------------
  const adapter = adapters.get(agent);
  if (!adapter) throw new Error(`agent must be ${LOOP_PROVIDER_LIST} or a trusted registered adapter`);
  if (typeof root !== "string" || !root) throw new Error("root must be a nonempty path");
  if (typeof prompt !== "string" || !prompt) throw new Error("prompt must be nonempty");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("timeoutMs must be a positive integer");
  if (sessionId !== undefined && !isId(sessionId)) throw new Error("invalid explicit session ID");
  if (onSessionId !== undefined && typeof onSessionId !== "function") throw new Error("onSessionId must be a function");
  if (onEvent !== undefined && typeof onEvent !== "function") throw new Error("onEvent must be a function");
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new Error("signal must be an AbortSignal");
  if (signal?.aborted) throw new Error("agent turn aborted before start");

  const args = adapter.arguments({ root, sessionId, prompt, env });
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) throw new Error("agent adapter arguments must be an array of strings");
  if (typeof spawnProcess !== "function") throw new Error("spawnProcess must be a function");
  const input = adapter.input?.(prompt);
  if (input !== undefined && typeof input !== "string") throw new Error("agent adapter input must be a string");
  const child = spawnProcess(adapter.command, args, { cwd: root, shell: false, env: { ...leadEnv(env ?? process.env), PWD: root }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], detached: OWN_PROCESS_GROUP });
  if (input !== undefined) {
    if (!child.stdin) throw new Error("agent transport lacks stdin");
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  }
  const diagnostics = [];
  let exactId = sessionId;
  let resultText = "";
  let usage = emptyUsage();
  let stdoutBuffer = "";
  let stderrText = "";
  let stderrBytes = 0;
  let failed;
  let timedOut = false;
  let aborted = false;
  let completed = false;
  let resultSeen = false;
  let processing = Promise.resolve();
  let killTimer;
  const toolUses = new Map();
  const addDiagnostic = (value) => {
    if (diagnostics.length < MAX_DIAGNOSTICS) diagnostics.push(diagnostic(value));
  };
  // Signal the agent's whole process group so shell tools it started die with it; fall back to the child
  // itself when it has no pid (fake transports), the group is already gone, or the platform has no groups.
  const signalChild = (name) => {
    if (OWN_PROCESS_GROUP && Number.isInteger(child.pid)) {
      try { process.kill(-child.pid, name); return; } catch { /* group already gone or not signalable: fall back to the child */ }
    }
    child.kill(name);
  };
  let stopRequested = false;
  const stopChild = () => {
    stopRequested = true;
    signalChild("SIGTERM");
    killTimer ??= setTimeout(() => signalChild("SIGKILL"), SIGKILL_GRACE_MS);
  };
  const fail = (message) => {
    if (!failed) failed = diagnostic(message);
    stopChild();
  };
  const abort = () => { aborted = true; stopChild(); };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const captureId = async (value) => {
    if (!isId(value)) throw new Error(`${agent} reported an invalid session ID`);
    if (exactId && exactId !== value) throw new Error(`${agent} session ID changed during turn`);
    if (!exactId) {
      exactId = value;
      await emit(onSessionId, value);
    }
  };
  const commandEvent = async (exitCode, status, command) => {
    const safeExitCode = Number.isSafeInteger(exitCode) ? exitCode : null;
    const safeStatus = [COMMAND_STATUS.COMPLETED, COMMAND_STATUS.FAILED, COMMAND_STATUS.IN_PROGRESS].includes(status) ? status : "unknown";
    // The command string is a redacted summary only; command output never leaves the adapter.
    const summary = summarize(command);
    await emit(onEvent, { type: LOOP_EVENT.LIFECYCLE_COMMAND, exitCode: safeExitCode, status: safeStatus, ...(summary ? { summary } : {}) });
    if ((safeExitCode !== null && safeExitCode !== 0) || safeStatus === COMMAND_STATUS.FAILED) addDiagnostic(`commandFailed exitCode=${String(safeExitCode ?? "unknown")} status=${safeStatus}`);
  };
  const secrets = turnSecrets(agent, env ?? process.env);
  const stream = async (text) => {
    if (typeof text === "string" && text.trim()) {
      // Redact before truncating so a secret cut by the size cap cannot leave a readable prefix.
      await emit(onEvent, { type: LOOP_EVENT.AGENT_TEXT, text: redactSecretText(text, secrets).slice(0, MAX_STREAM_CHARS) });
    }
  };
  const tool = async (name, summary) => {
    if (typeof name !== "string" || !name) return;
    const safeSummary = typeof summary === "string" ? summarize(summary) : undefined;
    await emit(onEvent, { type: LOOP_EVENT.AGENT_TOOL, tool: name, ...(safeSummary ? { summary: safeSummary } : {}) });
  };
  const parseEvent = async (line) => {
    let event;
    try { event = JSON.parse(line); } catch { throw new Error(`${agent} emitted malformed JSONL`); }
    if (!record(event) || typeof event.type !== "string") throw new Error(`${agent} emitted malformed event`);
    await adapter.parse(event, { captureId, commandEvent, toolUses, stream, tool, complete: () => { completed = true; resultSeen = true; }, usage: (reported) => { usage = addUsage(usage, reported); }, result: (value) => { resultText = value.slice(0, MAX_RESULT_CHARS); } });
  };
  const queueLine = (line) => {
    processing = processing.then(() => parseEvent(line)).catch((error) => fail(error.message));
  };
  child.stdout.on("data", (chunk) => {
    if (failed) return;
    stdoutBuffer += chunk.toString("utf8");
    if (Buffer.byteLength(stdoutBuffer) > MAX_LINE_BYTES && !stdoutBuffer.includes("\n")) { fail(`${agent} JSONL line exceeded limit`); return; }
    let end;
    while ((end = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, end).trim();
      stdoutBuffer = stdoutBuffer.slice(end + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) { fail(`${agent} JSONL line exceeded limit`); return; }
      if (line) queueLine(line);
    }
  });
  child.stderr.on("data", (chunk) => {
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    if (remaining > 0) { stderrText += chunk.subarray(0, remaining).toString("utf8"); stderrBytes += Math.min(chunk.length, remaining); }
  });
  const timer = setTimeout(() => { timedOut = true; stopChild(); }, timeoutMs);
  timer.unref();
  const exit = await new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(timer);
  clearTimeout(killTimer);
  // The agent is gone, but a tool it started may have ignored SIGTERM: finish the group of a stopped turn.
  if (stopRequested && OWN_PROCESS_GROUP && Number.isInteger(child.pid)) {
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* nothing left in the group */ }
  }
  signal?.removeEventListener("abort", abort);
  if (stdoutBuffer.trim() && !failed) queueLine(stdoutBuffer.trim());
  await processing;
  if (timedOut) throw new Error(`${agent} turn timed out after ${timeoutMs} ms`);
  if (aborted) throw new Error(`${agent} turn aborted`);
  if (exit.error) throw new Error(`${agent} failed to start: ${diagnostic(exit.error.message)}`);
  if (failed) throw new Error(failed);
  if (exit.code !== 0) throw new Error(`${agent} exited ${exit.code ?? exit.signal}: ${diagnostic(stderrText)}`);
  if (!exactId) throw new Error(`${agent} turn ended without an explicit captured session ID`);
  if (adapter.requiresResult === true && !resultSeen) throw new Error(`${agent} turn ended without a result event`);
  if (!completed && adapter.completesOnExit === true) completed = true;
  if (!completed) throw new Error(`${agent} turn ended without a completion event`);
  if (stderrText.trim()) addDiagnostic(`stderr: ${stderrText}`);
  await emit(onEvent, { type: LOOP_EVENT.TURN_COMPLETED });
  return { sessionId: exactId, resultText, diagnostics, usage };
}
