/**
 * Guard: every `enum` in the shipped JSON schemas equals the derived list of its shared constant, in value and order,
 * and the known gaps between the state schema and the code are pinned so they cannot change unnoticed.
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as constants from "../../src/model.js";
import { readRepoFile } from "./guard-support.js";

const SCHEMA_DIRECTORY = "assets/aidlc/schemas";
const SCHEMAS = ["state", "config", "manifest", "adapter"] as const;
type SchemaName = (typeof SCHEMAS)[number];
type Pointers = Readonly<Record<string, string>>;

const constantLists = constants as unknown as Record<string, readonly unknown[] | undefined>;

const readSchema = (name: SchemaName): unknown => JSON.parse(readRepoFile(`${SCHEMA_DIRECTORY}/${name}.schema.json`));

/** Every `enum` in a schema document as `JSON pointer of the keyword → values`. */
const collectEnums = (node: unknown, pointer: string, found: Map<string, readonly unknown[]>): Map<string, readonly unknown[]> => {
  if (Array.isArray(node)) {
    node.forEach((entry, index) => collectEnums(entry, `${pointer}/${index}`, found));
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && Array.isArray(value)) found.set(`${pointer}/enum`, value);
      else collectEnums(value, `${pointer}/${key}`, found);
    }
  }
  return found;
};

/** Schema enum pointer -> exported constant list it must equal. */
const MAPPED: Readonly<Record<SchemaName, Pointers>> = {
  state: {
    "/$defs/task/properties/type/enum": "TASK_TYPES",
    "/$defs/task/properties/phase/enum": "PHASES",
    "/$defs/task/properties/gate/enum": "GATES",
    "/$defs/task/properties/status/enum": "TASK_STATUSES",
    "/$defs/task/properties/language/enum": "LANGUAGES",
    "/$defs/task/properties/risk/enum": "RISK_LEVELS",
    "/$defs/task/properties/track/enum": "TASK_TRACKS",
    "/$defs/task/allOf/2/if/properties/status/enum": "CLOSED_TASK_STATUSES",
    "/$defs/archiveSummary/properties/type/enum": "TASK_TYPES",
    "/$defs/archiveSummary/properties/phase/enum": "PHASES",
    "/$defs/archiveSummary/properties/gate/enum": "GATES",
    "/$defs/archiveSummary/properties/status/enum": "TERMINAL_TASK_STATUSES",
    "/$defs/archiveSummary/properties/risk/enum": "RISK_LEVELS",
    "/$defs/handoff/properties/kind/enum": "HANDOFF_KINDS",
    "/$defs/lessonDisposition/properties/status/enum": "LESSON_DISPOSITIONS",
    "/$defs/decision/properties/status/enum": "DECISION_STATUSES",
    "/$defs/executionTask/properties/status/enum": "ITEM_STATUSES",
    "/$defs/evidence/properties/kind/enum": "EVIDENCE_KINDS",
    "/$defs/evidence/properties/gate/enum": "GATES",
    "/$defs/evidence/properties/result/enum": "EVIDENCE_RESULTS"
  },
  config: {
    "/properties/risk/properties/default/enum": "RISK_LEVELS",
    "/properties/agentState/additionalProperties/enum": "STATE_MUTATION_MODES",
    "/properties/tracker/properties/provider/enum": "TRACKER_PROVIDERS",
    "/properties/tracker/properties/workflow/enum": "TRACKER_WORKFLOWS",
    "/properties/mcp/properties/providers/items/enum": "WORK_ITEM_PROVIDERS",
    "/$defs/loopProviderEntry/properties/provider/enum": "PROVIDERS",
    "/$defs/loop/properties/mode/enum": "LOOP_MODES"
  },
  manifest: {
    "/properties/files/additionalProperties/properties/strategy/enum": "FILE_STRATEGIES"
  },
  adapter: {
    "/properties/files/items/properties/strategy/enum": "FILE_STRATEGIES"
  }
};

/** Enums that are deliberately not a shared constant list. Pointer -> reason. */
const EXEMPT: Readonly<Record<SchemaName, Pointers>> = {
  state: {},
  config: {
    "/properties/schemaVersion/enum": "config schema version numbers; no shared constant lists them (the state schema version is STATE_SCHEMA_VERSION)"
  },
  manifest: {},
  adapter: {}
};

for (const name of SCHEMAS) {
  test(`guard: every enum of ${name}.schema.json equals its constant list in value and order`, () => {
    const found = collectEnums(readSchema(name), "", new Map());
    const mapped = MAPPED[name];
    const exempt = EXEMPT[name];
    const problems: string[] = [];
    for (const [pointer, values] of found) {
      const listName = mapped[pointer];
      if (listName === undefined) {
        if (exempt[pointer] === undefined) problems.push(`${pointer} has no constant mapping and is not exempt: ${JSON.stringify(values)}`);
        continue;
      }
      const list = constantLists[listName];
      if (!Array.isArray(list)) problems.push(`${pointer} maps to ${listName}, which is not an exported list`);
      else if (JSON.stringify(list) !== JSON.stringify(values)) {
        problems.push(`${pointer}: ${JSON.stringify(values)} differs from ${listName} ${JSON.stringify(list)}`);
      }
    }
    for (const pointer of [...Object.keys(mapped), ...Object.keys(exempt)]) {
      if (!found.has(pointer)) problems.push(`${pointer} is mapped or exempt but no longer exists in the schema`);
    }
    assert.deepEqual(problems, []);
  });
}

/** Document-level facts of the state schema that disagree with the code today. Each must stay true until fixed on purpose. */
const taskDefinition = (): { additionalProperties?: unknown; properties: Record<string, unknown> } =>
  (readSchema("state") as { $defs: { task: { additionalProperties?: unknown; properties: Record<string, unknown> } } }).$defs.task;

test("known gap: the state schema task object forbids extra properties but has no featureId, which the code writes", () => {
  const task = taskDefinition();
  assert.equal(task.additionalProperties, false, "task is closed; if this changed, revisit the featureId gap below");
  assert.equal(Object.hasOwn(task.properties, "featureId"), false, "featureId was added to the schema: delete this gap test and the allowlist note");
  const writer = readRepoFile("assets/aidlc/scripts/lib/core/mutations.mjs");
  assert.match(writer, /\.\.\.\(featureId \? \{ featureId \} : \{\}\)/, "the code writes featureId onto the task");
});

test("known gap: the state schema pins schemaVersion to one value while the code accepts several", () => {
  const state = readSchema("state") as { properties: { schemaVersion: { const?: unknown; enum?: unknown } } };
  assert.equal(state.properties.schemaVersion.const, constants.STATE_SCHEMA_VERSION, "the pinned value is the current version");
  assert.equal(state.properties.schemaVersion.enum, undefined);
  assert.deepEqual(constants.SUPPORTED_STATE_SCHEMA_VERSIONS, [1, 2, 3, 4], "the code reads these older versions too; revisit this gap if the list changes");
});

test("guard: the config schema bounds of smallChange.maxFiles equal SMALL_CHANGE_MAX_FILES", () => {
  const config = readSchema("config") as { properties: { smallChange: { properties: { maxFiles: { minimum: number; maximum: number } } } } };
  const { maxFiles } = config.properties.smallChange.properties;
  assert.equal(maxFiles.minimum, constants.SMALL_CHANGE_MAX_FILES.MIN);
  assert.equal(maxFiles.maximum, constants.SMALL_CHANGE_MAX_FILES.MAX);
});
