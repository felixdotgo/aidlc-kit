import { lstatSync, readFileSync } from "node:fs";
import { digestJson as digest } from "./util.mjs";
import { assertLoopPath } from "./loop-lease.mjs";
import { LOOP_MODE } from "./constants/index.mjs";
// File name kept from earlier versions; it now only reads the supervisor gate checkpoint.
const CHECKPOINT_MAX_BYTES = 16384;
const read = (path) => {
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > CHECKPOINT_MAX_BYTES) throw new Error("Unsafe local gate checkpoint");
  return JSON.parse(readFileSync(path, "utf8"));
};
/** Read the supervisor checkpoint and require it to match the review the host terminal is about to approve. */
export function readLocalGateCheckpoint(root, task) {
  const checkpoint = read(assertLoopPath(root, task.id, ".supervisor.json"));
  if (checkpoint?.version !== 1 || checkpoint.taskId !== task.id || checkpoint.authority !== LOOP_MODE.LOCAL || checkpoint.gate !== task.gate || checkpoint.phase !== task.phase || checkpoint.taskHash !== digest(task)) throw new Error("Supervisor gate checkpoint does not match current review");
  return checkpoint;
}
