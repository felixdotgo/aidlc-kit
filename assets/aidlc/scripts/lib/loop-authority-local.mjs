/**
 * The local loop authority: loop-owned tasks in the project's own lifecycle state, supervised by the isolated local supervisor.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { requireLocalAuthority } from "./authority.mjs";
import { loadLoopEnv } from "./loop-env.mjs";
import { readLoopRecord } from "./loop-runtime.mjs";
import { createIsolatedLocalSupervisor } from "./loop-supervisor-run-local.mjs";
import { byUpdatedAt, readIntakeRecord, resumeLoopTask, runIntake, stateError } from "./loop-authority-shared.mjs";
import { loadState, loadTask, nextAction } from "./store.mjs";
import { ID_PATTERN, LOOP_MODE, NEXT_ACTION, PROBLEM_LEVEL, TASK_STATUS } from "./constants/index.mjs";

const STATE_SCRIPT = ".agents/aidlc/scripts/state.mjs";
const EXEC_OPTIONS = { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" };
const LOOP_PREFIX = "loop: ";
const noop = () => {};

/** A task is loop-owned locally when it has an intake record or a loop run record. */
export function isLocalLoopOwned(root, taskId) {
  if (!ID_PATTERN.test(taskId ?? "")) return false;
  const record = readIntakeRecord(root, taskId);
  if (record) return record.authority !== LOOP_MODE.FLEET;
  return readLoopRecord(root, taskId) !== null;
}

/**
 * The two env-loading steps of a local loop, as injectable functions.
 * `prepare`: zero-config start (shell > AIDLC env file > provider-derived values); problems are printed, an incomplete env throws.
 * `intakeEnv`: the quiet variant intake uses so a model-derived title sees the configured lead model.
 */
export function createLocalEnvLoaders({ root, config, stderr = process.stderr }) {
  return {
    prepare() {
      const loaded = loadLoopEnv({ root, config });
      for (const problem of loaded.problems) {
        stderr.write(`${LOOP_PREFIX}${problem.level === PROBLEM_LEVEL.ERROR ? PROBLEM_LEVEL.ERROR : PROBLEM_LEVEL.WARNING}: ${problem.message}\n`);
      }
      if (!loaded.ok) throw new Error("environment is incomplete; fix the errors above (check with: aidlc-kit loop env)");
      Object.assign(process.env, loaded.applied);
    },
    intakeEnv() {
      Object.assign(process.env, loadLoopEnv({ root, config }).applied);
    },
  };
}

/**
 * Assemble the local authority (a LoopRunner without a ReviewPort).
 * `deriveIdentity(requirement, deriveModel)` supplies the intake identity; `prepare`/`intakeEnv` are the injected env loaders.
 * `validate()` is the strict roster/limits check; it runs lazily (after the env loaders) before every operation except `status`,
 * so the diagnostic `status` keeps working with an incomplete `loop` config.
 */
export function assembleLocalAuthority({
  root,
  agent,
  workers = {},
  workerTags = {},
  workerImages = {},
  limits,
  pollMs,
  models,
  supervisor = createIsolatedLocalSupervisor,
  deriveIdentity,
  prepare = noop,
  intakeEnv = noop,
  validate = noop,
} = {}) {
  requireLocalAuthority();
  const stateScript = join(root, STATE_SCRIPT);
  const owned = (id) => {
    try {
      return isLocalLoopOwned(root, id);
    } catch {
      return true;
    }
  };
  const actionableIds = (state, exceptId) => Object.values(state.tasks)
    .filter((task) => task.id !== exceptId && nextAction(task, root).classification === NEXT_ACTION.RUN_PHASE)
    .map((task) => task.id)
    .sort();
  const readTask = async (id) => loadTask(root, id);
  const strict = () => {
    validate();
    requireLocalAuthority();
  };
  const runState = (args) => {
    try {
      return execFileSync(process.execPath, [stateScript, ...args, "--root", root], EXEC_OPTIONS);
    } catch (error) {
      throw stateError(error);
    }
  };
  const intakePrimitives = {
    readTask,
    async listTakenIds() {
      const state = loadState(root);
      return [...Object.keys(state.tasks), ...Object.keys(state.archive ?? {})];
    },
    /** Interactive work keeps priority: intake refuses while a non-loop task is actionable. */
    assertIntakeAllowed({ taskId }) {
      const interactive = actionableIds(loadState(root), taskId).filter((id) => !owned(id));
      if (interactive.length) {
        throw new Error(`Task create is blocked while interactive work is actionable: ${interactive.join(", ")}. Finish or pause it before starting loop work`);
      }
    },
    async createTask({ taskId: id, title: taskTitle }) {
      const loopOwned = actionableIds(loadState(root)).filter((other) => owned(other));
      const switchFrom = loopOwned.length ? ["--switch-from", loopOwned.join(",")] : [];
      runState(["task", "create", id, "--title", taskTitle, ...switchFrom]);
    },
  };
  const resumePrimitives = {
    readTask,
    activate: (taskId) => JSON.parse(runState(["task", "status", taskId, "--status", TASK_STATUS.ACTIVE])),
  };
  return {
    mode: LOOP_MODE.LOCAL,
    isOwned: owned,
    review: undefined,
    async prepare() {
      prepare();
      strict();
    },
    async listActionable() {
      strict();
      return Object.values(loadState(root).tasks)
        .filter((task) => nextAction(task, root).classification === NEXT_ACTION.RUN_PHASE && owned(task.id))
        .sort(byUpdatedAt);
    },
    async runTask({ taskId, signal, cancelSignal, onEvent }) {
      strict();
      const run = supervisor({ root, taskId, agent, workers, workerTags, workerImages, limits, pollMs, models, signal, cancelSignal, untilStop: true, onEvent });
      return readLoopRecord(root, taskId) ? run.resume() : run.start();
    },
    async intake(input) {
      if (input?.deriveModel) intakeEnv();
      strict();
      return runIntake({ root, mode: LOOP_MODE.LOCAL, deriveIdentity, primitives: intakePrimitives }, input);
    },
    async resumeTask(taskId) {
      strict();
      return resumeLoopTask(taskId, resumePrimitives);
    },
    async status(taskId, { onEvent } = {}) {
      const run = await supervisor({ root, taskId, agent, workers, workerImages, onEvent });
      return run.status();
    },
  };
}
