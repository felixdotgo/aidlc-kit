import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const scripts = resolve("dist/assets/.agents/aidlc/scripts");
const cli: any = await import(pathToFileURL(resolve(scripts, "lib/cli.mjs")).href);
const { ARG_POLICY, EXIT_CODE, FAIL_FORMAT, fail, failEntry, parseArguments } = cli;

const summarize = (parsed: any) => ({
  positionals: parsed.positionals,
  values: Object.fromEntries(parsed.values),
  flags: [...parsed.flags]
});

type ParseCase = { name: string; args: string[]; spec: any; expected?: any; error?: string };
const parseCases: ParseCase[] = [
  { name: "strict: pair, inline, boolean, positional", args: ["id", "--a", "x", "--b=y", "--f"], spec: { valueOptions: ["--a", "--b"], booleanOptions: ["--f"] }, expected: { positionals: ["id"], values: { "--a": "x", "--b": "y" }, flags: ["--f"] } },
  { name: "strict: terminator makes the rest positional", args: ["--a", "x", "--", "--b"], spec: { valueOptions: ["--a"] }, expected: { positionals: ["--b"], values: { "--a": "x" }, flags: [] } },
  { name: "strict: unknown", args: ["--z"], spec: { valueOptions: ["--a"] }, error: "Unknown option: --z" },
  { name: "strict: duplicate before missing value", args: ["--a", "x", "--a"], spec: { valueOptions: ["--a"] }, error: "Duplicate option: --a" },
  { name: "strict: missing value", args: ["--a"], spec: { valueOptions: ["--a"] }, error: "--a requires a value" },
  { name: "strict: option-like value", args: ["--a", "--b"], spec: { valueOptions: ["--a", "--b"] }, error: "--a requires a value" },
  { name: "strict: empty inline value", args: ["--a="], spec: { valueOptions: ["--a"] }, error: "--a requires a value" },
  { name: "strict: boolean with value", args: ["--f=1"], spec: { booleanOptions: ["--f"] }, error: "--f does not accept a value" },
  { name: "loose: interleaved positionals, empty value, unknown collected", args: ["a", "--x", "", "b", "--y", "z"], spec: { policy: ARG_POLICY.LOOSE_INTERLEAVED }, expected: { positionals: ["a", "b"], values: { "--x": "", "--y": "z" }, flags: [] } },
  { name: "loose: no inline values", args: ["--x=1", "v"], spec: { policy: ARG_POLICY.LOOSE_INTERLEAVED }, expected: { positionals: [], values: { "--x=1": "v" }, flags: [] } },
  { name: "loose: missing value", args: ["--x"], spec: { policy: ARG_POLICY.LOOSE_INTERLEAVED }, error: "Missing value for --x" },
  { name: "loose: option-like value", args: ["--x", "--y"], spec: { policy: ARG_POLICY.LOOSE_INTERLEAVED }, error: "Missing value for --x" },
  { name: "loose: missing value before duplicate", args: ["--x", "1", "--x"], spec: { policy: ARG_POLICY.LOOSE_INTERLEAVED }, error: "Missing value for --x" },
  { name: "loose: duplicate", args: ["--x", "1", "--x", "2"], spec: { policy: ARG_POLICY.LOOSE_INTERLEAVED }, error: "Duplicate option: --x" },
  { name: "leading: positionals then pairs", args: ["claim", "t", "i", "--worker", "w", "--paths", "--odd"], spec: { valueOptions: ["--worker", "--paths"], policy: ARG_POLICY.LEADING_POSITIONALS }, expected: { positionals: ["claim", "t", "i"], values: { "--worker": "w", "--paths": "--odd" }, flags: [] } },
  { name: "leading: positional after option", args: ["--worker", "w", "late"], spec: { valueOptions: ["--worker"], policy: ARG_POLICY.LEADING_POSITIONALS }, error: "Invalid option: late" },
  { name: "leading: missing value", args: ["--worker"], spec: { valueOptions: ["--worker"], policy: ARG_POLICY.LEADING_POSITIONALS }, error: "Invalid option: --worker" },
  { name: "leading: empty value", args: ["--worker", ""], spec: { valueOptions: ["--worker"], policy: ARG_POLICY.LEADING_POSITIONALS }, error: "Invalid option: --worker" },
  { name: "leading: duplicate", args: ["--worker", "a", "--worker", "b"], spec: { valueOptions: ["--worker"], policy: ARG_POLICY.LEADING_POSITIONALS }, error: "Invalid option: --worker" },
  { name: "leading: unknown is reported after malformed pairs", args: ["--bogus", "x", "--worker"], spec: { valueOptions: ["--worker"], policy: ARG_POLICY.LEADING_POSITIONALS }, error: "Invalid option: --worker" },
  { name: "leading: unknown", args: ["--bogus", "x"], spec: { valueOptions: ["--worker"], policy: ARG_POLICY.LEADING_POSITIONALS }, error: "Unknown option: --bogus" },
  { name: "leading: bare double dash is an unknown option", args: ["--", "x"], spec: { valueOptions: ["--worker"], policy: ARG_POLICY.LEADING_POSITIONALS }, error: "Unknown option: --" }
];
for (const entry of parseCases) {
  test(`parseArguments ${entry.name}`, () => {
    if (entry.error) assert.throws(() => parseArguments(entry.args, entry.spec), { message: entry.error });
    else assert.deepEqual(summarize(parseArguments(entry.args, entry.spec)), entry.expected);
  });
}

const capture = (run: () => void) => {
  const lines: string[] = [];
  const original = console.error;
  const previous = process.exitCode;
  console.error = (line: string) => { lines.push(line); };
  try { run(); } finally { console.error = original; }
  const exitCode = process.exitCode;
  process.exitCode = previous;
  return { lines, exitCode };
};

class HintError extends Error { hint = "try this"; }
class OtherError extends TypeError {}
const failCases = [
  { name: "json object, expected", error: new Error("boom"), options: undefined, line: JSON.stringify({ ok: false, error: { message: "boom" } }), code: EXIT_CODE.ERROR },
  { name: "json object, unexpected", error: new OtherError("odd"), options: { format: FAIL_FORMAT.JSON_OBJECT }, line: JSON.stringify({ ok: false, error: { message: "odd" } }), code: EXIT_CODE.UNEXPECTED },
  { name: "json object, string thrown", error: "plain", options: undefined, line: JSON.stringify({ ok: false, error: { message: "plain" } }), code: EXIT_CODE.UNEXPECTED },
  { name: "json object with hint", error: Object.assign(new Error("h"), { hint: "try this" }), options: undefined, line: JSON.stringify({ ok: false, error: { message: "h", hint: "try this" } }), code: EXIT_CODE.ERROR },
  { name: "json string compact", error: new Error("boom"), options: { format: FAIL_FORMAT.JSON_STRING }, line: JSON.stringify({ ok: false, error: "boom" }), code: EXIT_CODE.ERROR },
  { name: "json string with extra, indent and message", error: new Error("raw"), options: { format: FAIL_FORMAT.JSON_STRING, message: "shown", extra: { code: "C", currentRevision: undefined }, indent: 2 }, line: JSON.stringify({ ok: false, error: "shown", code: "C" }, null, 2), code: EXIT_CODE.ERROR },
  { name: "json string, unexpected still exits 1", error: new OtherError("odd"), options: { format: FAIL_FORMAT.JSON_STRING }, line: JSON.stringify({ ok: false, error: "odd" }), code: EXIT_CODE.ERROR },
  { name: "text", error: new Error("boom"), options: { format: FAIL_FORMAT.TEXT }, line: "boom", code: EXIT_CODE.ERROR },
  { name: "text with prefix", error: new OtherError("odd"), options: { format: FAIL_FORMAT.TEXT, prefix: "loop: " }, line: "loop: odd", code: EXIT_CODE.ERROR },
  { name: "custom exit codes", error: new OtherError("odd"), options: { format: FAIL_FORMAT.TEXT, exitCodes: { expected: 4, unexpected: 5 } }, line: "odd", code: 5 }
];
for (const entry of failCases) {
  test(`fail ${entry.name}`, () => {
    const { lines, exitCode } = capture(() => fail(entry.error, entry.options));
    assert.deepEqual(lines, [entry.line]);
    assert.equal(exitCode, entry.code);
  });
}

test("failEntry is the JSON object preset", () => {
  const { lines, exitCode } = capture(() => failEntry(new HintError("x")));
  assert.deepEqual(lines, [JSON.stringify({ ok: false, error: { message: "x", hint: "try this" } })]);
  assert.equal(exitCode, EXIT_CODE.ERROR);
});

test("exit codes are frozen and named", () => {
  assert.deepEqual({ ...EXIT_CODE }, { OK: 0, ERROR: 1, CONTINUATION_REQUIRED: 2, UNEXPECTED: 3, INTERRUPTED: 130 });
  assert.ok(Object.isFrozen(EXIT_CODE));
});

const runScript = (script: string, args: string[], cwd: string) => spawnSync(process.execPath, [resolve(scripts, script), ...args], { cwd, encoding: "utf8" });

test("scripts keep their error contracts", async () => {
  const cwd = await mkdtemp(resolve(tmpdir(), "aidlc-script-cli-"));
  try {
    const state = runScript("state.mjs", ["task", "--bogus"], cwd);
    assert.equal(state.status, EXIT_CODE.ERROR);
    assert.deepEqual(JSON.parse(state.stderr), { ok: false, error: { message: "Unknown option: --bogus" } });

    const remote = runScript("remote-state.mjs", ["task", "next", "x", "--epoch"], cwd);
    assert.equal(remote.status, EXIT_CODE.ERROR);
    const remoteError = JSON.parse(remote.stderr);
    assert.equal(remoteError.ok, false);
    assert.equal(typeof remoteError.error, "string");

    const assignment = runScript("assignment.mjs", ["show", "t", "--worker"], cwd);
    assert.equal(assignment.status, EXIT_CODE.ERROR);
    assert.equal(assignment.stderr, "Invalid option: --worker\n");
    const unknown = runScript("assignment.mjs", ["show", "t", "--bogus", "v"], cwd);
    assert.equal(unknown.stderr, "Unknown option: --bogus\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
