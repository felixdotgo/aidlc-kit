/**
 * Thin typed facade over the canonical task-directory helpers (`assets/aidlc/scripts/lib/core/{paths,task-dir}.mjs`):
 * a task's directory is `<id>` or `<YYYYMMDD-HHmm>-<id>`, and every path built from a task id goes through here.
 */
import * as pathsModule from "../assets/aidlc/scripts/lib/core/paths.mjs";
import * as taskDirModule from "../assets/aidlc/scripts/lib/core/task-dir.mjs";

// allowJs infers types from the JS source; this facade owns the typing.
const paths: any = pathsModule;
const taskDir: any = taskDirModule;

/** Directory name of a task under `.agents/data/tasks`: the newest `<stamp>-<id>` one, else the one named like the id, else the id. */
export const resolveTaskDirName = (root: string, taskId: string): string => taskDir.resolveTaskDirName(root, taskId);
/** Absolute directory of a task. */
export const taskDirPath = (root: string, taskId: string): string => taskDir.taskDirPath(root, taskId);
/** True when `dirName` (a path segment of an artifact path) is a directory name that task `taskId` may have. */
export const isTaskDirOf = (dirName: string, taskId: string): boolean => paths.isTaskDirOf(dirName, taskId);
/** Project-relative artifact path of a task directory. */
export const taskArtifactRel = (dirName: string, artifact: string): string => paths.taskArtifactRel(dirName, artifact);
