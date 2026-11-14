import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SAFE_PATH_STATUS, safeTaskPath, walkNoSymlinks } from "../../src/ui/files.js";

const withProject = (run: (root: string, outside: string) => void): void => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-ui-files-"));
  const outside = mkdtempSync(join(tmpdir(), "aidlc-ui-files-outside-"));
  try { run(root, outside); } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
};

test("safeTaskPath returns a valid nested path and reports a missing one", () => withProject((root) => {
  mkdirSync(join(root, ".agents/data/tasks/t1/runtime/workers"), { recursive: true });
  const found = safeTaskPath(root, "t1", "workers");
  assert.deepEqual(found, { status: SAFE_PATH_STATUS.OK, path: join(root, ".agents/data/tasks/t1/runtime/workers") });
  const missing = safeTaskPath(root, "t1", "workers", "nested", "deeper");
  assert.equal(missing.status, SAFE_PATH_STATUS.MISSING);
  assert.equal(missing.path, join(root, ".agents/data/tasks/t1/runtime/workers/nested/deeper"));
  assert.equal(safeTaskPath(root, "absent").status, SAFE_PATH_STATUS.MISSING);
}));

test("safeTaskPath rejects invalid ids, traversal and absolute ids", () => withProject((root) => {
  for (const id of ["", "..", "../x", "a/../b", "/etc", "a/b", "bad id"]) {
    assert.equal(safeTaskPath(root, id, "workers").status, SAFE_PATH_STATUS.INVALID_ID, id);
  }
}));

test("safeTaskPath refuses a symlinked intermediate directory and a symlinked final component", { skip: process.platform === "win32" }, () => withProject((root, outside) => {
  mkdirSync(join(root, ".agents/data/tasks"), { recursive: true });
  symlinkSync(outside, join(root, ".agents/data/tasks/linked"));
  const viaTaskDir = safeTaskPath(root, "linked", "workers");
  assert.equal(viaTaskDir.status, SAFE_PATH_STATUS.SYMLINK);
  assert.equal(viaTaskDir.path, join(root, ".agents/data/tasks/linked"));
  mkdirSync(join(root, ".agents/data/tasks/t2/runtime"), { recursive: true });
  symlinkSync(outside, join(root, ".agents/data/tasks/t2/runtime/workers"));
  assert.equal(safeTaskPath(root, "t2", "workers").status, SAFE_PATH_STATUS.SYMLINK);
  writeFileSync(join(outside, "assignments.json"), "{}");
  symlinkSync(join(outside, "assignments.json"), join(root, ".agents/data/tasks/t2/runtime/assignments.json"));
  assert.equal(safeTaskPath(root, "t2", "assignments.json").status, SAFE_PATH_STATUS.SYMLINK);
}));

test("walkNoSymlinks refuses a symlinked root-level component below the root", { skip: process.platform === "win32" }, () => withProject((root, outside) => {
  symlinkSync(outside, join(root, ".agents"));
  assert.equal(walkNoSymlinks(root, [".agents", "data"]).status, SAFE_PATH_STATUS.SYMLINK);
  assert.equal(walkNoSymlinks(root, ["plain", "file.json"]).status, SAFE_PATH_STATUS.MISSING);
}));
