import assert from "node:assert/strict";
import test from "node:test";
import { ARG_POLICY, argSpec, assertKnownOptions, INIT_FLAGS, mergeSpecs, parseArgs, rootArg, UNINSTALL_FLAGS, UPGRADE_FLAGS } from "../../src/cli/argv.js";

const SPEC = argSpec({ values: ["--root", "--port"], switches: ["--json", "--open"] });
const LOOP_ERROR = "Invalid or duplicate loop option";

type Case = {
  name: string;
  args: string[];
  policy: keyof typeof ARG_POLICY;
  error?: string;
  values?: Record<string, string>;
  switches?: string[];
  positionals?: string[];
};

const CASES: Case[] = [
  {
    name: "legacy: values, switches and positionals in any order",
    args: ["proj", "--port", "80", "--json", "more"],
    policy: "legacy",
    values: { "--port": "80" }, switches: ["--json"], positionals: ["proj", "more"],
  },
  { name: "legacy: unknown option", args: ["--bogus"], policy: "legacy", error: "Unknown option: --bogus" },
  { name: "legacy: missing value at the end", args: ["--root"], policy: "legacy", error: "--root requires a value" },
  { name: "legacy: value starting with --", args: ["--root", "--json"], policy: "legacy", error: "--root requires a value" },
  { name: "legacy: empty value is accepted", args: ["--root", ""], policy: "legacy", values: { "--root": "" }, positionals: [] },
  {
    name: "legacy: duplicate value keeps the first and skips the repeat unchecked",
    args: ["--root", "a", "--root"],
    policy: "legacy",
    values: { "--root": "a" },
  },
  { name: "legacy: duplicate switch is tolerated", args: ["--json", "--json"], policy: "legacy", switches: ["--json"] },
  { name: "legacy: single dash token is a positional", args: ["-x"], policy: "legacy", positionals: ["-x"] },
  { name: "legacyTolerant: unknown option is skipped", args: ["--bogus", "dir"], policy: "legacyTolerant", positionals: ["dir"] },
  { name: "launcher: unknown option", args: ["--bogus"], policy: "launcher", error: "Unknown loop option: --bogus" },
  { name: "launcher: bare token is unknown", args: ["dir"], policy: "launcher", error: "Unknown loop option: dir" },
  { name: "launcher: missing value", args: ["--root"], policy: "launcher", error: "--root requires a value" },
  { name: "launcher: value starting with --", args: ["--root", "--open"], policy: "launcher", error: "--root requires a value" },
  { name: "launcher: duplicate value", args: ["--root", "a", "--root", "b"], policy: "launcher", error: "--root requires a value" },
  {
    name: "launcher: empty value and duplicate switch are accepted",
    args: ["--root", "", "--open", "--open"],
    policy: "launcher",
    values: { "--root": "" }, switches: ["--open"],
  },
  { name: "loopForward: unknown option", args: ["--bogus"], policy: "loopForward", error: LOOP_ERROR },
  { name: "loopForward: bare token", args: ["dir"], policy: "loopForward", error: LOOP_ERROR },
  { name: "loopForward: missing value", args: ["--root"], policy: "loopForward", error: LOOP_ERROR },
  { name: "loopForward: value starting with --", args: ["--root", "--json"], policy: "loopForward", error: LOOP_ERROR },
  { name: "loopForward: empty value", args: ["--root", ""], policy: "loopForward", error: LOOP_ERROR },
  { name: "loopForward: duplicate value", args: ["--root", "a", "--root", "b"], policy: "loopForward", error: LOOP_ERROR },
  { name: "loopForward: duplicate switch", args: ["--json", "--json"], policy: "loopForward", error: LOOP_ERROR },
  {
    name: "loopForward: values and switches",
    args: ["--port", "5", "--open", "--json"],
    policy: "loopForward",
    values: { "--port": "5" }, switches: ["--open", "--json"],
  },
];

for (const item of CASES) {
  test(`parseArgs ${item.name}`, () => {
    const run = (): ReturnType<typeof parseArgs> => parseArgs(item.args, SPEC, ARG_POLICY[item.policy]);
    if (item.error !== undefined) {
      assert.throws(run, { message: item.error });
      return;
    }
    const parsed = run();
    assert.deepEqual(Object.fromEntries(parsed.values), item.values ?? {});
    assert.deepEqual([...parsed.switches], item.switches ?? []);
    assert.deepEqual(parsed.positionals, item.positionals ?? []);
  });
}

test("assertKnownOptions validates against a command spec", () => {
  assert.doesNotThrow(() => assertKnownOptions(["proj", "--agent", "codex", "--all", "--verbose"], INIT_FLAGS));
  assert.throws(() => assertKnownOptions(["--agent", "x"], UPGRADE_FLAGS), { message: "Unknown option: --agent" });
  assert.throws(() => assertKnownOptions(["--loop-mode"], UPGRADE_FLAGS), { message: "--loop-mode requires a value" });
  assert.throws(() => assertKnownOptions(["--force"], UNINSTALL_FLAGS), { message: "Unknown option: --force" });
});

test("rootArg takes the first positional, skipping the value of a value option", () => {
  assert.equal(rootArg(["--loop-mode", "local", "proj"]), "proj");
  assert.equal(rootArg(["--dry-run"], "fallback"), "fallback");
  assert.equal(rootArg(["a", "b"], ".", argSpec({})), "a");
  assert.equal(rootArg(["--port", "80", "dir"], ".", argSpec({ values: ["--port"] })), "dir");
});

test("mergeSpecs unions values and switches without duplicates", () => {
  const merged = mergeSpecs(SPEC, argSpec({ values: ["--root", "--host"], switches: ["--json", "--yes"] }));
  assert.deepEqual([...merged.values], ["--root", "--port", "--host"]);
  assert.deepEqual([...merged.switches], ["--json", "--open", "--yes"]);
});
