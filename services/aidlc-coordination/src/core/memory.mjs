/**
 * Responsibility: the agentic memory registry (validation, load/save, selection by phase and area, promotion and retirement).
 */
/** @typedef {import("./types.mjs").Lesson} Lesson */
/** @typedef {import("./types.mjs").MemoryEntry} MemoryEntry */
/** @typedef {import("./types.mjs").MemoryRegistry} MemoryRegistry */
import { existsSync } from "node:fs";
import { ID_PATTERN, PHASE, PHASES } from "../constants/index.mjs";
import { assertNoSymlinkPath, writeProjection } from "../fs-safe.mjs";
import { MEMORY_REGISTRY_REL, memoryRegistryPath } from "./paths.mjs";
import { loadState, loadTask } from "./persist.mjs";
import { invalidAreas, iso, parseJsonFile, text } from "./shared.mjs";

/** Wildcard accepted in agentic memory phases and areas. */
const MEMORY_WILDCARD = "*";
const MEMORY_PRIORITY_MAX = 100;
/** Agentic memory registry schema version. */
const MEMORY_SCHEMA_VERSION = 1;
const MEMORY_REGISTRY_LABEL = "Agentic memory registry";
const memoryPhases = [...PHASES.filter((phase) => phase !== PHASE.DONE), MEMORY_WILDCARD];

/** An empty registry document. */
export const emptyMemoryRegistry = () => ({ schemaVersion: MEMORY_SCHEMA_VERSION, entries: [], retired: [] });

const validateMemoryEntry = (/** @type {MemoryEntry} */ entry) => {
  const invalid = !entry
    || !ID_PATTERN.test(entry.id)
    || !text(entry.summary)
    || !text(entry.guidance)
    || invalidAreas(entry.areas)
    || !Array.isArray(entry.phases)
    || !entry.phases.length
    || entry.phases.some((/** @type {string} */ phase) => !memoryPhases.includes(phase))
    || !Number.isInteger(entry.priority)
    || entry.priority < 0
    || entry.priority > MEMORY_PRIORITY_MAX
    || !ID_PATTERN.test(entry.sourceTaskId)
    || !ID_PATTERN.test(entry.sourceLessonId)
    || !text(entry.approvedBy)
    || !iso(entry.approvedAt);
  if (invalid) throw new Error(`Invalid agentic memory entry: ${entry?.id ?? "unknown"}`);
};

/**
 * Validate a registry document; returns it.
 * @param {any} value
 * @returns {MemoryRegistry}
 */
export const validateMemoryRegistry = (value) => {
  const unsupported = !value
    || typeof value !== "object"
    || Array.isArray(value)
    || value.schemaVersion !== MEMORY_SCHEMA_VERSION
    || !Array.isArray(value.entries)
    || !Array.isArray(value.retired);
  if (unsupported) throw new Error("Unsupported agentic memory registry schema");
  const ids = new Set();
  for (const entry of value.entries) {
    validateMemoryEntry(entry);
    if (ids.has(entry.id)) throw new Error(`Duplicate agentic memory entry: ${entry.id}`);
    ids.add(entry.id);
  }
  for (const entry of value.retired) {
    validateMemoryEntry(entry);
    if (!text(entry.retiredBy) || !text(entry.reason) || !iso(entry.retiredAt) || ids.has(entry.id)) {
      throw new Error(`Invalid retired agentic memory entry: ${entry.id}`);
    }
    ids.add(entry.id);
  }
  return value;
};

/** Load the registry of a project (empty when none exists). */
export const loadMemoryRegistry = (/** @type {string} */ root) => {
  assertNoSymlinkPath(root, MEMORY_REGISTRY_REL);
  const path = memoryRegistryPath(root);
  return existsSync(path) ? validateMemoryRegistry(parseJsonFile(path, MEMORY_REGISTRY_LABEL)) : emptyMemoryRegistry();
};

/** Validate and write the registry. */
export const saveMemoryRegistry = (/** @type {string} */ root, /** @type {MemoryRegistry} */ registry) => {
  const normalized = validateMemoryRegistry(registry);
  assertNoSymlinkPath(root, MEMORY_REGISTRY_REL);
  writeProjection(memoryRegistryPath(root), `${JSON.stringify(normalized, null, 2)}\n`);
};

const entryLine = (/** @type {MemoryEntry} */ entry) => {
  return `- ${entry.id} — ${entry.summary} — guidance: ${entry.guidance} — source: ${entry.sourceTaskId}/${entry.sourceLessonId}\n`;
};

const byPriority = (/** @type {MemoryEntry} */ left, /** @type {MemoryEntry} */ right) => right.priority - left.priority || left.id.localeCompare(right.id);

/** Select the entries relevant to `areas` and `phase`, highest priority first, within `maxChars` of rendered text. */
export const selectAgenticMemory = (
  /** @type {MemoryRegistry} */ registry,
  /** @type {string[]} */ areas,
  /** @type {string} */ phase,
  /** @type {number} */ maxChars
) => {
  const scoped = new Set(areas.map((area) => area.toLocaleLowerCase()));
  let used = 0;
  return registry.entries
    .filter((/** @type {MemoryEntry} */ entry) => entry.phases.includes(MEMORY_WILDCARD) || entry.phases.includes(phase))
    .filter((/** @type {MemoryEntry} */ entry) => entry.areas.includes(MEMORY_WILDCARD) || entry.areas.some((area) => scoped.has(area.toLocaleLowerCase())))
    .sort(byPriority)
    .filter((/** @type {MemoryEntry} */ entry) => {
      const size = entryLine(entry).length;
      if (used + size > maxChars) return false;
      used += size;
      return true;
    });
};

/** Promote an approved lesson into the registry; an identical repeat returns the existing entry. */
export const promoteAgenticMemory = (/** @type {string} */ root, /** @type {MemoryEntry} */ entry) => {
  validateMemoryEntry(entry);
  const source = loadTask(root, entry.sourceTaskId, loadState(root));
  if (!source?.lessons?.some((/** @type {Lesson} */ lesson) => lesson.id === entry.sourceLessonId)) {
    throw new Error(`Agentic memory source lesson is missing: ${entry.sourceTaskId}/${entry.sourceLessonId}`);
  }
  const registry = loadMemoryRegistry(root);
  const current = registry.entries.find((item) => item.id === entry.id);
  if (current) {
    if (JSON.stringify(current) === JSON.stringify(entry)) return current;
    throw new Error(`Agentic memory entry already exists with different content: ${entry.id}`);
  }
  if (registry.retired.some((item) => item.id === entry.id)) throw new Error(`Retired agentic memory id cannot be reused: ${entry.id}`);
  registry.entries.push(entry);
  registry.entries.sort(byPriority);
  saveMemoryRegistry(root, registry);
  return entry;
};

/** Retire an active entry with an audited reason; returns the retired entry. */
export const retireAgenticMemory = (
  /** @type {string} */ root,
  /** @type {string} */ id,
  /** @type {string} */ reason,
  /** @type {string} */ retiredBy,
  retiredAt = new Date().toISOString()
) => {
  if (!text(reason) || !text(retiredBy) || !iso(retiredAt)) {
    throw new Error("Retiring agentic memory requires a reason, approver, and valid timestamp");
  }
  const registry = loadMemoryRegistry(root);
  const index = registry.entries.findIndex((/** @type {MemoryEntry} */ entry) => entry.id === id);
  if (index < 0) throw new Error(`Unknown active agentic memory entry: ${id}`);
  const [entry] = registry.entries.splice(index, 1);
  registry.retired.push({ ...entry, retiredBy, retiredAt, reason });
  registry.retired.sort((
    /** @type {MemoryEntry} */ left,
    /** @type {MemoryEntry} */ right
  ) => /** @type {string} */ (right.retiredAt).localeCompare(/** @type {string} */ (left.retiredAt)) || left.id.localeCompare(right.id));
  saveMemoryRegistry(root, registry);
  return entry;
};
