#!/usr/bin/env node
import { join } from "node:path";
import { RUNNER_EVENT, TRANSPORT } from "../eval.js";
import { COMMAND_STATUS, DRIVER_EVENT, ENV, PROVIDER } from "../../../src/model.js";
import { compact, continuationCommand, continuationInstruction, runDoctor, readRunnerRequest, runDriver } from "./shared.js";

const CODEX_LABEL = "Codex";
const MISSING_THREAD_DETAIL = "Codex resume requires an explicit captured thread ID";
const PERMISSION_ARGS = [
  "--ignore-user-config",
  "--strict-config",
  "-c", 'approval_policy="never"',
  "-c", 'web_search="disabled"',
  "--sandbox", "workspace-write"
];

if (process.argv.includes("--doctor")) runDoctor(PROVIDER.CODEX);

const request = await readRunnerRequest<{ workspace: string; scenario: { turns: Array<{ input: string }> } }>();
const model = process.env[ENV.AIDLC_EVAL_MODEL];
const writableAgents = join(request.workspace, ".agents");
const allEvents: Array<Record<string, unknown>> = [];
const transcripts: string[] = [];
const diagnostics: string[] = [];
let threadId: string | undefined;

const buildArgs = ({ prompt, resumed, index }: { prompt: string; resumed: boolean; index: number }): string[] => {
  const args = resumed
    ? ["exec", ...PERMISSION_ARGS, "--add-dir", writableAgents, "--json", "--skip-git-repo-check", "-C", request.workspace, "resume", threadId!]
    : ["exec", ...PERMISSION_ARGS, "--add-dir", writableAgents, "--json", "--skip-git-repo-check", "--cd", request.workspace];
  if (model && !resumed && index === 0) args.push("--model", model);
  args.push(prompt);
  return args;
};

const parseTurn = (stdout: string, index: number): string | undefined => {
  let continuation: string | undefined;
  for (const line of stdout.split("\n").filter(Boolean)) {
    const event = JSON.parse(line) as Record<string, unknown>;
    allEvents.push(event);
    if (event.type === DRIVER_EVENT.THREAD_STARTED && typeof event.thread_id === "string") threadId = event.thread_id;
    const item = event.item as Record<string, unknown> | undefined;
    if (event.type === DRIVER_EVENT.ITEM_COMPLETED && item?.type === DRIVER_EVENT.AGENT_MESSAGE && typeof item.text === "string") {
      transcripts.push(item.text);
    }
    const itemEvent = event.type === DRIVER_EVENT.ITEM_STARTED || event.type === DRIVER_EVENT.ITEM_COMPLETED;
    if (itemEvent && item?.type === DRIVER_EVENT.WEB_SEARCH) allEvents.push({ type: RUNNER_EVENT.NETWORK, tool: DRIVER_EVENT.WEB_SEARCH });
    if (event.type === DRIVER_EVENT.ITEM_COMPLETED && item?.type === DRIVER_EVENT.COMMAND_EXECUTION) {
      const exitCode = item.exit_code;
      const status = item.status;
      const expectedContinuation = continuationCommand(item);
      allEvents.push({ type: RUNNER_EVENT.COMMAND, command: item.command, exitCode, status });
      if (expectedContinuation) {
        continuation = expectedContinuation;
        allEvents.push({ type: RUNNER_EVENT.CONTINUATION_GUARD, command: expectedContinuation });
        continue;
      }
      if ((typeof exitCode === "number" && exitCode !== 0) || status === COMMAND_STATUS.FAILED) {
        diagnostics.push(
          `commandFailed turn=${index + 1} exitCode=${String(exitCode ?? "unknown")} status=${String(status ?? "unknown")}`
          + ` command=${compact(item.command)} output=${compact(item.aggregated_output)}`
        );
      }
    }
  }
  return continuation;
};

const transport = runDriver({
  label: CODEX_LABEL,
  binary: PROVIDER.CODEX,
  workspace: request.workspace,
  turns: request.scenario.turns,
  instruction: continuationInstruction(),
  events: allEvents,
  diagnostics,
  missingResumeIdDetail: MISSING_THREAD_DETAIL,
  getResumeId: () => threadId,
  buildArgs,
  parseTurn
});
process.stdout.write(JSON.stringify({ transport, transcript: transcripts.join("\n\n"), events: allEvents, diagnostics }));
