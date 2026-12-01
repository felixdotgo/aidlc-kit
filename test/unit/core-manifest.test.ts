/**
 * `scripts/core-manifest.mjs` is the single declaration behind the service copy and the dist mirror, and it resolves
 * every path from the script itself so the sync works from any working directory.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repoPath } from "./guard-support.js";

interface Manifest {
  CORE_COPIES: readonly { from: string; to: string }[];
  DIST_MIRROR: readonly string[];
  REPO_ROOT: string;
}

const MANIFEST_SCRIPT = "scripts/core-manifest.mjs";
const EXIT_OK = 0;
const SERVICE_SRC = "services/aidlc-coordination/src";
const LIB = "assets/aidlc/scripts/lib";

const manifest = (await import(pathToFileURL(repoPath(MANIFEST_SCRIPT)).href)) as Manifest;

const EXPECTED_CORE_COPIES = [
  { from: `${LIB}/store.mjs`, to: `${SERVICE_SRC}/lifecycle-core.mjs` },
  { from: `${LIB}/fs-safe.mjs`, to: `${SERVICE_SRC}/fs-safe.mjs` },
  { from: `${LIB}/util.mjs`, to: `${SERVICE_SRC}/util.mjs` },
  { from: `${LIB}/store-sqlite.mjs`, to: `${SERVICE_SRC}/store-sqlite.mjs` },
  { from: `${LIB}/mcp-client.mjs`, to: `${SERVICE_SRC}/mcp-client.mjs` },
  { from: `${LIB}/constants`, to: `${SERVICE_SRC}/constants` },
  { from: `${LIB}/core`, to: `${SERVICE_SRC}/core` }
];
const EXPECTED_DIST_MIRROR = [
  "store.mjs", "store-sqlite.mjs", "fs-safe.mjs", "util.mjs", "context-runtime.mjs", "cli.mjs", "task-runtime.mjs", "constants", "core"
];

/** Recursive listing of a file or directory with a sha256 per file. */
const fingerprint = (path: string): string[] => {
  if (!statSync(path).isDirectory()) return [`${path} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`];
  return readdirSync(path).sort().flatMap((name) => fingerprint(join(path, name)));
};

test("CORE_COPIES keeps its shape and content", () => {
  assert.deepEqual(manifest.CORE_COPIES, EXPECTED_CORE_COPIES);
  assert.ok(Object.isFrozen(manifest.CORE_COPIES));
});

test("DIST_MIRROR keeps its content", () => {
  assert.deepEqual([...manifest.DIST_MIRROR].sort(), [...EXPECTED_DIST_MIRROR].sort());
  assert.ok(Object.isFrozen(manifest.DIST_MIRROR));
});

test("the repository root is resolved from the script, not the working directory", () => {
  assert.equal(manifest.REPO_ROOT, repoPath("."));
});

test("the copy works from another working directory and reproduces every source in the target", () => {
  // The copy goes to a temporary target: copying into the repository while other test files read it would race.
  const elsewhere = mkdtempSync(join(tmpdir(), "aidlc-sync-core-cwd-"));
  const target = mkdtempSync(join(tmpdir(), "aidlc-sync-core-target-"));
  const script = `import { copyCore } from ${JSON.stringify(pathToFileURL(repoPath(MANIFEST_SCRIPT)).href)}; copyCore(${JSON.stringify(target)});`;
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: elsewhere, encoding: "utf8" });
    assert.equal(result.status, EXIT_OK, result.stderr);
    assert.deepEqual(readdirSync(elsewhere), [], "nothing is written relative to the working directory");
    for (const entry of manifest.CORE_COPIES) {
      assert.deepEqual(fingerprint(join(target, entry.to)).map((line) => line.replace(target, "")), fingerprint(repoPath(entry.from)).map((line) => line.replace(repoPath(entry.from), `/${entry.to}`)), entry.to);
    }
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});
