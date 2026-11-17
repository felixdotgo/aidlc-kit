/**
 * Guard: module layering, import cycles, the verbatim service copies of the lifecycle core, and line length.
 */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildImportGraph,
  findCycle,
  importRefs,
  listFiles,
  listSources,
  readRepoFile,
  repoPath,
  resolveImport,
  stripSource
} from "./guard-support.js";

const SCRIPTS = "assets/aidlc/scripts";
const LIB = `${SCRIPTS}/lib`;
const CONSTANTS = `${LIB}/constants`;
const CORE = `${LIB}/core`;
const SERVICE = "services/aidlc-coordination/src";
const MAX_LINE_LENGTH = 160;
const NODE_PREFIX = "node:";
const DATABASE_DRIVERS = ["pg", "better-sqlite3", "node:sqlite"];

const mjsIn = (directory: string): string[] => listSources(directory, [".mjs"]);
const isEntryScript = (file: string): boolean => file.startsWith(`${SCRIPTS}/`) && !file.slice(SCRIPTS.length + 1).includes("/");
const inside = (file: string, directory: string): boolean => file.startsWith(`${directory}/`);

/** Violations of an import rule: every static import of the files for which `forbidden` returns a reason. */
type ImportRule = (file: string, specifier: string, target: string | undefined) => string | undefined;

const importViolations = (files: readonly string[], forbidden: ImportRule): string[] => {
  const problems: string[] = [];
  for (const file of files) {
    for (const { specifier } of importRefs(readRepoFile(file))) {
      const reason = forbidden(file, specifier, resolveImport(file, specifier));
      if (reason) problems.push(`${file} imports "${specifier}": ${reason}`);
    }
  }
  return problems;
};

const allowedTargets = (allowed: readonly string[]) => (_file: string, specifier: string, target: string | undefined): string | undefined => {
  if (specifier.startsWith(NODE_PREFIX)) return allowed.includes(NODE_PREFIX) ? undefined : "node built-ins are not allowed here";
  if (target === undefined) return "package imports are not allowed here";
  return allowed.some((entry) => (entry.endsWith("/") ? target.startsWith(entry) : target === entry)) ? undefined : `outside ${allowed.join(", ")}`;
};

test("guard: constants import nothing outside their own directory", () => {
  const files = mjsIn(CONSTANTS);
  assert.ok(files.length >= 8);
  assert.deepEqual(importViolations(files, allowedTargets([`${CONSTANTS}/`])), []);
});

test("guard: the lifecycle core imports only core, constants, fs-safe, util, store-sqlite and node built-ins", () => {
  const files = mjsIn(CORE);
  assert.ok(files.length >= 15);
  const allowed = [`${CORE}/`, `${CONSTANTS}/`, `${LIB}/fs-safe.mjs`, `${LIB}/util.mjs`, `${LIB}/store-sqlite.mjs`, NODE_PREFIX];
  assert.deepEqual(importViolations(files, allowedTargets(allowed)), []);
});

test("guard: fs-safe and util import only node built-ins and constants", () => {
  const files = [`${LIB}/fs-safe.mjs`, `${LIB}/util.mjs`];
  assert.deepEqual(importViolations(files, allowedTargets([`${CONSTANTS}/`, NODE_PREFIX])), []);
});

test("guard: no library module imports an entry script", () => {
  const violations = importViolations(mjsIn(LIB), (_file, _specifier, target) =>
    target && isEntryScript(target) ? "library code must not depend on an entry script" : undefined);
  assert.deepEqual(violations, []);
});

test("guard: no library module imports from src/ (the TypeScript CLI)", () => {
  const violations = importViolations(mjsIn(LIB), (_file, _specifier, target) =>
    target && target.startsWith("src/") ? "assets are installed standalone" : undefined);
  assert.deepEqual(violations, []);
});

const assertAcyclic = (files: readonly string[], label: string): void => {
  assert.ok(files.length > 3, `${label} has files`);
  const cycle = findCycle(buildImportGraph(files));
  assert.equal(cycle, undefined, `${label} import cycle: ${cycle?.join(" → ")}`);
};

test("guard: no import cycles among the asset library modules", () => {
  assertAcyclic(mjsIn(LIB), "assets/aidlc/scripts/lib");
});

test("guard: no import cycles among the coordination service modules", () => {
  assertAcyclic(mjsIn(SERVICE), SERVICE);
});

test("guard: no import cycles among the dashboard modules (type-only imports are erased and ignored)", () => {
  assertAcyclic(listSources("src/ui", [".ts"]), "src/ui");
});

test("guard: service domain code is free of drivers, the store layer and process.env", () => {
  const files = mjsIn(`${SERVICE}/domain`);
  assert.ok(files.length >= 4);
  const violations = importViolations(files, (_file, specifier, target) => {
    if (DATABASE_DRIVERS.includes(specifier)) return "the domain must not know a database driver";
    if (target && inside(target, `${SERVICE}/store`)) return "the domain must not import the store layer";
    return undefined;
  });
  for (const file of files) if (/\bprocess\.env\b/.test(stripSource(readRepoFile(file)))) violations.push(`${file} reads process.env`);
  assert.deepEqual(violations, []);
});

test("guard: service use cases do not import the store layer", () => {
  const files = mjsIn(`${SERVICE}/usecases`);
  assert.ok(files.length >= 5);
  const violations = importViolations(files, (_file, _specifier, target) =>
    target && inside(target, `${SERVICE}/store`) ? "use cases receive the transaction port instead" : undefined);
  assert.deepEqual(violations, []);
});

/** Views that currently reach outside pure rendering. Each entry is a leftover to remove, not an endorsement. */
const IMPURE_VIEW_ALLOWLIST: readonly { file: string; specifier: string; reason: string }[] = [
  {
    file: "src/ui/views/layout.ts",
    specifier: "../daemon.js",
    reason: "leftover, to fix: the header pill calls daemonStatus/daemonHealth (file system reads); the caller should pass the daemon summary in"
  }
];

test("guard: dashboard views are pure renderers (no node:fs, node:child_process or the daemon)", () => {
  const files = listSources("src/ui/views", [".ts"]);
  assert.ok(files.length >= 5);
  const allowed = new Set(IMPURE_VIEW_ALLOWLIST.map((entry) => `${entry.file}\0${entry.specifier}`));
  const used = new Set<string>();
  const violations = importViolations(files, (file, specifier, target) => {
    const impure = specifier === "node:fs" || specifier === "fs" || specifier === "node:child_process" || target === "src/ui/daemon.ts";
    if (!impure) return undefined;
    const key = `${file}\0${specifier}`;
    if (allowed.has(key)) {
      used.add(key);
      return undefined;
    }
    return "views must not touch the file system, child processes or the daemon";
  });
  for (const key of allowed) if (!used.has(key)) violations.push(`stale view allowlist entry ${key.replace("\0", " ")}`);
  assert.deepEqual(violations, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Verbatim copies
// ---------------------------------------------------------------------------------------------------------------------

const filesOf = (path: string): string[] => (statSync(repoPath(path)).isDirectory() ? listFiles(path).map((file) => file.slice(path.length + 1)) : [""]);
const joinPath = (base: string, relative: string): string => (relative === "" ? base : `${base}/${relative}`);
const bytesOf = (path: string, relative: string): Buffer => readFileSync(repoPath(relative === "" ? path : `${path}/${relative}`));

test("guard: every CORE_COPIES pair is byte-identical with no extra file on the service side", async () => {
  const { CORE_COPIES } = (await import(pathToFileURL(repoPath("scripts/core-manifest.mjs")).href)) as { CORE_COPIES: { from: string; to: string }[] };
  assert.ok(CORE_COPIES.length >= 7);
  const problems: string[] = [];
  for (const { from, to } of CORE_COPIES) {
    const sourceFiles = filesOf(from);
    const targetFiles = filesOf(to);
    for (const extra of targetFiles.filter((file) => !sourceFiles.includes(file))) problems.push(`${to}/${extra} has no source in ${from}`);
    for (const file of sourceFiles) {
      if (!targetFiles.includes(file)) problems.push(`${to}/${file} is missing`);
      else if (!bytesOf(from, file).equals(bytesOf(to, file))) {
        problems.push(`${joinPath(to, file)} differs from ${joinPath(from, file)}; run node scripts/sync-core.mjs`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Line length
// ---------------------------------------------------------------------------------------------------------------------

/** Lines longer than the limit that are human text. Key: file, then the 1-based line number. */
const LONG_LINE_ALLOWLIST: readonly { file: string; line: number; reason: string }[] = [
  { file: `${CONSTANTS}/cli.mjs`, line: 90, reason: "one user-facing explanation sentence, kept on one line" }
];

test(`guard: refactored modules have no line longer than ${MAX_LINE_LENGTH} characters`, () => {
  const files = [...mjsIn(CONSTANTS), ...mjsIn(CORE), ...mjsIn(`${SERVICE}/domain`), ...mjsIn(`${SERVICE}/usecases`), ...mjsIn(`${SERVICE}/store`)];
  assert.ok(files.length > 30);
  const allowed = new Set(LONG_LINE_ALLOWLIST.map((entry) => `${entry.file}:${entry.line}`));
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const file of files) {
    readRepoFile(file).split("\n").forEach((text, index) => {
      if (text.length <= MAX_LINE_LENGTH) return;
      const key = `${file}:${index + 1}`;
      if (allowed.has(key)) seen.add(key);
      else problems.push(`${key} is ${text.length} characters`);
    });
  }
  for (const key of allowed) if (!seen.has(key)) problems.push(`stale long-line allowlist entry ${key}`);
  assert.deepEqual(problems, []);
});

// ---------------------------------------------------------------------------------------------------------------------
// Self-tests of the helpers
// ---------------------------------------------------------------------------------------------------------------------

test("detector: import parsing and cycle search", () => {
  const source = [
    'import a from "./a.mjs";',
    'import { b } from "node:fs";',
    'export * from "./c.mjs";',
    'import type { T } from "./t.js";',
    '// import x from "./no.mjs";',
    'import "./side.mjs";'
  ].join("\n");
  const refs = importRefs(source);
  assert.deepEqual(refs.map((ref) => ref.specifier), ["./a.mjs", "node:fs", "./c.mjs", "./t.js", "./side.mjs"]);
  assert.deepEqual(refs.map((ref) => ref.typeOnly), [false, false, false, true, false]);
  assert.deepEqual(findCycle(new Map([["a", ["b"]], ["b", ["c"]], ["c", ["a"]]])), ["a", "b", "c", "a"]);
  assert.equal(findCycle(new Map([["a", ["b"]], ["b", []]])), undefined);
});
