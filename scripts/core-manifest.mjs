/**
 * Copy manifest for the dependency-free lifecycle core that the coordination service ships verbatim.
 * `from` is a repo-relative source; `to` is repo-relative and written under `targetRoot`.
 * A directory entry is copied recursively.
 */
import { cpSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export const CORE_COPIES = Object.freeze([
  Object.freeze({ from: "assets/aidlc/scripts/lib/store.mjs", to: "services/aidlc-coordination/src/lifecycle-core.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/fs-safe.mjs", to: "services/aidlc-coordination/src/fs-safe.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/util.mjs", to: "services/aidlc-coordination/src/util.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/store-sqlite.mjs", to: "services/aidlc-coordination/src/store-sqlite.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/mcp-client.mjs", to: "services/aidlc-coordination/src/mcp-client.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/constants", to: "services/aidlc-coordination/src/constants" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/core", to: "services/aidlc-coordination/src/core" })
]);

/**
 * Entries of `assets/aidlc/scripts/lib/` mirrored into `dist/assets/aidlc/scripts/lib/` for the compiled TypeScript facade
 * (it resolves `../../assets/aidlc/scripts/lib/store.mjs` and what `context-runtime.mjs` imports). A directory is copied recursively.
 */
export const DIST_MIRROR = Object.freeze([
  "store.mjs",
  "store-sqlite.mjs",
  "fs-safe.mjs",
  "util.mjs",
  "context-runtime.mjs",
  "cli.mjs",
  "task-runtime.mjs",
  "constants",
  "core"
]);

const DIST_MIRROR_SOURCE = "assets/aidlc/scripts/lib";
const DIST_MIRROR_TARGET = "dist/assets/aidlc/scripts/lib";

/** Copy every `DIST_MIRROR` entry from the asset library into the dist asset library. */
export const mirrorToDist = () => {
  for (const entry of DIST_MIRROR) {
    cpSync(join(DIST_MIRROR_SOURCE, entry), join(DIST_MIRROR_TARGET, entry), { recursive: true });
  }
};

/** Remove a destination directory before copying so files deleted from the source do not linger in the copy. */
const clearStaleDirectory = (from, target) => {
  if (statSync(from).isDirectory() && existsSync(target) && readdirSync(target).length > 0) {
    rmSync(target, { recursive: true, force: true });
  }
};

export const copyCore = (targetRoot = ".") => {
  for (const { from, to } of CORE_COPIES) {
    const target = join(targetRoot, to);
    clearStaleDirectory(from, target);
    cpSync(from, target, { recursive: true });
  }
};
