import { existsSync, lstatSync, readFileSync } from "node:fs";
import { writeAtomic } from "./fs-safe.mjs";
import { digestJson as digest } from "./util.mjs";
import { assertLoopPath } from "./loop-lease.mjs";
import { EVIDENCE_KIND, EVIDENCE_RESULT, LOOP_MODE } from "./constants/index.mjs";
const RECEIPT_MAX_BYTES = 16384;
const RECEIPT_FILE_MODE = 0o600;
const read = (path) => {
  const st = lstatSync(path);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size > RECEIPT_MAX_BYTES) throw new Error("Unsafe local gate receipt or checkpoint");
  return JSON.parse(readFileSync(path, "utf8"));
};
export function readLocalGateCheckpoint(root, task) {
  const checkpoint = read(assertLoopPath(root, task.id, ".supervisor.json"));
  if (checkpoint?.version !== 1 || checkpoint.taskId !== task.id || checkpoint.authority !== LOOP_MODE.LOCAL || checkpoint.gate !== task.gate || checkpoint.phase !== task.phase || checkpoint.taskHash !== digest(task)) throw new Error("Supervisor gate checkpoint does not match current review");
  return checkpoint;
}
/** Host gate process writes only after canonical approval is persisted. A crash
 * in between is intentionally fail-closed and requires manual reconciliation. */
export function writeLocalGateReceipt(root, checkpoint, task, reviewHash) {
  const path = assertLoopPath(root, task.id, ".gate-receipt.json");
  if (existsSync(path)) read(path);
  const receipt = { version: 1, taskId: task.id, gate: checkpoint.gate, checkpointHash: digest(checkpoint), taskHash: digest(task), reviewHash };
  writeAtomic(path, JSON.stringify(receipt), { mode: RECEIPT_FILE_MODE, createDirectory: false });
}
export async function verifyLocalGateReceipt({ root, checkpoint, snapshot }) {
  let receipt;
  try { receipt = read(assertLoopPath(root, checkpoint.taskId, ".gate-receipt.json")); } catch { return false; }
  const approved = snapshot?.task;
  const evidence = approved?.evidence?.slice(checkpoint.evidenceCount) ?? [];
  return receipt?.version === 1 && receipt.taskId === checkpoint.taskId && receipt.gate === checkpoint.gate && receipt.checkpointHash === digest(checkpoint) && receipt.taskHash === digest(approved) && typeof receipt.reviewHash === "string" && /^[a-f0-9]{64}$/.test(receipt.reviewHash) && evidence.some((item) => item.kind === EVIDENCE_KIND.APPROVAL && item.gate === checkpoint.gate && item.result === EVIDENCE_RESULT.PASS && item.source === `Trusted host terminal: approve (${receipt.reviewHash})`);
}
