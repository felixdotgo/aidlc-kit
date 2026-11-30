import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { adapters, findAdapter, resolvedAdapters } from "./adapters.js";
import { CORE_OWNER, DIAGNOSTIC_LEVEL, FILE_STRATEGY, INSTALL_FLOW, MANAGED_BY, MANIFEST_READ_STATUS, MANIFEST_SOURCE, OWNERSHIP_CLASS, PLAN_ACTION } from "./model.js";
import type { AgentId, FileSpec, InitOptions, ManifestInventoryItem, PlannedWrite, WorkflowManifest } from "./model.js";
import { loadProjectConfig } from "./profiles.js";
import { loadState, writeAtomicPreservingMode } from "./state.js";
import { planProjectLayoutMigration } from "./project-migration.js";
import { legacyManagedMarker, managedBlock, removeManagedBlock } from "./managed-content.js";
import { actionIn, hasOwnedManifest, managedContentHash, planJsonMergeRemoval, planLoopSelection, planManagedWrites, readManifest, readManifestFile, splitInventoryKey } from "./managed-planning.js";
import { resolveProjectPathWithoutSymlinks } from "./project-path.js";
import { contentHash, coreWorkflowFiles, initialProjectFiles, isExecutableAsset, manifestSpec, packageVersion } from "./workflow.js";

/** Manifest reading lives in the managed-planning core; this export path stays stable for existing importers. */
export { readManifest } from "./managed-planning.js";

const EXECUTABLE_MODE = 0o755;
const WINDOWS_PLATFORM = "win32";

const shortHash = (content: string | Uint8Array): string => contentHash(content).slice(0, 12);
const safeTarget = (root: string, path: string): string => resolveProjectPathWithoutSymlinks(root, path, "Managed path escapes the project", "Managed path crosses a symlink");

export const detectedAgents = (root: string): AgentId[] => resolvedAdapters().filter((adapter) => adapter.detect(root)).map((adapter) => adapter.id);

export const selectAgents = (options: Pick<InitOptions, "root" | "agents" | "all">): AgentId[] => {
  if (options.all) return adapters.map((adapter) => adapter.id);
  return [...new Set(options.agents)];
};

/** Plans an init transaction: managed workflow files, manifest, and project-owned files. */
export const planInit = (options: InitOptions): PlannedWrite[] => {
  const root = resolve(options.root);
  const installed = readManifest(root);
  if (installed && installed.packageVersion !== packageVersion()) throw new Error(`AI-DLC ${installed.packageVersion} is already installed. Only a human may upgrade it through the documented npm/npx upgrade command.`);
  const selected = [...new Set([...(installed?.adapters ?? []), ...selectAgents(options)])];
  const unknown = selected.filter((id) => !findAdapter(id));
  if (unknown.length) throw new Error(`Unsupported adapter: ${unknown.join(", ")}`);
  const agentFiles = selected.flatMap((id) => findAdapter(id)?.files() ?? []).map((file) => ({ ...file, ownershipClass: OWNERSHIP_CLASS.MANAGED }));
  const managedFiles = [...coreWorkflowFiles(), ...agentFiles];
  const files = [...managedFiles, manifestSpec(managedFiles, selected), ...initialProjectFiles()];
  const plan = planManagedWrites(root, files, { flow: INSTALL_FLOW.INIT, force: options.force, installed, resolvePath: safeTarget });
  planProjectLayoutMigration(root, plan);
  planLoopSelection(plan, options.loop);
  return plan;
};

/**
 * Applies a planned init/uninstall transaction to disk. Guarantee: each file is replaced atomically
 * (unique temp file + rename, via the shared atomic writer), so no target is ever left truncated; a failure midway may leave earlier files
 * applied (there is no cross-file rollback here).
 */
export const applyPlan = (root: string, plan: PlannedWrite[]): void => {
  for (const write of plan.filter((item) => item.action === PLAN_ACTION.DELETE)) rmSync(safeTarget(root, write.path), { force: true });
  for (const write of plan.filter((item) => actionIn(item, PLAN_ACTION.CREATE, PLAN_ACTION.UPDATE, PLAN_ACTION.MIGRATE))) {
    const target = safeTarget(root, write.path);
    mkdirSync(dirname(target), { recursive: true });
    writeAtomicPreservingMode(target, write.content);
    if (isExecutableAsset(write.path) && process.platform !== WINDOWS_PLATFORM) chmodSync(target, EXECUTABLE_MODE);
  }
};

/** Top-level groups used by the summarized plan preview; a bare filename at the
 * project root has no directory segment and groups as "project root files". */
const PLAN_GROUP_LABELS: Record<string, string> = { ".agents": ".agents/ (workflow runtime & config)" };
const planGroupOf = (path: string): string => {
  const top = path.split("/")[0] ?? "";
  return path === top ? "project root files" : (PLAN_GROUP_LABELS[top] ?? `${top}/`);
};

const PLAN_ACTION_ORDER: PlannedWrite["action"][] = [PLAN_ACTION.CREATE, PLAN_ACTION.UPDATE, PLAN_ACTION.MIGRATE, PLAN_ACTION.DELETE, PLAN_ACTION.PRESERVE, PLAN_ACTION.SKIP, PLAN_ACTION.CONFLICT];

/** Formats a planned transaction for the preview. Default: a meaningful summary
 * grouped by top-level directory with per-action counts. `--verbose` keeps the
 * full per-file detail (action, path, reason, sha) for debugging and rollback. */
export const formatPlan = (plan: PlannedWrite[], options: { verbose?: boolean } = {}): string => {
  if (options.verbose) return plan.map((item) => `${item.action.padEnd(8)} ${item.path} (${item.reason}; sha=${shortHash(item.contentEncoding === "base64" ? Buffer.from(item.content, "base64") : item.content)})`).join("\n");
  const groups = new Map<string, PlannedWrite[]>();
  for (const item of plan) {
    const group = planGroupOf(item.path);
    groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([group, items]) => {
    const counts = PLAN_ACTION_ORDER
      .map((action) => [action, items.filter((item) => item.action === action).length] as const)
      .filter(([, count]) => count > 0)
      .map(([action, count]) => `${count} ${action}`)
      .join(" · ");
    return `${group} — ${items.length} file${items.length === 1 ? "" : "s"}${counts ? `: ${counts}` : ""}`;
  }).join("\n");
};

/** One manifest inventory record: the current spec to compare against plus the hash it was installed with. */
interface InstalledEntry { spec: FileSpec; hash?: string }

/** Maps one manifest inventory record onto its current spec and installed hash. */
const uninstallEntry = (key: string, item: ManifestInventoryItem, currentSpecs: FileSpec[]): InstalledEntry => {
  const { path, owner: keyedOwner } = splitInventoryKey(key);
  const owner = keyedOwner ?? item.owner;
  const spec = currentSpecs.find((candidate) => candidate.path === path && (candidate.strategy !== FILE_STRATEGY.MANAGED_BLOCK || candidate.owner === owner)) ?? { path, owner, strategy: item.strategy, content: "", ownershipClass: OWNERSHIP_CLASS.MANAGED };
  return { spec, hash: item.hash };
};

/** Groups installed specs (or all current specs without a manifest) by path; shared blocks carry multiple owners. */
const uninstallGroups = (installed: WorkflowManifest | undefined, currentSpecs: FileSpec[]): Map<string, Array<InstalledEntry>> => {
  const entries = installed ? Object.entries(installed.files).map(([key, item]) => uninstallEntry(key, item, currentSpecs)) : currentSpecs.map((spec) => ({ spec }));
  const groups = new Map<string, Array<InstalledEntry>>();
  for (const entry of entries) groups.set(entry.spec.path, [...(groups.get(entry.spec.path) ?? []), entry]);
  return groups;
};

/** Removes each verified owner block from a shared file; stops at the first user-modified block. */
const stripManagedBlocks = (group: Array<InstalledEntry>, current: string): { next: string; modified?: FileSpec } => {
  let next = current;
  let modified: FileSpec | undefined;
  for (const { spec, hash } of group) {
    const block = managedBlock(spec, next);
    // A v0.2.1 single-marker block cannot be removed safely; retain ownership instead of orphaning it.
    if (!block) { if (next.includes(legacyManagedMarker(spec.owner))) modified = spec; continue; }
    if (contentHash(block) !== (hash ?? contentHash(spec.content.trimEnd()))) { modified = spec; break; }
    next = removeManagedBlock(next, spec.owner);
  }
  return { next, modified };
};

/** Decides the plan entry for a whole-file (non shared-block) path. */
const uninstallWholeFile = (group: Array<InstalledEntry>, exists: boolean, current: string): PlannedWrite => {
  if (!exists) return { ...group[0]!.spec, action: PLAN_ACTION.SKIP, reason: "not installed" };
  if (group[0]!.spec.strategy === FILE_STRATEGY.JSON_MERGE) {
    const { spec, hash } = group[0]!;
    return planJsonMergeRemoval(spec, current, hash) ?? { ...spec, action: PLAN_ACTION.PRESERVE, reason: "managed settings entries were modified" };
  }
  if (!group.some((entry) => entry.spec.strategy === FILE_STRATEGY.MANAGED_BLOCK)) {
    const { spec, hash } = group[0]!;
    const installedHash = hash ?? contentHash(spec.content);
    return contentHash(current) === installedHash ? { ...spec, action: PLAN_ACTION.DELETE, reason: "remove unchanged managed file" } : { ...spec, action: PLAN_ACTION.PRESERVE, reason: "managed file was modified" };
  }
  const { next, modified } = stripManagedBlocks(group, current);
  const legacyResidue = group.find(({ spec }) => next.includes(legacyManagedMarker(spec.owner)));
  const ownerSpec = group[0]!.spec;
  if (modified) return { ...modified, action: PLAN_ACTION.PRESERVE, reason: "managed block was modified" };
  if (legacyResidue) return { ...legacyResidue.spec, action: PLAN_ACTION.PRESERVE, reason: "legacy prompt marker requires manual removal" };
  if (next === current) return { ...ownerSpec, action: PLAN_ACTION.SKIP, reason: "owned block not found" };
  if (next) return { ...ownerSpec, content: `${next}\n`, action: PLAN_ACTION.UPDATE, reason: "remove owned prompt block" };
  return { ...ownerSpec, content: "", action: PLAN_ACTION.DELETE, reason: "remove owned prompt file" };
};

/** Keeps the ownership manifest only while modified managed files remain on disk. */
const manifestDisposition = (plan: PlannedWrite[]): PlannedWrite => {
  const preserved = plan.some((item) => item.action === PLAN_ACTION.PRESERVE);
  return { path: ".agents/aidlc/manifest.json", owner: CORE_OWNER.AIDLC_CORE, content: "", ownershipClass: OWNERSHIP_CLASS.MANAGED, action: preserved ? PLAN_ACTION.PRESERVE : PLAN_ACTION.DELETE, reason: preserved ? "retained while modified managed files remain" : "remove ownership manifest" };
};

/** Plans an uninstall transaction that removes only unchanged managed assets. */
export const planUninstall = (root: string): PlannedWrite[] => {
  const project = resolve(root);
  if (!hasOwnedManifest(project)) throw new Error("No managed ownership manifest (.agents/aidlc/manifest.json) found; refusing to remove files.");
  const installed = readManifest(project);
  const currentSpecs = [...coreWorkflowFiles(), ...resolvedAdapters().flatMap((adapter) => adapter.files()).map((file) => ({ ...file, ownershipClass: OWNERSHIP_CLASS.MANAGED }))];
  const plan: PlannedWrite[] = [];
  for (const [path, group] of uninstallGroups(installed, currentSpecs)) {
    const target = safeTarget(project, path);
    const exists = existsSync(target);
    plan.push(uninstallWholeFile(group, exists, exists ? readFileSync(target, "utf8") : ""));
  }
  plan.push(manifestDisposition(plan));
  return plan;
};

export const statusData = (root: string): { workflow: string; installedVersion: string; schema: string; detectedAgents: string[] } => {
  const manifest = readManifest(root);
  const legacyPath = join(resolve(root), ".agents/aidlc/manifest.json");
  return {
    workflow: manifest || existsSync(legacyPath) ? "installed" : "not installed",
    installedVersion: manifest?.packageVersion ?? (existsSync(legacyPath) ? "legacy/unknown" : "none"),
    schema: `${manifest?.schemaVersion ?? (existsSync(legacyPath) ? "legacy" : "none")}`,
    detectedAgents: detectedAgents(root)
  };
};

/** Reports installed workflow version, schema, and detected agents. */
export const status = (root: string): string => {
  const data = statusData(root);
  return [
    `workflow: ${data.workflow}`,
    `installed version: ${data.installedVersion}`,
    `schema: ${data.schema}`,
    `detected agents: ${data.detectedAgents.join(", ") || "none"}`
  ].join("\n");
};

/** Manifest inventory paths whose on-disk content no longer matches the recorded owner hash. */
const modifiedManagedPaths = (root: string, manifest: WorkflowManifest): string[] => {
  const modified = Object.entries(manifest.files).filter(([key, item]) => {
    const target = safeTarget(root, splitInventoryKey(key).path);
    if (!existsSync(target)) return true;
    const spec = { path: splitInventoryKey(key).path, owner: item.owner, strategy: item.strategy };
    return managedContentHash(spec, readFileSync(target, "utf8")) !== item.hash;
  });
  return [...new Set(modified.map(([key]) => splitInventoryKey(key).path))];
};

/** Severity of a doctor report; the dashboard consumes these values as-is. */
export const DOCTOR_LEVEL = Object.freeze({ OK: "ok", WARN: "warn", ERROR: "error" } as const);
export type DoctorLevel = (typeof DOCTOR_LEVEL)[keyof typeof DOCTOR_LEVEL];

/** Stable machine-readable identifiers for each doctor outcome. */
export const DOCTOR_CODE = Object.freeze({
  MANIFEST_MISSING: "manifest-missing",
  MANIFEST_INVALID: "manifest-invalid",
  POLICY_VIOLATION: "local-only-policy-violation",
  SCHEMA_NEWER: "manifest-schema-newer",
  LEGACY_MANIFEST: "legacy-manifest",
  LOCAL_INVALID: "local-config-state-invalid",
  INTEGRITY_DIFFERS: "managed-integrity-differs",
  OK: "ok"
} as const);

export interface DoctorReport { level: DoctorLevel; code: (typeof DOCTOR_CODE)[keyof typeof DOCTOR_CODE]; message: string }

/** Printed prefix of each level; formatting happens only at the CLI edge. */
const DOCTOR_PREFIX: Record<DoctorLevel, string> = { [DOCTOR_LEVEL.OK]: "OK", [DOCTOR_LEVEL.WARN]: DIAGNOSTIC_LEVEL.WARN, [DOCTOR_LEVEL.ERROR]: DIAGNOSTIC_LEVEL.ERROR };

const report = (level: DoctorLevel, code: DoctorReport["code"], message: string): DoctorReport => ({ level, code, message });

/** Validates the installed workflow manifest and local config/state, producing the structured result once. */
export const doctorReport = (root: string, strict = false): DoctorReport => {
  const read = readManifestFile(root);
  if (read.status === MANIFEST_READ_STATUS.MISSING) return report(DOCTOR_LEVEL.ERROR, DOCTOR_CODE.MANIFEST_MISSING, ".agents/aidlc/manifest.json is missing. Run npx @felixdotgo/aidlc-kit init --yes.");
  if (read.status === MANIFEST_READ_STATUS.INVALID) return report(DOCTOR_LEVEL.ERROR, DOCTOR_CODE.MANIFEST_INVALID, "workflow manifest is invalid JSON.");
  const parsed = read.value;
  if (parsed.remoteUpdates || parsed.source !== MANIFEST_SOURCE.LOCAL_PACKAGE_ASSETS || (parsed.managedBy !== MANAGED_BY.AIDLC_KIT && parsed.managedBy !== MANAGED_BY.AIDLC_WORKFLOW)) return report(DOCTOR_LEVEL.ERROR, DOCTOR_CODE.POLICY_VIOLATION, "workflow manifest violates local-only asset policy.");
  if (typeof parsed.schemaVersion === "number" && parsed.schemaVersion > 2) return report(DOCTOR_LEVEL.ERROR, DOCTOR_CODE.SCHEMA_NEWER, `installed manifest schema ${parsed.schemaVersion} is newer than this CLI supports.`);
  const manifest = readManifest(root);
  if (!manifest) return strict ? report(DOCTOR_LEVEL.ERROR, DOCTOR_CODE.LEGACY_MANIFEST, "legacy manifest requires an explicit user-run npm/npx upgrade.") : report(DOCTOR_LEVEL.WARN, DOCTOR_CODE.LEGACY_MANIFEST, "legacy manifest detected; no registry check was performed.");
  try { loadProjectConfig(root); loadState(root); } catch (error) { return report(DOCTOR_LEVEL.ERROR, DOCTOR_CODE.LOCAL_INVALID, `local config/state is invalid: ${error instanceof Error ? error.message : String(error)}`); }
  const modified = modifiedManagedPaths(root, manifest);
  if (modified.length) return report(strict ? DOCTOR_LEVEL.ERROR : DOCTOR_LEVEL.WARN, DOCTOR_CODE.INTEGRITY_DIFFERS, `managed integrity differs: ${modified.join(", ")}`);
  return report(DOCTOR_LEVEL.OK, DOCTOR_CODE.OK, `local workflow ${manifest.packageVersion} is valid; remote updates are disabled.`);
};

/** Formats a structured doctor report as the CLI line (`LEVEL: message`). */
export const formatDoctorReport = (result: DoctorReport): string => `${DOCTOR_PREFIX[result.level]}: ${result.message}`;

/** Printed doctor line; kept for callers that consume the formatted string. */
export const doctor = (root: string, strict = false): string => formatDoctorReport(doctorReport(root, strict));

export const doctorData = (root: string, strict = false): { level: DoctorLevel; message: string; strict: boolean } => {
  const result = doctorReport(root, strict);
  return { level: result.level, message: formatDoctorReport(result), strict };
};
