/**
 * Copy manifest for the dependency-free lifecycle core that the coordination service ships verbatim.
 * `from` is a repo-relative source; `to` is repo-relative and written under `targetRoot`.
 * A directory entry is copied recursively. All paths resolve from the repository root, never the working directory.
 */
import { cpSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root, resolved from this script so every copy works from any working directory. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const LIB_SOURCE = "assets/aidlc/scripts/lib";
const SERVICE_TARGET = "services/aidlc-coordination/src";
const DIST_MIRROR_TARGET = "dist/assets/aidlc/scripts/lib";

/**
 * The one declaration of every entry of `assets/aidlc/scripts/lib/` that is copied. `name` is the entry under the library
 * (a directory is copied recursively); `service` is the target name inside the service `src/` when it ships there
 * (`true` keeps `name`); `dist` mirrors it into the dist asset library for the compiled TypeScript facade
 * (it resolves `../../assets/aidlc/scripts/lib/store.mjs` and what `context-runtime.mjs` imports).
 */
const LIB_ENTRIES = Object.freeze([
  Object.freeze({ name: "store.mjs", service: "lifecycle-core.mjs", dist: true }),
  Object.freeze({ name: "fs-safe.mjs", service: true, dist: true }),
  Object.freeze({ name: "util.mjs", service: true, dist: true }),
  Object.freeze({ name: "store-sqlite.mjs", service: true, dist: true }),
  Object.freeze({ name: "mcp-client.mjs", service: true, dist: false }),
  Object.freeze({ name: "context-runtime.mjs", service: false, dist: true }),
  Object.freeze({ name: "cli.mjs", service: false, dist: true }),
  Object.freeze({ name: "task-runtime.mjs", service: false, dist: true }),
  Object.freeze({ name: "constants", service: true, dist: true }),
  Object.freeze({ name: "core", service: true, dist: true })
]);

const serviceTargetName = (entry) => (entry.service === true ? entry.name : entry.service);

/** Repo-relative `{ from, to }` pairs the coordination service ships verbatim; a directory entry is copied recursively. */
export const CORE_COPIES = Object.freeze(
  LIB_ENTRIES.filter((entry) => entry.service).map((entry) =>
    Object.freeze({ from: `${LIB_SOURCE}/${entry.name}`, to: `${SERVICE_TARGET}/${serviceTargetName(entry)}` }))
);

/** Entries of `assets/aidlc/scripts/lib/` mirrored into `dist/assets/aidlc/scripts/lib/`. A directory is copied recursively. */
export const DIST_MIRROR = Object.freeze(LIB_ENTRIES.filter((entry) => entry.dist).map((entry) => entry.name));

/** Copy every `DIST_MIRROR` entry from the asset library into the dist asset library. */
export const mirrorToDist = () => {
  for (const entry of DIST_MIRROR) {
    cpSync(join(REPO_ROOT, LIB_SOURCE, entry), join(REPO_ROOT, DIST_MIRROR_TARGET, entry), { recursive: true });
  }
};

/** Remove a destination directory before copying so files deleted from the source do not linger in the copy. */
const clearStaleDirectory = (from, target) => {
  if (statSync(from).isDirectory() && existsSync(target) && readdirSync(target).length > 0) {
    rmSync(target, { recursive: true, force: true });
  }
};

/** Copy `CORE_COPIES` under `targetRoot` (absolute, or relative to the repository root; defaults to the repository root). */
export const copyCore = (targetRoot = REPO_ROOT) => {
  for (const { from, to } of CORE_COPIES) {
    const source = join(REPO_ROOT, from);
    const target = resolve(REPO_ROOT, targetRoot, to);
    clearStaleDirectory(source, target);
    cpSync(source, target, { recursive: true });
  }
};
