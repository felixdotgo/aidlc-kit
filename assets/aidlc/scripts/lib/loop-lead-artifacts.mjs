import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACTS } from "./constants/index.mjs";
import { TASK_DATA_REL, taskArtifactRel } from "./core/paths.mjs";
import { resolveTaskDirName } from "./core/task-dir.mjs";
import { sha256 } from "./util.mjs";

const digest = (path) => {
  let stat;
  try { stat = lstatSync(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Unsafe lead artifact file");
  return sha256(readFileSync(path));
};
const syncDir = (dir) => { const fd = openSync(dir, "r"); try { fsyncSync(fd); } finally { closeSync(fd); } };
const hexOrNull = (x) => x === null || (typeof x === "string" && /^[a-f0-9]{64}$/.test(x));
const safeFile = (path) => { const stat = lstatSync(path); if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("Unsafe lead artifact journal"); };
function directory(root, id) {
  let cursor = root;
  for (const part of [...TASK_DATA_REL.split("/"), resolveTaskDirName(root, id)]) { cursor = join(cursor, part); const stat = lstatSync(cursor); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Unsafe lead artifact directory"); }
  return cursor;
}
/** Read the expected digest for a phase packet while holding the same lock. */
export function leadArtifactDigest({ root, taskId, task, name }) {
  if (!ARTIFACTS.includes(name) || task.artifacts?.[name] !== taskArtifactRel(resolveTaskDirName(root, taskId), name)) throw new Error("Invalid canonical artifact path");
  return digest(join(directory(root, taskId), `${name}.md`));
}
/** Must be called while holding the canonical state lock and supervisor fence. */
export async function recoverLeadArtifact({ root, taskId, task, assertOwned }) {
  let dir;
  try { dir = directory(root, taskId); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  const journal = join(dir, ".lead-artifact-journal.json");
  try { safeFile(journal); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  let entry; try { entry = JSON.parse(readFileSync(journal, "utf8")); } catch { throw new Error("Invalid lead artifact journal"); }
  if (!entry || entry.version !== 1 || !ARTIFACTS.includes(entry.name) || !hexOrNull(entry.before) || typeof entry.after !== "string" || !/^[a-f0-9]{64}$/.test(entry.after) || typeof entry.temp !== "string" || !/^\.lead-artifact-[0-9a-f-]{36}\.tmp$/.test(entry.temp) || task.artifacts?.[entry.name] !== taskArtifactRel(resolveTaskDirName(root, taskId), entry.name)) throw new Error("Invalid lead artifact journal");
  const target = join(dir, `${entry.name}.md`), temp = join(dir, entry.temp), current = digest(target);
  if (current !== entry.before && current !== entry.after) throw new Error("Lead artifact journal conflicts with current file; reconcile manually");
  await assertOwned();
  // Once the target contains the after digest the write committed. Otherwise the
  // intent was not committed; discard the temp so the original can be retried.
  try { safeFile(temp); unlinkSync(temp); } catch (error) { if (error.code !== "ENOENT") throw error; }
  unlinkSync(journal); syncDir(dir);
}
