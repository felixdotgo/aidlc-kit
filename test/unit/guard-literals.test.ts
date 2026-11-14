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
  stripSource,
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
  { file: "src/installer.ts", literal: "legacy", count: 1, reason: "displayed schema label of a pre-manifest install" },
  { file: "src/installer.ts", literal: "none", count: 1, reason: "displayed schema label when nothing is installed" },
  { file: "src/ui/views/task-panels.ts", literal: "ERROR", count: 1, reason: "badge label text of a failing gate check" },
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

const detect = (code: string): string[] => findInlineLiterals(code, buildGuardedValues()).map((hit) => hit.literal);
const positions = (code: string): string[] => findInlineLiterals(code, buildGuardedValues()).map((hit) => hit.position);

test("detector: a return value or arrow body that is a domain value is a hit", () => {
  assert.deepEqual(detect('function f() {\n  return "blocked_on_user";\n}'), ["blocked_on_user"]);
  assert.deepEqual(detect('const f = () => "paused";'), ["paused"]);
  assert.deepEqual(detect('const f = (x) => { return "closed" }'), ["closed"]);
  assert.deepEqual(detect('function f() { return "Task is blocked_on_user"; }'), [], "message text is not a domain value");
  assert.deepEqual(detect('function f() { return "blocked_on_user" + suffix; }'), [], "a concatenation prefix is text");
});

test("detector: a call argument is a hit for domain-named callees, membership calls and identifier-like values", () => {
  assert.deepEqual(detect('setStatus(task, "done");'), ["done"]);
  assert.deepEqual(detect('if (modes.includes("fleet")) {}'), ["fleet"]);
  assert.deepEqual(detect('const i = modes.indexOf("fleet");'), ["fleet"]);
  assert.deepEqual(detect('emit("turn_start", payload);'), ["turn_start"]);
  assert.deepEqual(detect('console.log("done");'), [], "logging is not a domain call");
  assert.deepEqual(detect('const p = join(root, "state");'), [], "a path segment is not a domain value");
  assert.deepEqual(detect('throw new Error("blocked_on_user");'), []);
  assert.deepEqual(detect('const m = import("blocked_on_user");'), []);
  assert.deepEqual(detect('const m = require("fleet");'), []);
});

test("detector: both branches of a ternary are hits, even for plain words", () => {
  assert.deepEqual(detect('const mode = cond ? "local" : "fleet";'), ["local", "fleet"]);
  assert.deepEqual(detect("const mode = cond ? 'local' : 'fleet';"), ["local", "fleet"], "single quotes");
  assert.deepEqual(detect("const mode = cond ? 'local' : other;"), [], "a plain word next to an expression is display text");
  assert.deepEqual(detect('const o = { a: cond ? 1 : 2, b: "x" };'), []);
  assert.deepEqual(detect('const subject = id ? id.trim() : "update";'), [], "a plain word next to an expression is display text");
  assert.deepEqual(detect('const shown = ok ? "blocked_on_user" : name;'), ["blocked_on_user"], "an identifier-like value is a domain value anywhere");
  assert.deepEqual(detect('const o = cond?.value ?? "none";'), [], "optional chaining and nullish default are not ternaries");
});

test("detector: a substitution-free template literal is a string literal", () => {
  assert.deepEqual(detect("if (x === `done`) {}"), ["done"]);
  assert.deepEqual(detect("if (`done` === x) {}"), ["done"]);
  assert.deepEqual(detect("const m = `${a} done`;"), []);
  assert.deepEqual(detect("const m = `the task is done`;"), []);
  assert.deepEqual(detect("const m = tag`done`;"), [], "a tagged template is not a plain string");
});

test("detector: computed keys, bracket access and keyed property values are hits", () => {
  assert.deepEqual(detect('const o = { ["done"]: 1 };'), ["done"]);
  assert.deepEqual(detect('const o = { a: 1, ["done"]: 1 };'), ["done"]);
  assert.deepEqual(detect('const n = statusCounts["done"];'), ["done"]);
  assert.deepEqual(detect('const n = fields["done"];'), [], "a receiver that is not a domain table may use any key");
  assert.deepEqual(detect('type P = TaskState["done"];'), []);
  assert.deepEqual(detect('const p = (x: TaskState["done"]) => 1;'), [], "an indexed access type is not a lookup");
  assert.deepEqual(detect('setState("paused");'), [], "generic UI plumbing is not a domain callee");
  assert.deepEqual(detect('const t = { status: "done" };'), ["done"]);
  assert.deepEqual(detect('const t = { outcome: "done" };'), ["done"]);
  assert.deepEqual(detect('const t = { label: "done" };'), [], "an unrelated property name may hold text");
  assert.deepEqual(detect('const a = ["done"];'), [], "a one element array is not a computed key");
  assert.deepEqual(detect('f(x, ["done"]);'), []);
  assert.deepEqual(detect('const a = x["name"];'), []);
});

/** The same-length run of blanks a stripped regular expression leaves. */
const blanks = (text: string): string => " ".repeat(text.length);

test("stripSource: ++ and -- end an operand, so a following slash divides", () => {
  assert.equal(stripSource('a++ / 2; b = "x"; c = d / 3;'), 'a++ / 2; b = "x"; c = d / 3;');
  assert.equal(stripSource('a-- / 2; b = "x";'), 'a-- / 2; b = "x";');
  assert.equal(stripSource('x = y + /re"/.test(z);'), `x = y + ${blanks('/re"/')}.test(z);`, "a regex after a binary plus is still blanked");
  assert.equal(stripSource('i++; /a"b/.test(s);'), `i++; ${blanks('/a"b/')}.test(s);`, "a regex after a statement is still blanked");
});

test("stripSource: a slash after a block closing brace starts a regex, after an object literal it divides", () => {
  assert.equal(stripSource('if (a) {\n  b();\n}\n/x"y/.test(s);'), `if (a) {\n  b();\n}\n${blanks('/x"y/')}.test(s);`);
  assert.equal(stripSource('const n = { a: 1 }.a / 2; const s = "k"; const r = n / 4;'), 'const n = { a: 1 }.a / 2; const s = "k"; const r = n / 4;');
  assert.equal(stripSource('const t = `${a}/${b}`; const s = "k";'), 'const t = `${a} ${b}`; const s = "k";');
});
