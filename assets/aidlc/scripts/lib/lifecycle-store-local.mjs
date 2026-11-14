/**
 * Local lifecycle store: the LifecycleStore port over the project's lifecycle state (load, save under the lock the caller holds).
 */
import { loadState, loadTask, nextAction, rebuildLessonIndex, renderViews, saveState } from "./runtime.mjs";
import { DIAGNOSTIC_CODE, LOOP_MODE } from "./constants/index.mjs";

/** Evidence source recorded by the local CLI when `evidence add` gets no --source. */
const LOCAL_EVIDENCE_SOURCE = "local Node.js script";
const STALE_LESSON_INDEX_HINT = "restore the damaged archive record from git history, then run state.mjs lesson rebuild";
const RENDER_FAILED_HINT = "fix the reported path, then run render.mjs <task-id>";

/**
 * Creates the local store for one project root. `warnings` collects non-fatal derived-step failures that the CLI prints.
 * @param {{ root: string, state?: object }} options a state that is already loaded may be passed in
 * @returns {import("./lifecycle-store.mjs").LifecycleStore & { warnings: object[] }}
 */
export const createLocalLifecycleStore = ({ root, state: loaded }) => {
  let state = loaded;
  const warnings = [];
  const derivedStep = (code, hint, step) => {
    try {
      step();
    } catch (error) {
      warnings.push({ code, message: error instanceof Error ? error.message : String(error), hint });
    }
  };
  return {
    policy: { evidenceSource: LOCAL_EVIDENCE_SOURCE },
    warnings,
    describe: () => ({ authority: LOOP_MODE.LOCAL }),
    load: () => {
      state ??= loadState(root);
      return { state };
    },
    loadTask: (id) => loadTask(root, id, state),
    beginUpdate: (id) => ({ state, task: state.tasks[id] }),
    nextAction: (task) => nextAction(task, root),
    saveTasks: (tasks, { rebuildLessons = false } = {}) => {
      const archived = saveState(root, state);
      if (rebuildLessons || archived.length) {
        derivedStep(DIAGNOSTIC_CODE.LESSON_INDEX_STALE, STALE_LESSON_INDEX_HINT, () => rebuildLessonIndex(root, state));
      }
      derivedStep(DIAGNOSTIC_CODE.RENDER_FAILED, RENDER_FAILED_HINT, () => renderViews(root, state, tasks.filter(Boolean)));
      const [task] = tasks;
      return { task, output: (extras = {}) => ({ result: { task, ...extras }, task }) };
    }
  };
};
