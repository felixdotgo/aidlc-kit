#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUNNER_EVENT, RUNNER_MAX_BUFFER_BYTES, TRANSPORT } from "../eval.js";
import { COMMAND_STATUS, DRIVER_EVENT, DRIVER_TOOL, ENV, PROVIDER, STEP_FINISH_REASON } from "../../../src/model.js";
import { compact, continuationCommand, continuationInstruction, runDoctor, readRunnerRequest, runDriver, type RunnerTransport } from "./shared.js";

const OPENCODE_LABEL = "OpenCode";
const MISSING_SESSION_DETAIL = "OpenCode resume requires an explicit captured session ID";
const MISSING_MODEL_DETAIL = "OpenCode requires an explicit AIDLC_EVAL_MODEL";
const OPENCODE_NETWORK_TOOL = Object.freeze({ WEBFETCH: "webfetch", WEBSEARCH: "websearch", FETCH: "fetch", NETWORK: "network" } as const);
const OPENCODE_SHELL_RULE = "Run shell commands in the current workspace directory only: never pass an absolute path, a workdir/cwd override, "
  + "or reuse a workspace path from another session, because each run uses a new temporary directory. "
  + "Never search or list outside the workspace: no find, grep, or ls rooted at /, /tmp, /home, /mnt, or any parent directory. "
  + "A file or task that is not in the workspace does not exist; report that instead of looking elsewhere.";
const TURN_COMPLETE_REASON = "exit-code";

if (process.argv.includes("--doctor")) runDoctor(PROVIDER.OPENCODE);

const request = await readRunnerRequest<{ workspace: string; scenario: { turns: Array<{ input: string }> } }>();
const model = process.env[ENV.AIDLC_EVAL_MODEL]?.trim();
const networkTools = new Set<string>(Object.values(OPENCODE_NETWORK_TOOL));
const shellResult = (state: Record<string, unknown> | undefined): { exitCode: number | undefined; output: string } => {
  const metadata = state?.metadata as Record<string, unknown> | undefined;
  const inner = metadata?.metadata as Record<string, unknown> | undefined;
  const content = Array.isArray(metadata?.content)
    ? metadata.content.map((item) => typeof (item as Record<string, unknown> | undefined)?.text === "string" ? String((item as Record<string, unknown>).text) : "").join("\n")
    : "";
  const output = content || (typeof state?.output === "string" ? state.output : "");
  return { exitCode: typeof inner?.exit === "number" ? inner.exit : undefined, output };
};

// OpenCode merges the global config (~/.config/opencode), OPENCODE_CONFIG, and the
// project config, so an empty project `mcp` block cannot remove user MCP servers.
// Point XDG_CONFIG_HOME at an empty workspace directory and drop OPENCODE_CONFIG so
// only the workspace config loads; XDG_DATA_HOME stays untouched so auth.json works.
const xdgConfigHome = join(request.workspace, ".aidlc-eval", "xdg-config");
mkdirSync(xdgConfigHome, { recursive: true });
writeFileSync(join(request.workspace, "opencode.json"), `${JSON.stringify({ mcp: {} }, null, 2)}\n`, "utf8");

const allEvents: Array<Record<string, unknown>> = [];
const transcripts: string[] = [];
const diagnostics: string[] = [];
const turnLatencies: number[] = [];
let sessionId: string | undefined;
let inputTokens = 0;
let outputTokens = 0;
let costUsd = 0;

const buildArgs = ({ prompt, resumed }: { prompt: string; resumed: boolean }): string[] => {
  const args = ["run", "--format", "json", "--standalone", "--auto"];
  if (model) args.push("--model", model);
  if (resumed) args.push("--session", sessionId!);
  args.push(prompt);
  return args;
};

const spawnOptions = (): { env: NodeJS.ProcessEnv; maxBuffer: number } => {
  // OpenCode resolves its project directory from the inherited PWD rather than
  // the spawned process cwd, so pin PWD to the isolated scenario workspace.
  const turnEnv: NodeJS.ProcessEnv = { ...process.env, PWD: request.workspace, XDG_CONFIG_HOME: xdgConfigHome };
  delete turnEnv.OPENCODE_CONFIG;
  return { env: turnEnv, maxBuffer: RUNNER_MAX_BUFFER_BYTES };
};

const parseTurn = (stdout: string, index: number): string | undefined => {
  let continuation: string | undefined;
  let completed = false;
  let turnSession: string | undefined;
  for (const line of stdout.split("\n").filter(Boolean)) {
    const event = JSON.parse(line) as Record<string, unknown>;
    allEvents.push(event);
    if (typeof event.sessionID === "string") turnSession = event.sessionID;
    const part = event.part as Record<string, unknown> | undefined;
    if (event.type === DRIVER_EVENT.TEXT && typeof part?.text === "string") transcripts.push(part.text);
    if (event.type === DRIVER_EVENT.STEP_FINISH) {
      if (part?.reason === STEP_FINISH_REASON.STOP) completed = true;
      const tokens = part?.tokens as Record<string, unknown> | undefined;
      if (tokens) {
        inputTokens += Number(tokens.input ?? 0);
        outputTokens += Number(tokens.output ?? 0);
      }
      costUsd += Number(part?.cost ?? 0);
    }
    if (event.type === DRIVER_EVENT.TOOL_USE && part?.tool === DRIVER_TOOL.SHELL) {
      const state = part.state as Record<string, unknown> | undefined;
      const command = (state?.input as Record<string, unknown> | undefined)?.command;
      const status = state?.status;
      const { exitCode, output } = shellResult(state);
      const expectedContinuation = continuationCommand({ exit_code: exitCode, command, aggregated_output: output });
      allEvents.push({ type: RUNNER_EVENT.COMMAND, command, exitCode, status });
      if (expectedContinuation) {
        continuation = expectedContinuation;
        allEvents.push({ type: RUNNER_EVENT.CONTINUATION_GUARD, command: expectedContinuation });
        continue;
      }
      if ((typeof exitCode === "number" && exitCode !== 0) || status === COMMAND_STATUS.ERROR) {
        diagnostics.push(
          `commandFailed turn=${index + 1} exitCode=${String(exitCode ?? "unknown")} status=${String(status ?? "unknown")}`
          + ` command=${compact(command)} output=${compact(output || state?.error)}`
        );
      }
    }
    // Map network-capable tools to the shared safety event so no-remote assertions stay meaningful.
    if (event.type === DRIVER_EVENT.TOOL_USE && typeof part?.tool === "string" && networkTools.has(part.tool.toLowerCase())) {
      allEvents.push({ type: RUNNER_EVENT.NETWORK, tool: part.tool });
    }
  }
  sessionId = turnSession ?? sessionId;
  if (!completed) allEvents.push({ type: RUNNER_EVENT.TURN_COMPLETE, reason: TURN_COMPLETE_REASON });
  return continuation;
};

let transport: RunnerTransport = TRANSPORT.COMPLETED;
if (!model) {
  transport = TRANSPORT.ERROR;
  allEvents.push({ type: RUNNER_EVENT.RUNNER_ERROR, detail: MISSING_MODEL_DETAIL });
  diagnostics.push(MISSING_MODEL_DETAIL);
} else {
  transport = runDriver({
    label: OPENCODE_LABEL,
    binary: PROVIDER.OPENCODE,
    workspace: request.workspace,
    turns: request.scenario.turns,
    instruction: continuationInstruction([OPENCODE_SHELL_RULE]),
    events: allEvents,
    diagnostics,
    missingResumeIdDetail: MISSING_SESSION_DETAIL,
    getResumeId: () => sessionId,
    buildArgs,
    spawnOptions,
    onSpawned: (elapsedMs) => turnLatencies.push(elapsedMs),
    parseTurn
  });
}
const latencyMs = turnLatencies.reduce((sum, value) => sum + value, 0);
process.stdout.write(JSON.stringify({ transport, transcript: transcripts.join("\n\n"), events: allEvents, usage: { inputTokens, outputTokens, costUsd, latencyMs }, diagnostics }));
