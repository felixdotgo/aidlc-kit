/**
 * Managed-planning core shared by init and upgrade: the manifest-reader family,
 * inventory-key handling, managed-content hash proofs, and the single
 * create/skip/update/conflict ladder for managed files, driven by explicit
 * per-flow policies so installation and upgrade keep their exact semantics.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { FILE_STRATEGIES, FILE_STRATEGY, INSTALL_FLOW, MANAGED_BY, MANIFEST_READ_STATUS, MANIFEST_SOURCE, OWNERSHIP_CLASS, PLAN_ACTION } from "./model.js";
import type { FileSpec, LoopConfig, ManifestInventoryItem, PlannedWrite, WorkflowManifest } from "./model.js";
import { resolvedAdapters } from "./adapters.js";
import { EMPTY_JSON_PORTION, installedManagedContent, legacyManagedMarker, managedBlock, mergeManagedBlock, mergeManagedJson, removeManagedJson } from "./managed-content.js";
import { validateLoopConfig } from "./profiles.js";
import { contentHash } from "./workflow.js";

/** Constructs manifest inventory keys (`path#owner` for shared managed blocks). The definition should live here; it stays in workflow.ts pending a cross-owner move. */
export { manifestKey } from "./workflow.js";

/* --- Manifest reading family: one read+parse, three strictnesses --------------- */

/** Raw outcome of reading the ownership manifest: missing on disk, unparseable, or parsed but unvalidated. */
export type ManifestFileRead = { status: typeof MANIFEST_READ_STATUS.MISSING } | { status: typeof MANIFEST_READ_STATUS.INVALID } | { status: typeof MANIFEST_READ_STATUS.PARSED; value: Record<string, unknown> };

/** The single read+parse of .agents/aidlc/manifest.json that every manifest question goes through. */
export const readManifestFile = (root: string): ManifestFileRead => {
  const path = join(resolve(root), ".agents/aidlc/manifest.json");
  if (!existsSync(path)) return { status: MANIFEST_READ_STATUS.MISSING };
  try { return { status: MANIFEST_READ_STATUS.PARSED, value: JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> }; } catch { return { status: MANIFEST_READ_STATUS.INVALID }; } /* intentional: an unreadable manifest is missing/invalid, never a crash */
};

/** Strict schema-v2 ownership manifest; malformed or non-conforming content reads as "not installed". */
export const readManifest = (root: string): WorkflowManifest | undefined => {
  const read = readManifestFile(root);
  if (read.status !== MANIFEST_READ_STATUS.PARSED) return undefined;
  try {
    const value = read.value as Partial<WorkflowManifest>;
    const validFiles = value.files && typeof value.files === "object" && !Array.isArray(value.files) && Object.values(value.files).every((item) => item && typeof item.hash === "string" && typeof item.owner === "string" && FILE_STRATEGIES.includes(item.strategy));
    return value.schemaVersion === 2 && typeof value.packageVersion === "string" && value.workflow === "AI-DLC" && value.source === MANIFEST_SOURCE.LOCAL_PACKAGE_ASSETS && value.remoteUpdates === false && (value.managedBy === MANAGED_BY.AIDLC_KIT || value.managedBy === MANAGED_BY.AIDLC_WORKFLOW) && Array.isArray(value.adapters) && validFiles ? value as WorkflowManifest : undefined;
  } catch {
    return undefined;
  } /* intentional: a malformed manifest is treated as "not installed" */
};

/** Whether the on-disk manifest is owned by this package (any schema version). */
export const hasOwnedManifest = (root: string): boolean => {
  const read = readManifestFile(root);
  if (read.status !== MANIFEST_READ_STATUS.PARSED) return false;
  try { return read.value.managedBy === MANAGED_BY.AIDLC_KIT || read.value.managedBy === MANAGED_BY.AIDLC_WORKFLOW; } catch { return false; } /* intentional: a malformed/missing manifest is not owned */
};

/** Whether the on-disk manifest is a legacy aidlc-workflow v0.x install (schema 0 or 1). */
export const legacyManifest = (root: string): boolean => {
  const read = readManifestFile(root);
  if (read.status !== MANIFEST_READ_STATUS.PARSED) return false;
  try { return read.value.managedBy === MANAGED_BY.AIDLC_WORKFLOW && (read.value.schemaVersion === 0 || read.value.schemaVersion === 1); } catch { return false; } /* intentional: a malformed/missing manifest is not a legacy v0.x install */
};

/** Whether a planned write carries one of the given actions (widens the literal-typed list so `includes` accepts any action). */
export const actionIn = (item: Pick<PlannedWrite, "action">, ...actions: Array<PlannedWrite["action"]>): boolean => actions.includes(item.action);

/* --- Inventory keys and hash proofs --------------------------------------------- */

/** Splits a manifest inventory key into its path and, when present, its `#owner` suffix. */
export const splitInventoryKey = (key: string): { path: string; owner?: string } => {
  const separator = key.lastIndexOf("#");
  return separator > 0 ? { path: key.slice(0, separator), owner: key.slice(separator + 1) } : { path: key };
};

/** Managed prompt blocks share a path across owners, so inventory keys carry the owner. */
export const installedHashFor = (files: Record<string, ManifestInventoryItem> | undefined, spec: Pick<FileSpec, "path" | "owner" | "strategy">): string | undefined => {
  if (!files) return undefined;
  const keyed = files[`${spec.path}#${spec.owner}`];
  if (keyed) return keyed.hash;
  const legacy = files[spec.path];
  return legacy && (spec.strategy !== FILE_STRATEGY.MANAGED_BLOCK || legacy.owner === spec.owner) ? legacy.hash : undefined;
};

/** The current adapter template of a json-merge path, for callers that know only the manifest record (doctor, obsolete removal). */
export const jsonMergeTemplate = (path: string | undefined): string | undefined => path === undefined
  ? undefined
  : resolvedAdapters().flatMap((adapter) => adapter.files()).find((file) => file.path === path && file.strategy === FILE_STRATEGY.JSON_MERGE)?.content;

/**
 * Hash of the managed slice of a file: the owned block for managed-block strategies, the installer's entries for
 * json-merge (template from the spec, else from the current adapter for `path`), the whole file otherwise.
 */
export const managedContentHash = (spec: Pick<FileSpec, "owner" | "strategy"> & { path?: string; content?: string }, content: string): string | undefined => {
  const template = spec.strategy === FILE_STRATEGY.JSON_MERGE ? spec.content ?? jsonMergeTemplate(spec.path) : undefined;
  const managed = managedBlock({ owner: spec.owner, strategy: spec.strategy, content: template }, content);
  return managed === undefined ? undefined : contentHash(managed);
};

/**
 * Removal of the installer's entries from a json-merge file whose managed portion still matches `installedHash`:
 * deletes the file when nothing else remains, otherwise rewrites it without those entries. Returns undefined when
 * the entries were modified or the file is not a JSON object, so the caller reports a conflict or preserves it.
 */
export const planJsonMergeRemoval = (spec: FileSpec, current: string, installedHash: string | undefined): PlannedWrite | undefined => {
  const removed = removeManagedJson(spec.content, current);
  const currentHash = managedContentHash(spec, current);
  if (!removed || currentHash !== (installedHash ?? contentHash(installedManagedContent(spec)))) return undefined;
  return removed.remaining === undefined
    ? { ...spec, content: "", action: PLAN_ACTION.DELETE, reason: "remove managed settings file" }
    : { ...spec, content: removed.remaining, action: PLAN_ACTION.UPDATE, reason: "remove managed settings entries" };
};

/* --- Owned-file preservation ------------------------------------------------------ */

/** Plans one project/state-owned file: preserved verbatim when present, seeded from the package when absent. */
export const preserveOwnedFile = (target: string, spec: FileSpec): PlannedWrite => existsSync(target)
  ? { ...spec, content: readFileSync(target, "utf8"), action: PLAN_ACTION.PRESERVE, reason: `${spec.ownershipClass}-owned file` }
  : { ...spec, action: PLAN_ACTION.CREATE, reason: `new ${spec.ownershipClass}-owned file` };

/* --- Per-flow policies --------------------------------------------------------------- */

/** Caller-supplied project-path resolver so each flow keeps its own error persona (init refuses escapes and symlinks; upgrade refuses only escapes). */
export type ProjectPathResolver = (root: string, relative: string) => string;

/** Policy fields shared by both flows. */
export interface PlanPolicyBase {
  /** Installed manifest to prove ownership against, when one exists. */
  installed?: WorkflowManifest;
  /** Project-path resolver carrying the caller's error persona. */
  resolvePath: ProjectPathResolver;
}

/** Init: managed blocks merge unconditionally and --force may replace unmanaged files. */
export interface InitPlanPolicy extends PlanPolicyBase { flow: typeof INSTALL_FLOW.INIT; force: boolean }

/** Upgrade: ownership is proven against installed hashes and the frozen v0.2.1 baselines. */
export interface UpgradePlanPolicy extends PlanPolicyBase {
  flow: typeof INSTALL_FLOW.UPGRADE;
  /** True when no schema-2 manifest exists and a legacy v0.x install is being migrated. */
  legacy: boolean;
  /** Recognizes a v0.2.1 baseline for a spec's current managed-content hash; consulted only while `legacy` is set. */
  legacyBaseline?: (spec: FileSpec, currentHash: string | undefined) => boolean;
}

/** Per-flow policy for the shared managed-file ladder; the union makes each flow's knobs explicit. */
export type PlanPolicy = InitPlanPolicy | UpgradePlanPolicy;

/* --- The one managed-file planning ladder -------------------------------------------- */

/**
 * The single managed-file planning ladder shared by init and upgrade. The flows
 * share the head rungs and then diverge; every difference is pinned below so
 * each caller behaves exactly as it did before the extraction:
 * - project/state specs: init plans preserve/create here; upgrade never passes
 *   them (its project files go through its own preserveProjectFiles pass).
 * - fresh managed-block file: init merges into the empty file and says "new
 *   managed prompt"; upgrade copies spec.content verbatim and says "new managed
 *   file".
 * - current content: init skips on whole-file equality ("already current");
 *   upgrade compares managed-content hashes ("managed content already current")
 *   and can still plan an update when only the surrounding layout changed.
 * - manifest refresh and --force: init-only rungs (upgrade rewrites the
 *   manifest unconditionally through its own manifestSpec entry).
 * - installed-hash proof: init compares the whole-file hash (only replace files
 *   reach this rung); upgrade compares the managed-content hash (block-scoped
 *   for shared blocks).
 * - v0.2.1 baselines and the legacy single-marker conflict: upgrade-only rungs.
 * - terminal conflict: init reports unprovable ownership; upgrade names the
 *   legacy-baseline or installed-hash mismatch.
 */
/**
 * Plans an existing json-merge file (same rungs for init and upgrade): only the installer's entries are written and
 * the hash proof covers only those entries, so user keys never cause a conflict. A file that is not a JSON object,
 * or whose installer entries were edited, is a conflict (init's --force may still merge).
 */
const planJsonMergeFile = (spec: FileSpec, current: string, policy: PlanPolicy): PlannedWrite => {
  const next = mergeManagedJson(spec.content, current);
  if (next === undefined) return { ...spec, content: current, action: PLAN_ACTION.CONFLICT, reason: "managed settings file is not a JSON object" };
  const currentHash = managedContentHash(spec, current);
  if (currentHash === contentHash(installedManagedContent(spec))) return { ...spec, content: current, action: PLAN_ACTION.SKIP, reason: "managed entries already current" };
  const installedHash = installedHashFor(policy.installed?.files, spec);
  if (installedHash && currentHash === installedHash) return { ...spec, content: next, action: PLAN_ACTION.UPDATE, reason: "unchanged managed entries" };
  if (currentHash === contentHash(EMPTY_JSON_PORTION)) return { ...spec, content: next, action: PLAN_ACTION.UPDATE, reason: "add managed entries to user settings" };
  if (policy.flow === INSTALL_FLOW.INIT && policy.force) return { ...spec, content: next, action: PLAN_ACTION.UPDATE, reason: "--force permits replacement of modified managed entries" };
  return { ...spec, content: next, action: PLAN_ACTION.CONFLICT, reason: "managed settings entries differ from installed hash" };
};

const planManagedFile = (root: string, spec: FileSpec, policy: PlanPolicy): PlannedWrite => {
  const target = policy.resolvePath(root, spec.path);
  if (policy.flow === INSTALL_FLOW.INIT && (spec.ownershipClass === OWNERSHIP_CLASS.PROJECT || spec.ownershipClass === OWNERSHIP_CLASS.STATE)) return preserveOwnedFile(target, spec);
  if (policy.flow === INSTALL_FLOW.INIT && spec.strategy === FILE_STRATEGY.MANAGED_BLOCK) {
    const current = existsSync(target) ? readFileSync(target, "utf8") : "";
    const next = mergeManagedBlock(spec, current);
    return { ...spec, content: next, action: existsSync(target) ? (next === current ? PLAN_ACTION.SKIP : PLAN_ACTION.UPDATE) : PLAN_ACTION.CREATE, reason: existsSync(target) ? "managed prompt block" : "new managed prompt" };
  }
  if (!existsSync(target)) return { ...spec, action: PLAN_ACTION.CREATE, reason: "new managed file" };
  const current = readFileSync(target, "utf8");
  if (spec.strategy === FILE_STRATEGY.JSON_MERGE) return planJsonMergeFile(spec, current, policy);
  if (policy.flow === INSTALL_FLOW.INIT) {
    if (current === spec.content) return { ...spec, action: PLAN_ACTION.SKIP, reason: "already current" };
    if (spec.path === ".agents/aidlc/manifest.json" && policy.installed) return { ...spec, action: PLAN_ACTION.UPDATE, reason: "refresh manifest inventory" };
    const installedHash = installedHashFor(policy.installed?.files, spec);
    if (installedHash && contentHash(current) === installedHash) return { ...spec, action: PLAN_ACTION.UPDATE, reason: "unchanged managed file" };
    if (policy.force) return { ...spec, action: PLAN_ACTION.UPDATE, reason: "--force permits replacement of an unmanaged file" };
    return { ...spec, action: PLAN_ACTION.CONFLICT, reason: "managed ownership cannot be proven; use upgrade or review --force" };
  }
  const next = spec.strategy === FILE_STRATEGY.MANAGED_BLOCK ? mergeManagedBlock(spec, current) : spec.content;
  const currentHash = managedContentHash(spec, current);
  const nextHash = contentHash(installedManagedContent(spec));
  if (currentHash === nextHash) return { ...spec, content: next, action: next === current ? PLAN_ACTION.SKIP : PLAN_ACTION.UPDATE, reason: "managed content already current" };
  const installedHash = installedHashFor(policy.installed?.files, spec);
  if (installedHash && currentHash === installedHash) return { ...spec, content: next, action: PLAN_ACTION.UPDATE, reason: "unchanged managed file" };
  if (policy.legacy && policy.legacyBaseline?.(spec, currentHash)) return { ...spec, content: next, action: PLAN_ACTION.UPDATE, reason: "recognized v0.2.1 baseline" };
  if (spec.strategy === FILE_STRATEGY.MANAGED_BLOCK && current.includes(legacyManagedMarker(spec.owner))) return { ...spec, content: next, action: PLAN_ACTION.CONFLICT, reason: "managed prompt block was modified" };
  return { ...spec, content: next, action: PLAN_ACTION.CONFLICT, reason: policy.legacy ? "legacy core differs from known baseline" : "managed file differs from installed hash" };
};

/**
 * Merges a later owner of a shared managed-block path into the already-planned
 * entry. Upgrade proof-checks the later owner's installed block hash first so a
 * user edit to a later adapter's block is reported instead of being silently
 * overwritten; init has nothing to prove against and merges unconditionally,
 * saying "new managed prompt" for a file that did not exist yet.
 */
const mergeSharedBlockOwner = (root: string, previous: PlannedWrite, spec: FileSpec, policy: PlanPolicy): void => {
  if (!actionIn(previous, PLAN_ACTION.CREATE, PLAN_ACTION.UPDATE, PLAN_ACTION.SKIP)) return;
  const target = policy.resolvePath(root, spec.path);
  const current = existsSync(target) ? readFileSync(target, "utf8") : "";
  if (policy.flow === INSTALL_FLOW.UPGRADE) {
    const installedBlockHash = installedHashFor(policy.installed?.files, spec);
    const currentBlockHash = managedContentHash(spec, current);
    if (installedBlockHash !== undefined && currentBlockHash !== undefined && installedBlockHash !== currentBlockHash) {
      previous.action = PLAN_ACTION.CONFLICT;
      previous.reason = "managed prompt block was modified";
      return;
    }
  }
  previous.content = mergeManagedBlock(spec, previous.content);
  previous.action = existsSync(target) ? (previous.content === current ? PLAN_ACTION.SKIP : PLAN_ACTION.UPDATE) : PLAN_ACTION.CREATE;
  previous.reason = policy.flow === INSTALL_FLOW.INIT && !existsSync(target) ? "new managed prompt" : "managed prompt block";
};

/**
 * Plans managed files (and, for init, the manifest and project/state files) in
 * order; later owners of a shared managed-block path merge into the earlier
 * entry. Init finds the earlier entry by scanning the plan; upgrade tracks the
 * first block entry per path so a conflicted first owner stays the single
 * reportable entry for that path.
 */
export const planManagedWrites = (root: string, files: FileSpec[], policy: PlanPolicy): PlannedWrite[] => {
  const plan: PlannedWrite[] = [];
  const firstBlocks = new Map<string, PlannedWrite>();
  for (const spec of files) {
    const previous = spec.strategy === FILE_STRATEGY.MANAGED_BLOCK
      ? policy.flow === INSTALL_FLOW.INIT ? plan.find((item) => item.path === spec.path && actionIn(item, PLAN_ACTION.CREATE, PLAN_ACTION.UPDATE, PLAN_ACTION.SKIP)) : firstBlocks.get(spec.path)
      : undefined;
    if (!previous) {
      const write = planManagedFile(root, spec, policy);
      plan.push(write);
      if (policy.flow === INSTALL_FLOW.UPGRADE && spec.strategy === FILE_STRATEGY.MANAGED_BLOCK) firstBlocks.set(spec.path, write);
    } else mergeSharedBlockOwner(root, previous, spec, policy);
  }
  return plan;
};

/** Include an explicitly selected loop config in the same preview/transaction as setup. */
export const planLoopSelection = (plan: PlannedWrite[], selection?: LoopConfig): void => {
  if (selection === undefined) return;
  const loop = validateLoopConfig(selection);
  const config = plan.find((item) => item.path === ".agents/config.json");
  if (!config || !actionIn(config, PLAN_ACTION.CREATE, PLAN_ACTION.PRESERVE, PLAN_ACTION.SKIP, PLAN_ACTION.MIGRATE)) throw new Error("Cannot change loop configuration while the project config has another planned change");
  const parsed: unknown = JSON.parse(config.content);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid project config");
  const current = parsed as Record<string, unknown>;
  if (JSON.stringify(current.loop) === JSON.stringify(loop)) return;
  const previousAction = config.action;
  current.loop = loop;
  config.content = `${JSON.stringify(current, null, 2)}\n`;
  config.action = previousAction === PLAN_ACTION.CREATE || previousAction === PLAN_ACTION.MIGRATE ? previousAction : PLAN_ACTION.UPDATE;
  config.reason = "explicit loop mode selection";
};
