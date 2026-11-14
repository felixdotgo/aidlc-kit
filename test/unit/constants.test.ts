import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import * as constants from "../../src/model/constants.js";
import { clientConstantsScript } from "../../src/ui/client-constants.js";

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

/** Every string-array `enum` found anywhere in a JSON document. */
const collectEnums = (node: unknown, found: string[][] = []): string[][] => {
  if (Array.isArray(node)) {
    for (const entry of node) collectEnums(entry, found);
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value) && value.every((item) => typeof item === "string")) found.push(value as string[]);
      else collectEnums(value, found);
    }
  }
  return found;
};

const schemaEnums = [
  ...collectEnums(readJson("assets/aidlc/schemas/state.schema.json")),
  ...collectEnums(readJson("assets/aidlc/schemas/config.schema.json"))
];
const sameList = (left: readonly string[], right: readonly string[]): boolean => left.length === right.length && left.every((item, index) => item === right[index]);
const hasEnum = (values: readonly string[]): boolean => schemaEnums.some((candidate) => sameList(candidate, values));

test("every schema enum with a constant equals the derived list in value and order", () => {
  const derived: Record<string, readonly string[]> = {
    TASK_TYPES: constants.TASK_TYPES,
    PHASES: constants.PHASES,
    GATES: constants.GATES,
    TASK_STATUSES: constants.TASK_STATUSES,
    LANGUAGES: constants.LANGUAGES,
    RISK_LEVELS: constants.RISK_LEVELS,
    HANDOFF_KINDS: constants.HANDOFF_KINDS,
    EVIDENCE_KINDS: constants.EVIDENCE_KINDS,
    EVIDENCE_RESULTS: constants.EVIDENCE_RESULTS,
    ITEM_STATUSES: constants.ITEM_STATUSES,
    DECISION_STATUSES: constants.DECISION_STATUSES,
    LESSON_DISPOSITIONS: constants.LESSON_DISPOSITIONS,
    PROVIDERS: constants.PROVIDERS,
    LOOP_MODES: constants.LOOP_MODES,
    STATE_MUTATION_MODES: constants.STATE_MUTATION_MODES
  };
  for (const [name, values] of Object.entries(derived)) assert.ok(hasEnum(values), `${name} has no identical schema enum: ${values.join(",")}`);
});

test("every exported domain object and list is frozen", () => {
  for (const [name, value] of Object.entries(constants)) {
    if (value && typeof value === "object" && !(value instanceof RegExp)) assert.ok(Object.isFrozen(value), `${name} must be frozen`);
  }
});

test("derived lists mirror their domain objects", () => {
  assert.deepEqual([...constants.PHASES], Object.values(constants.PHASE));
  assert.deepEqual([...constants.TERMINAL_TASK_STATUSES], ["done", "closed", "superseded"]);
  assert.deepEqual([...constants.CLOSED_TASK_STATUSES], ["closed", "superseded"]);
  assert.deepEqual([...constants.PROVIDERS], ["codex", "claude", "opencode"]);
  assert.equal(constants.COMPLETION_MARKER, "AI-DLC-ITEM-COMPLETE");
});

test("shared domains added for the file-local consolidation keep their derived lists", () => {
  const pairs: [Record<string, unknown>, readonly unknown[]][] = [
    [constants.HOLDER_KIND, constants.HOLDER_KINDS], [constants.HOLDER_ERROR_CODE, constants.HOLDER_ERROR_CODES],
    [constants.LOOP_RUN_MODE, constants.LOOP_RUN_MODES], [constants.LOOP_RESULT_STATUS, constants.LOOP_RESULT_STATUSES],
    [constants.GATE_VERDICT, constants.GATE_VERDICTS], [constants.LEGACY_FLEET_ACTION, constants.LEGACY_FLEET_ACTIONS],
    [constants.LOOP_EVENT, constants.LOOP_EVENTS], [constants.ENV_SOURCE, constants.ENV_SOURCES],
    [constants.PROBLEM_LEVEL, constants.PROBLEM_LEVELS], [constants.CLAIM_EFFECTIVE_STATE, constants.CLAIM_EFFECTIVE_STATES],
    [constants.LEASE_ENTRY_KIND, constants.LEASE_ENTRY_KINDS], [constants.LEASE_ENTRY_CATEGORY, constants.LEASE_ENTRY_CATEGORIES],
    [constants.MCP_TOOL, constants.MCP_TOOLS], [constants.STATE_COMMAND, constants.STATE_COMMANDS],
    [constants.STATE_OPERATION, constants.STATE_OPERATIONS], [constants.FLEET_COMMAND, constants.FLEET_COMMANDS],
    [constants.GIT_OPERATION_STATUS, constants.GIT_OPERATION_STATUSES], [constants.BOARD_STATUS, constants.BOARD_STATUSES],
    [constants.COMMENT_INTENT, constants.COMMENT_INTENTS], [constants.BOARD_COMMAND, constants.BOARD_COMMANDS],
    [constants.BOARD_EVENT, constants.BOARD_EVENTS], [constants.AUTHOR_TYPE, constants.AUTHOR_TYPES],
    [constants.WORK_ITEM_PROVIDER, constants.WORK_ITEM_PROVIDERS], [constants.WORK_ITEM_OPERATION, constants.WORK_ITEM_OPERATIONS],
    [constants.SERVICE_ERROR_CODE, constants.SERVICE_ERROR_CODES], [constants.ARTIFACT, constants.ARTIFACTS],
    [constants.CONTEXT_MODE, constants.CONTEXT_MODES], [constants.SUMMARY_SOURCE, constants.SUMMARY_SOURCES],
    [constants.MCP_DEPLOYMENT, constants.MCP_DEPLOYMENTS], [constants.MCP_BIND, constants.MCP_BINDS],
    [constants.FILE_OWNER, constants.FILE_OWNERS], [constants.INSTALL_FLOW, constants.INSTALL_FLOWS],
    [constants.MANIFEST_READ_STATUS, constants.MANIFEST_READ_STATUSES], [constants.TRACKER_PROVIDER, constants.TRACKER_PROVIDERS],
    [constants.TRACKER_WORKFLOW, constants.TRACKER_WORKFLOWS]
  ];
  for (const [domain, list] of pairs) {
    assert.ok(Object.isFrozen(domain) && Object.isFrozen(list));
    assert.deepEqual([...list], Object.values(domain));
  }
});

test("shared limits and values added for the file-local consolidation", () => {
  assert.deepEqual({ ...constants.CLAIM_LEASE_MS }, { MIN: 1000, MAX: 3600000, DEFAULT: 300000 });
  assert.deepEqual({ ...constants.REMOTE_LEASE_MS }, { MIN: 60000, MAX: 3600000, DEFAULT: 300000 });
  assert.deepEqual({ ...constants.MCP_POLL_MS }, { MIN: 1000, MAX: 3600000, DEFAULT: 30000 });
  assert.deepEqual({ ...constants.CONTEXT_MAX_CHARS }, { MIN: 4000, DEFAULT: 16000, MAX: 128000 });
  assert.deepEqual({ ...constants.PAGE_LIMIT }, { DEFAULT: 50, MAX: 100 });
  assert.deepEqual({ ...constants.OWNER_TOKEN_LENGTH }, { MIN: 32, MAX: 256 });
  assert.deepEqual([...constants.SUPPORTED_STATE_SCHEMA_VERSIONS], [1, 2, 3, 4]);
  assert.equal(constants.STATE_SCHEMA_VERSION, 4);
  assert.equal(constants.COMMAND_TIMEOUT_MS, 30000);
  assert.equal(constants.REQUIREMENT_MAX_BYTES, constants.UI_BODY_LIMIT_BYTES);
  assert.equal(constants.HTTP_STATUS.BAD_GATEWAY, 502);
});

test("every LOOP_EVENT key is the upper-snake of its value", () => {
  for (const [key, value] of Object.entries(constants.LOOP_EVENT)) assert.equal(key, value.toUpperCase(), key);
});

test("PHASE_GATE covers every phase and maps to a valid gate", () => {
  assert.deepEqual(Object.keys(constants.PHASE_GATE).sort(), [...constants.PHASES].sort());
  for (const phase of constants.PHASES) assert.ok((constants.GATES as readonly string[]).includes(constants.PHASE_GATE[phase]), phase);
});

test("ENV maps every name to itself", () => {
  for (const [key, value] of Object.entries(constants.ENV)) assert.equal(key, value);
});

test("isId accepts and rejects representative ids", () => {
  for (const id of ["a", "task-1", "A.b_c-9", "x".repeat(128)]) assert.equal(constants.isId(id), true, id);
  for (const id of ["", "-a", ".a", "a b", "a/b", "x".repeat(129), 5, null, undefined]) assert.equal(constants.isId(id), false, String(id));
});

const deeplyFrozen = (value: unknown): boolean => {
  if (!value || typeof value !== "object") return true;
  return Object.isFrozen(value) && Object.values(value).every(deeplyFrozen);
};

test("clientConstantsScript yields a deeply frozen window.AIDLC", () => {
  const fakeWindow: { AIDLC?: Record<string, unknown> } = {};
  new Function("window", clientConstantsScript())(fakeWindow);
  assert.ok(fakeWindow.AIDLC);
  assert.ok(deeplyFrozen(fakeWindow.AIDLC));
  assert.deepEqual(fakeWindow.AIDLC.TASK_STATUS, constants.TASK_STATUS);
  assert.equal(fakeWindow.AIDLC.UI_BODY_LIMIT_BYTES, constants.UI_BODY_LIMIT_BYTES);
  assert.deepEqual(fakeWindow.AIDLC.LOOP_EVENT, constants.LOOP_EVENT);
});

const filesUnder = (path: string): string[] => statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => filesUnder(join(path, name))) : [path];

test("every CORE_COPIES target is byte-identical to its source", async () => {
  const manifestUrl = pathToFileURL(join(process.cwd(), "scripts/core-manifest.mjs")).href;
  const { CORE_COPIES } = await import(manifestUrl) as { CORE_COPIES: readonly { from: string; to: string }[] };
  assert.ok(CORE_COPIES.length > 0);
  for (const { from, to } of CORE_COPIES) {
    for (const source of filesUnder(from)) {
      const target = join(to, source.slice(from.length));
      assert.ok(readFileSync(source).equals(readFileSync(target)), `${target} differs from ${source}`);
    }
    assert.deepEqual(filesUnder(to).length, filesUnder(from).length, `${to} has extra or missing files`);
  }
});
