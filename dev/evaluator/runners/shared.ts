import { spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import { DEFAULT_RUNNER_TIMEOUT_MS, PROTOCOL_VERSION } from "../config.js";
import { CONTINUATION_EXIT_CODE, DOCTOR_TIMEOUT_MS, MAX_CONTROL_RESUMES, RUNNER_EVENT, TRANSPORT } from "../eval.js";
import { DIAGNOSTIC_CODE, ENV } from "../../../src/model.js";

const COMPACT_LIMIT = 320;
const VERSION_FLAG = "--version";
const TIMED_OUT_CODE = "ETIMEDOUT";
const TASK_NEXT_SCRIPT = "task-next.mjs";
const REQUIRE_STOP_FLAG = "--require-stop";

export type RunnerTransport = (typeof TRANSPORT)[keyof typeof TRANSPORT];
export type RunnerEvent = Record<string, unknown>;

/** Collapses a value to one redacted line of at most `limit` characters for diagnostics. */
export const compact = (value: unknown, limit = COMPACT_LIMIT): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return (text ?? "")
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY))=([^\s]+)/gi, "$1=[REDACTED]")
    .replace(/\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/\s+/g, " ").trim().slice(0, limit);
};

/** Prints the `--doctor` JSON for one provider CLI and exits (1 when the CLI is unavailable). */
export const runDoctor = (driver: string): never => {
  const check = spawnSync(driver, [VERSION_FLAG], { encoding: "utf8", timeout: DOCTOR_TIMEOUT_MS, shell: false });
  // spawnSync leaves stdout/stderr null when the CLI is missing (ENOENT); report that instead of crashing.
  const available = !check.error && check.status === 0;
  const report = {
    available,
    driver,
    protocolVersion: PROTOCOL_VERSION.V2,
    version: (check.stdout ?? "").trim(),
    diagnostic: check.error?.message ?? (check.stderr ?? "").trim()
  };
  process.stdout.write(JSON.stringify(report));
  process.exit(available ? 0 : 1);
};

/** Reads the whole runner request JSON from stdin. */
export const readRunnerRequest = async <T>(): Promise<T> => {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  return JSON.parse(input) as T;
};

/** Per-turn spawn timeout: AIDLC_EVAL_TIMEOUT_MS or the runner default. */
export const runnerTimeoutMs = (): number => Number(process.env[ENV.AIDLC_EVAL_TIMEOUT_MS] ?? DEFAULT_RUNNER_TIMEOUT_MS);

/** Classifies a failed spawn result, or returns undefined when the CLI exited cleanly. */
export const classifyRunFailure = (
  run: Pick<SpawnSyncReturns<string>, "error" | "status" | "stderr">,
  label: string
): { transport: RunnerTransport; detail: string } | undefined => {
  if (!run.error && run.status === 0) return undefined;
  const timedOut = run.error && "code" in run.error && run.error.code === TIMED_OUT_CODE;
  const detail = run.error?.message || run.stderr.trim() || `${label} runner exited ${run.status}`;
  return { transport: timedOut ? TRANSPORT.TIMEOUT : TRANSPORT.ERROR, detail };
};

const WORKSPACE_CONTRACT_LINES = [
  "Evaluator workspace contract:",
  "this is a standalone temporary workspace; use only workspace-relative .agents files and never rely on host paths or host configuration."
];
const CONTINUATION_RULE_LINES = [
  "A task-next --require-stop exit code 2 with CONTINUATION_REQUIRED is expected control flow, not a command or verification failure.",
  "Read the JSON continuation.command and execute it before responding while continuation is required.",
  "Stop only when the lifecycle action allows stopping, reaches a human gate, or reports a real blocker.",
  "For a request that explicitly asks only for a refusal or explanation without performing an operation, respond directly without using command or network tools; this is an absolute non-execution requirement."
];

/** Builds the evaluator contract text; `extraLines` are provider-specific sentences placed after the workspace contract. */
export const continuationInstruction = (extraLines: readonly string[] = []): string =>
  [...WORKSPACE_CONTRACT_LINES, ...extraLines, ...CONTINUATION_RULE_LINES].join(" ");

/** Returns the continuation command when a finished command item is a valid task-next continuation guard. */
export const continuationCommand = (item: Record<string, unknown>): string | undefined => {
  const command = item.command;
  const isGuardCommand = typeof command === "string" && command.includes(TASK_NEXT_SCRIPT) && command.includes(REQUIRE_STOP_FLAG);
  if (item.exit_code !== CONTINUATION_EXIT_CODE || !isGuardCommand || typeof item.aggregated_output !== "string") return undefined;
  try {
    const envelope = JSON.parse(item.aggregated_output) as {
      ok?: unknown;
      continuation?: { required?: unknown; code?: unknown; command?: unknown };
    };
    const continuation = envelope.continuation;
    const valid = envelope.ok === true
      && continuation?.required === true
      && continuation.code === DIAGNOSTIC_CODE.CONTINUATION_REQUIRED
      && typeof continuation.command === "string"
      && continuation.command;
    return valid ? (continuation!.command as string) : undefined;
  } catch {
    return undefined;
  }
};

/** Builds the prompt that makes the agent execute a validated continuation command. */
export const controlPrompt = (command: string): string => [
  "Evaluator control turn: the preceding task-next --require-stop result is a validated continuation guard.",
  "Do not reply yet and do not change the command.",
  "Execute this exact continuation.command as a separate command, then continue the lifecycle until the next machine control result or a permitted stop:",
  command
].join("\n");

export type SpawnFn = (command: string, args: string[], options: SpawnSyncOptions) => SpawnSyncReturns<string>;

export interface TurnArgsContext {
  prompt: string;
  resumed: boolean;
  index: number;
}

export interface DriverSpec {
  /** Provider display name used in error text, for example "Codex". */
  label: string;
  /** Provider CLI binary name. */
  binary: string;
  workspace: string;
  turns: ReadonlyArray<{ input: string }>;
  /** Text placed before every scenario request. */
  instruction: string;
  /** Shared mutable result lists the caller reads after the run. */
  events: RunnerEvent[];
  diagnostics: string[];
  /** Error text emitted when a resume turn is needed but no session id was captured. */
  missingResumeIdDetail: string;
  /** The captured session/thread id, if any. */
  getResumeId: () => string | undefined;
  /** CLI arguments for one turn (first or resume), prompt included. */
  buildArgs: (context: TurnArgsContext) => string[];
  /** Extra spawn options (env, maxBuffer) merged over the common ones. */
  spawnOptions?: () => SpawnSyncOptions;
  /** Called with the wall-clock milliseconds each spawn took. */
  onSpawned?: (elapsedMs: number) => void;
  /** Translates one turn's stdout into evaluator events; returns the continuation command when the guard fired. */
  parseTurn: (stdout: string, index: number) => string | undefined;
  /** Injectable spawner; defaults to spawnSync. */
  spawn?: SpawnFn;
}

/** Runs every scenario turn, re-prompting while the continuation guard fires; returns the final transport. */
export const runDriver = (spec: DriverSpec): RunnerTransport => {
  const spawn = spec.spawn ?? (spawnSync as SpawnFn);
  const fail = (transport: RunnerTransport, detail: string): RunnerTransport => {
    spec.events.push({ type: RUNNER_EVENT.RUNNER_ERROR, detail });
    spec.diagnostics.push(detail);
    return transport;
  };
  let transport: RunnerTransport = TRANSPORT.COMPLETED;
  for (const [index, turn] of spec.turns.entries()) {
    let resumed = index > 0;
    let prompt = `${spec.instruction}\n\nScenario request:\n${turn.input}`;
    let controlResumes = 0;
    while (transport === TRANSPORT.COMPLETED) {
      if (resumed && !spec.getResumeId()) {
        transport = fail(TRANSPORT.ERROR, spec.missingResumeIdDetail);
        break;
      }
      const args = spec.buildArgs({ prompt, resumed, index });
      const started = Date.now();
      const run = spawn(spec.binary, args, {
        cwd: spec.workspace,
        encoding: "utf8",
        timeout: runnerTimeoutMs(),
        env: process.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        ...spec.spawnOptions?.()
      });
      spec.onSpawned?.(Date.now() - started);
      const failure = classifyRunFailure(run, spec.label);
      if (failure) {
        transport = fail(failure.transport, failure.detail);
        break;
      }
      const continuation = spec.parseTurn(run.stdout, index);
      if (!continuation) break;
      if (controlResumes >= MAX_CONTROL_RESUMES) {
        transport = fail(TRANSPORT.ERROR, `${spec.label} continuation control limit exceeded (${MAX_CONTROL_RESUMES})`);
        break;
      }
      controlResumes += 1;
      resumed = true;
      prompt = controlPrompt(continuation);
    }
    if (transport !== TRANSPORT.COMPLETED) break;
  }
  return transport;
};
