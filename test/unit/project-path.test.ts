import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isRealPathInside, normalizeProjectRelative, resolveProjectPath, resolveProjectPathWithoutSymlinks } from "../../src/project-path.js";

test("project path helpers reject traversal and preserve contained paths", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-project-path-"));
  try {
    assert.equal(resolveProjectPath(root, ".agents/data/state/aidlc-state.json", "unsafe"), join(root, ".agents/data/state/aidlc-state.json"));
    for (const path of ["", "../outside", "/tmp/outside"]) assert.throws(() => resolveProjectPath(root, path, "unsafe"), /unsafe/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("project path helpers reject an existing symlink component", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-project-symlink-"));
  try {
    const outside = mkdtempSync(join(tmpdir(), "aidlc-project-outside-"));
    mkdirSync(join(root, ".agents/data"), { recursive: true });
    symlinkSync(outside, join(root, ".agents/data", "state"));
    assert.throws(() => resolveProjectPathWithoutSymlinks(root, ".agents/data/state/aidlc-state.json", "unsafe", "symlink"), /symlink/);
    rmSync(outside, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("normalizeProjectRelative rejects absolute and traversal paths and returns the normalized path", () => {
  assert.equal(normalizeProjectRelative("a/./b/../c", "unsafe"), join("a", "c"));
  for (const path of ["..", "../x", "a/../../x", "/etc/passwd"]) assert.throws(() => normalizeProjectRelative(path, "unsafe message"), /^Error: unsafe message$/);
});

test("isRealPathInside accepts nested real paths and refuses symlinks and the root itself", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-realpath-"));
  try {
    const outside = mkdtempSync(join(tmpdir(), "aidlc-realpath-outside-"));
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "dir", "file.md"), "x");
    symlinkSync(outside, join(root, "link"));
    symlinkSync(join(root, "dir", "file.md"), join(root, "filelink"));
    const real = realpathSync(root);
    assert.equal(isRealPathInside(real, join(root, "dir")), true);
    assert.equal(isRealPathInside(real, join(root, "dir", "file.md")), true);
    assert.equal(isRealPathInside(real, join(root, "link")), false);
    assert.equal(isRealPathInside(real, join(root, "filelink")), false);
    assert.equal(isRealPathInside(real, root), false);
    rmSync(outside, { recursive: true, force: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
