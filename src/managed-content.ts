import { FILE_STRATEGY } from "./model.js";
import type { FileSpec } from "./model.js";

/** Canonical managed-block markers; every emitter and detector must build them through these helpers. */
export const managedStartMarker = (owner: string): string => `<!-- aidlc-installer:${owner}:start -->`;
export const managedEndMarker = (owner: string): string => `<!-- aidlc-installer:${owner}:end -->`;
/** Single-marker block emitted by the frozen v0.2.1 baseline; upgrade and uninstall still detect it. */
export const legacyManagedMarker = (owner: string): string => `<!-- aidlc-installer:${owner} -->`;

/**
 * The managed slice of a file: the owned block for managed-block files, the installer's own entries for
 * json-merge files (the spec content is the template; without it nothing can be located), the whole file otherwise.
 */
export const managedBlock = (spec: Pick<FileSpec, "owner" | "strategy"> & { content?: string }, content: string): string | undefined => {
  if (spec.strategy === FILE_STRATEGY.JSON_MERGE) return spec.content === undefined ? undefined : managedJsonPortion(spec.content, content);
  if (spec.strategy !== FILE_STRATEGY.MANAGED_BLOCK) return content;
  const start = managedStartMarker(spec.owner);
  const end = managedEndMarker(spec.owner);
  return content.match(new RegExp(`${start}[\\s\\S]*?${end}`))?.[0];
};

export const mergeManagedBlock = (spec: FileSpec, current: string): string => {
  const start = managedStartMarker(spec.owner);
  const end = managedEndMarker(spec.owner);
  const block = spec.content.trimEnd();
  const matches = new RegExp(`${start}[\\s\\S]*?${end}\\n?`, "g");
  const withoutOwnedBlocks = current.replace(matches, "").replace(/\n{3,}/g, "\n\n").trim();
  const next = `${withoutOwnedBlocks}${withoutOwnedBlocks ? "\n\n" : ""}${block}`;
  return `${next.trimEnd()}\n`;
};

/** Removes every block owned by `owner` from `current` and normalizes the leftover blank-line runs. */
export const removeManagedBlock = (current: string, owner: string): string => {
  const start = managedStartMarker(owner);
  const end = managedEndMarker(owner);
  return current.replace(new RegExp(`${start}[\\s\\S]*?${end}\\n?`, "g"), "").replace(/\n{3,}/g, "\n\n").trimEnd();
};

/** The content an installed spec is hashed over in the manifest: its managed slice, never surrounding user content. */
export const installedManagedContent = (spec: FileSpec): string => {
  if (spec.strategy === FILE_STRATEGY.MANAGED_BLOCK) return spec.content.trimEnd();
  if (spec.strategy === FILE_STRATEGY.JSON_MERGE) return managedJsonPortion(spec.content, spec.content) ?? spec.content;
  return spec.content;
};

/* --- json-merge files ------------------------------------------------------------------
 * A json-merge spec's content is a template JSON object. Its arrays list the installer's
 * own entries; every other key, array entry, and value in the file belongs to the user.
 * The installer adds, updates, and removes only those entries and never rewrites the rest. */

type JsonObject = Record<string, unknown>;

const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** Parses a JSON object; invalid JSON, arrays, and scalars read as undefined. */
export const parseJsonObject = (content: string): JsonObject | undefined => {
  try {
    const value: unknown = JSON.parse(content);
    return isJsonObject(value) ? value : undefined;
  } catch { return undefined; } /* intentional: an unparseable file is "not a JSON object", which callers report */
};

const formatJsonObject = (value: JsonObject): string => `${JSON.stringify(value, null, 2)}\n`;

/** Identity of a managed array entry: a hook group by its commands (so the installer updates its own group in place), anything else by its JSON text. */
const entryIdentity = (entry: unknown): string => isJsonObject(entry) && Array.isArray(entry.hooks)
  ? JSON.stringify(entry.hooks.map((hook: unknown) => (isJsonObject(hook) ? hook.command : undefined)))
  : JSON.stringify(entry);

const ownKey = (value: JsonObject, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

/** Template-shaped projection of `current` holding only the installer's entries; empty containers are dropped. */
const portionOf = (template: unknown, current: unknown): unknown => {
  if (Array.isArray(template)) {
    if (!Array.isArray(current)) return undefined;
    const managed = new Set(template.map(entryIdentity));
    const kept = current.filter((entry) => managed.has(entryIdentity(entry)));
    return kept.length ? kept : undefined;
  }
  if (isJsonObject(template)) {
    if (!isJsonObject(current)) return undefined;
    const portion: JsonObject = {};
    for (const key of Object.keys(template)) {
      const part = ownKey(current, key) ? portionOf(template[key], current[key]) : undefined;
      if (part !== undefined) portion[key] = part;
    }
    return Object.keys(portion).length ? portion : undefined;
  }
  return current;
};

/** Writes the template's entries into `current`: an existing entry with the same identity is replaced in place, a missing one is appended. */
const mergeEntries = (template: unknown, current: unknown): unknown => {
  if (Array.isArray(template)) {
    const byIdentity = new Map(template.map((entry) => [entryIdentity(entry), entry] as const));
    const placed = new Set<string>();
    const merged: unknown[] = [];
    for (const entry of Array.isArray(current) ? current : []) {
      const identity = entryIdentity(entry);
      if (!byIdentity.has(identity)) merged.push(entry);
      else if (!placed.has(identity)) { placed.add(identity); merged.push(byIdentity.get(identity)); }
    }
    for (const [identity, entry] of byIdentity) if (!placed.has(identity)) merged.push(entry);
    return merged;
  }
  if (isJsonObject(template)) {
    const merged: JsonObject = isJsonObject(current) ? { ...current } : {};
    for (const key of Object.keys(template)) merged[key] = mergeEntries(template[key], ownKey(merged, key) ? merged[key] : undefined);
    return merged;
  }
  return template;
};

/** Removes the template's entries from `current`; returns undefined when nothing of the container remains. */
const removeEntries = (template: unknown, current: unknown): unknown => {
  if (Array.isArray(template)) {
    if (!Array.isArray(current)) return current;
    const managed = new Set(template.map(entryIdentity));
    const kept = current.filter((entry) => !managed.has(entryIdentity(entry)));
    return kept.length ? kept : undefined;
  }
  if (isJsonObject(template)) {
    if (!isJsonObject(current)) return current;
    const remaining: JsonObject = { ...current };
    for (const key of Object.keys(template)) {
      if (!ownKey(remaining, key)) continue;
      const next = removeEntries(template[key], remaining[key]);
      if (next === undefined) delete remaining[key];
      else remaining[key] = next;
    }
    return Object.keys(remaining).length ? remaining : undefined;
  }
  return undefined;
};

/** The installer's entries of a json-merge file as canonical JSON (`{}` when none), or undefined when the file is not a JSON object. */
export const managedJsonPortion = (template: string, content: string): string | undefined => {
  const parsedTemplate = parseJsonObject(template);
  const current = parseJsonObject(content);
  if (!parsedTemplate || !current) return undefined;
  return formatJsonObject((portionOf(parsedTemplate, current) as JsonObject | undefined) ?? {});
};

/** The managed portion of a file that holds none of the installer's entries. */
export const EMPTY_JSON_PORTION = formatJsonObject({});

/** Adds or updates the installer's entries in `current`, preserving every other key; undefined when `current` is not a JSON object. */
export const mergeManagedJson = (template: string, current: string): string | undefined => {
  const parsedTemplate = parseJsonObject(template);
  const parsedCurrent = parseJsonObject(current);
  if (!parsedTemplate || !parsedCurrent) return undefined;
  return formatJsonObject(mergeEntries(parsedTemplate, parsedCurrent) as JsonObject);
};

/** Removes the installer's entries from `current`: `remaining` is the rewritten file, or undefined when nothing else is left. Undefined result when `current` is not a JSON object. */
export const removeManagedJson = (template: string, current: string): { remaining?: string } | undefined => {
  const parsedTemplate = parseJsonObject(template);
  const parsedCurrent = parseJsonObject(current);
  if (!parsedTemplate || !parsedCurrent) return undefined;
  const remaining = removeEntries(parsedTemplate, parsedCurrent) as JsonObject | undefined;
  return remaining === undefined ? {} : { remaining: formatJsonObject(remaining) };
};
