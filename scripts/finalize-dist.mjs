/**
 * Post-`tsc` step: with `allowJs`, tsc re-emits every imported `.mjs` (reformatted) and a `.d.mts` for each.
 * Restore the verbatim copies from the manifests and drop the emitted declarations so dist ships byte-identical scripts.
 */
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { copyCore, mirrorToDist, REPO_ROOT } from "./core-manifest.mjs";

const DIST_ROOT = join(REPO_ROOT, "dist");
const EMITTED_DECLARATION_SUFFIX = ".d.mts";

/** Delete every emitted `.d.mts` under `directory`. */
const removeEmittedDeclarations = (directory) => {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      removeEmittedDeclarations(path);
    } else if (entry.name.endsWith(EMITTED_DECLARATION_SUFFIX)) {
      rmSync(path);
    }
  }
};

mirrorToDist();
copyCore(DIST_ROOT);
removeEmittedDeclarations(DIST_ROOT);
