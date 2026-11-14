/**
 * Copy manifest for the dependency-free lifecycle core that the coordination service ships verbatim.
 * `from` is a repo-relative source; `to` is repo-relative and written under `targetRoot`.
 * A directory entry is copied recursively.
 */
import { cpSync } from "node:fs";
import { join } from "node:path";

export const CORE_COPIES = Object.freeze([
  Object.freeze({ from: "assets/aidlc/scripts/lib/store.mjs", to: "services/aidlc-coordination/src/lifecycle-core.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/fs-safe.mjs", to: "services/aidlc-coordination/src/fs-safe.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/util.mjs", to: "services/aidlc-coordination/src/util.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/store-sqlite.mjs", to: "services/aidlc-coordination/src/store-sqlite.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/mcp-client.mjs", to: "services/aidlc-coordination/src/mcp-client.mjs" }),
  Object.freeze({ from: "assets/aidlc/scripts/lib/constants", to: "services/aidlc-coordination/src/constants" })
]);

export const copyCore = (targetRoot = ".") => {
  for (const { from, to } of CORE_COPIES) {
    cpSync(from, join(targetRoot, to), { recursive: true });
  }
};
