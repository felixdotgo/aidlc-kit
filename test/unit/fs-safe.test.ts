import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const load = () => import(resolve("dist/assets/aidlc/scripts/lib/fs-safe.mjs"));
const scratch = () => mkdtempSync(join(tmpdir(), "fs-safe-"));

test("assertNoSymlinkPath refuses a symlinked component with the default and caller-provided messages", async () => {
  const { assertNoSymlinkPath, safeResolvedPath } = await load();
  const root = scratch();
  try {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    symlinkSync(join(root, "missing-target"), join(root, "dangling"));
    assert.throws(() => assertNoSymlinkPath(root, "link/file.json"), /^Error: State path crosses a symlink: link\/file\.json$/);
    assert.throws(() => assertNoSymlinkPath(root, "link/file.json", { message: "custom text" }), /^Error: custom text$/);
    assert.throws(
      () => assertNoSymlinkPath(root, "link/file.json", { message: (cursor: string) => `at ${cursor}` }),
      new RegExp(`^Error: at ${join(root, "link").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    );
    assert.throws(() => assertNoSymlinkPath(root, "dangling"), /crosses a symlink/);
    assert.doesNotThrow(() => assertNoSymlinkPath(root, "real/missing/file.json"));
    assert.equal(safeResolvedPath(root, "real/file.json"), join(resolve(root), "real/file.json"));
    assert.throws(() => safeResolvedPath(root, "link/file.json"), /crosses a symlink/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeAtomic writes content, honours the mode and leaves no temp file", async () => {
  const { writeAtomic } = await load();
  const root = scratch();
  try {
    const path = join(root, "nested", "file.json");
    writeAtomic(path, "first\n", { mode: 0o600 });
    assert.equal(readFileSync(path, "utf8"), "first\n");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    writeAtomic(path, Buffer.from("second"), { mode: 0o600 });
    assert.equal(readFileSync(path, "utf8"), "second");
    assert.deepEqual(readdirSync(join(root, "nested")), ["file.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeAtomic leaves no temp file and keeps the old content when it fails", async () => {
  const { writeAtomic } = await load();
  const root = scratch();
  try {
    const path = join(root, "dir", "file.json");
    writeAtomic(path, "old");
    mkdirSync(join(root, "target-dir"));
    assert.throws(() => writeAtomic(join(root, "target-dir"), "x"));
    assert.deepEqual(readdirSync(root).sort(), ["dir", "target-dir"]);
    assert.deepEqual(readdirSync(join(root, "target-dir")), []);
    assert.throws(() => writeAtomic(path, "new", { createDirectory: false, mode: Number.NaN }));
    assert.equal(readFileSync(path, "utf8"), "old");
    assert.deepEqual(readdirSync(join(root, "dir")), ["file.json"]);
    const missing = join(root, "absent", "file.json");
    assert.throws(() => writeAtomic(missing, "x", { createDirectory: false }), /ENOENT/);
    assert.equal(existsSync(join(root, "absent")), false);
    chmodSync(root, 0o700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("writeProjection replaces a file atomically without leaving a temp file", async () => {
  const { writeProjection } = await import("../../assets/aidlc/scripts/lib/fs-safe.mjs");
  const dir = mkdtempSync(join(tmpdir(), "aidlc-fs-projection-"));
  try {
    const target = join(dir, "nested", "view.json");
    writeProjection(target, "one");
    writeProjection(target, "two");
    assert.equal(readFileSync(target, "utf8"), "two");
    assert.deepEqual(readdirSync(join(dir, "nested")), ["view.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
