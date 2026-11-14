import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";

const DIST_ROOT = "dist";
const MODULE_SUFFIX = ".mjs";
const DECLARATION_SUFFIX = ".d.mts";
const ASSET_SOURCE_ROOT = "assets/aidlc";
/** dist prefixes whose files are copied verbatim from a different repo-relative prefix. */
const DIST_TO_SOURCE_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["dist/assets/.agents/aidlc/", `${ASSET_SOURCE_ROOT}/`],
  ["dist/assets/aidlc/", `${ASSET_SOURCE_ROOT}/`],
  ["dist/services/aidlc-coordination/", "services/aidlc-coordination/"]
];

const walk = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });

const sourceFor = (distPath: string): string | undefined => {
  const normalized = relative(".", distPath).split("\\").join("/");
  const mapping = DIST_TO_SOURCE_PREFIXES.find(([prefix]) => normalized.startsWith(prefix));
  return mapping ? mapping[1] + normalized.slice(mapping[0].length) : undefined;
};

test("dist emits no .d.mts declaration files", () => {
  assert.deepEqual(walk(DIST_ROOT).filter((path) => path.endsWith(DECLARATION_SUFFIX)), []);
});

test("every shipped .mjs under dist is byte-identical to its source", () => {
  const files = walk(DIST_ROOT).filter((path) => path.endsWith(MODULE_SUFFIX));
  const mapped = files.map((path) => ({ path, source: sourceFor(path) })).filter((entry) => entry.source !== undefined);
  assert.ok(mapped.length > 0);
  const different = mapped.filter(({ path, source }) => !existsSync(source!) || !readFileSync(path).equals(readFileSync(source!)));
  assert.deepEqual(different.map((entry) => entry.path), []);
});
