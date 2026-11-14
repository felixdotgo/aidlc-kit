/**
 * Guard: domain values come from the shared constants. A guarded value written as an inline string literal in a
 * comparison, membership list, assignment or default fails, unless it is an explicitly allowlisted exception.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildGuardedValues,
  findInlineLiterals,
  formatHits,
  listSources,
  readRepoFile,
  type GuardedValues,
  type LiteralHit
} from "./guard-support.js";

/** Synced copies of the lifecycle core inside the coordination service; the assets copy is the one that is scanned. */
const SERVICE_SYNCED =
  /^services\/aidlc-coordination\/src\/(?:constants\/|core\/|lifecycle-core\.mjs|store-sqlite\.mjs|fs-safe\.mjs|util\.mjs|mcp-client\.mjs)/;
const CONSTANT_DEFINITIONS = ["assets/aidlc/scripts/lib/constants/", "src/ui/ui-constants.ts"];

const scannedFiles = (): string[] =>
  [
    ...listSources("assets/aidlc/scripts", [".mjs"]),
    ...listSources("src", [".ts"]),
    ...listSources("services/aidlc-coordination/src", [".mjs"]),
    ...listSources("assets/ui", [".js"]),
    ...listSources("dev/evaluator", [".ts", ".mjs"])
  ].filter((file) => !SERVICE_SYNCED.test(file) && !CONSTANT_DEFINITIONS.some((definition) => file.startsWith(definition)));

interface Allowed {
  file: string;
  literal: string;
  /** Exact number of hits of this literal in this file; a change in either direction fails the guard. */
  count: number;
  reason: string;
}

/** Every exception, with the reason: the text merely coincides with a domain value. */
const ALLOWED: readonly Allowed[] = [
  { file: "assets/aidlc/scripts/lib/loop-env.mjs", literal: "ERROR", count: 1, reason: "printed severity label of an environment problem" },
  { file: "assets/aidlc/scripts/lib/loop-local-outcome.mjs", literal: "rejected", count: 1, reason: "Promise.allSettled result status" },
  { file: "assets/aidlc/scripts/lib/loop-local-workers.mjs", literal: "rejected", count: 2, reason: "Promise.allSettled result status" },
  { file: "assets/aidlc/scripts/lib/mcp-client.mjs", literal: "text", count: 1, reason: "MCP protocol content block type" },
  { file: "src/project-migration.ts", literal: "lead", count: 1, reason: "key of the legacy loop config being migrated" },
  { file: "src/ui/security.ts", literal: "none", count: 1, reason: "Sec-Fetch-Site header value" },
  { file: "src/ui/task-detail.ts", literal: "none", count: 2, reason: "dashboard GateDetail discriminant, not a gate" },
  { file: "dev/evaluator/release.ts", literal: "completed", count: 1, reason: "name of a field in the release report" }
];

const collectHits = (guarded: GuardedValues): Map<string, LiteralHit[]> => {
  const byFile = new Map<string, LiteralHit[]>();
  for (const file of scannedFiles()) {
    const hits = findInlineLiterals(readRepoFile(file), guarded);
    if (hits.length > 0) byFile.set(file, hits);
  }
  return byFile;
};

test("guard: no inline domain literal outside the explicit allowlist", () => {
  const guarded = buildGuardedValues();
  const problems: string[] = [];
  const unused = new Map(ALLOWED.map((entry) => [`${entry.file}\0${entry.literal}`, entry]));
  for (const [file, hits] of collectHits(guarded)) {
    const remaining: LiteralHit[] = [];
    const seen = new Map<string, number>();
    for (const hit of hits) {
      const key = `${file}\0${hit.literal}`;
      if (unused.has(key)) seen.set(key, (seen.get(key) ?? 0) + 1);
      else remaining.push(hit);
    }
    for (const [key, count] of seen) {
      const entry = unused.get(key) as Allowed;
      if (count !== entry.count) problems.push(`${file}: "${entry.literal}" allowlisted ${entry.count} time(s) but found ${count}`);
      unused.delete(key);
    }
    problems.push(...formatHits(file, remaining));
  }
  for (const entry of unused.values()) problems.push(`${entry.file}: stale allowlist entry for "${entry.literal}" (${entry.reason})`);
  assert.deepEqual(problems, [], `inline domain literals (use the shared constants):\n${problems.join("\n")}`);
});

test("guard: the guarded set covers the lifecycle, loop, runtime, service and CLI domains", () => {
  const guarded = buildGuardedValues();
  for (const value of ["blocked_on_user", "G0_confirm", "run_phase", "turn_start", "state_apply", "AIDLC_FLEET_TOKEN", "replaceState"]) {
    assert.ok(guarded.has(value), `${value} is guarded`);
  }
  assert.ok(guarded.size > 300, `guarded value count ${guarded.size}`);
});

test("guard: every allowlist entry names an existing file and a guarded literal", () => {
  const guarded = buildGuardedValues();
  for (const entry of ALLOWED) {
    assert.ok(scannedFiles().includes(entry.file), `${entry.file} is a scanned file`);
    assert.ok(guarded.has(entry.literal), `${entry.literal} is a guarded value`);
  }
});

test("detector: catches inline domain literals in comparison, case, membership and keyed assignment positions", () => {
  const guarded = buildGuardedValues();
  const literals = (code: string): string[] => findInlineLiterals(code, guarded).map((hit) => hit.literal);
  assert.deepEqual(literals('if (task.status === "blocked_on_user") {}'), ["blocked_on_user"]);
  assert.deepEqual(literals('if (a !== "blocked_on_user") {}'), ["blocked_on_user"]);
  assert.deepEqual(literals('if ("blocked_on_user" == a) {}'), ["blocked_on_user"]);
  assert.deepEqual(literals('switch (x) {\n  case "G1_review":\n    break;\n}'), ["G1_review"]);
  assert.deepEqual(literals('const ok = ["paused", "closed"].includes(status);'), ["paused", "closed"]);
  assert.deepEqual(literals('const set = new Set(["clarify", "plan"]);'), ["clarify", "plan"]);
  assert.deepEqual(literals('const task = { phase: "build", note: "x" };'), ["build"]);
  assert.deepEqual(literals('const next = { type: "turn_start" };'), ["turn_start"]);
  assert.deepEqual(literals('if (STATES.has("paused")) {}'), ["paused"]);
  assert.deepEqual(literals('if (seen.has(name)) {}'), []);
  assert.deepEqual(literals('const t = process.env["AIDLC_FLEET_TOKEN"];'), ["AIDLC_FLEET_TOKEN"]);
  assert.deepEqual(literals("const home = env.PATH;"), ["PATH"]);
  const [hit] = findInlineLiterals('\n\nif (s === "blocked_on_user") {}', guarded);
  assert.equal(hit?.line, 3);
  assert.match(formatHits("a.mjs", [hit as LiteralHit])[0] as string, /^a\.mjs:3: "blocked_on_user" \(comparison\) → TASK_STATUS\.BLOCKED_ON_USER$/);
});

test("detector: ignores platform literals, prose, types, constant definitions and named lists", () => {
  const guarded = buildGuardedValues();
  const literals = (code: string): string[] => findInlineLiterals(code, guarded).map((hit) => hit.literal);
  assert.deepEqual(literals('if (typeof x === "string") {}'), []);
  assert.deepEqual(literals('if (error.code === "ENOENT") {}'), []);
  assert.deepEqual(literals('if (process.platform === "win32") {}'), []);
  assert.deepEqual(literals('// the task is blocked_on_user until approved\nconst a = 1;'), []);
  assert.deepEqual(literals('/* status === "blocked_on_user" */\nconst a = 1;'), []);
  assert.deepEqual(literals('const message = "task is blocked_on_user now";'), []);
  assert.deepEqual(literals("const message = `status === \"blocked_on_user\" while waiting`;"), []);
  assert.deepEqual(literals('const rx = /status === "blocked_on_user"/;'), []);
  assert.deepEqual(literals('type Status = "blocked_on_user" | "active";'), []);
  assert.deepEqual(literals('export type Choice =\n  | "paused"\n  | "closed";'), []);
  assert.deepEqual(literals('interface Row {\n  status: "blocked_on_user";\n}'), []);
  assert.deepEqual(literals('const format: "markdown" | "json" = pick();'), []);
  assert.deepEqual(literals('export const TASK_STATUS = Object.freeze({\n  BLOCKED_ON_USER: "blocked_on_user",\n});'), []);
  assert.deepEqual(literals('const STATES = new Set(["paused", "closed"]);'), []);
  assert.deepEqual(literals('const label = status ?? "none";'), []);
  assert.deepEqual(literals("const text = `${a === TASK_STATUS.ACTIVE ? 1 : 2} blocked_on_user`;"), []);
});

test("detector: still matches a literal inside a template expression", () => {
  const guarded = buildGuardedValues();
  assert.deepEqual(findInlineLiterals('const t = `${s === "paused" ? 1 : 2}`;', guarded).map((hit) => hit.literal), ["paused"]);
});
