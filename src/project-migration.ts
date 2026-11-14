import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { OWNERSHIP_CLASS, PLAN_ACTION } from "./model.js";
import type { PlannedWrite } from "./model.js";
import { resolveProjectPath } from "./project-path.js";

/** Owner id of project-owned files; no shared constant exists for it yet. */
const PROJECT_OWNER = Object.freeze({ AIDLC_PROJECT: "aidlc-project" });

const safePath = (root: string, relative: string): string => resolveProjectPath(root, relative, "Unsafe migration path");

/* Legacy `.aidlc/...` path translation into the canonical `.agents/` layout. */
const legacyReference = (value: string): string => {
  if (value === ".aidlc/config.json") return ".agents/config.json";
  if (value === ".aidlc/index") return ".agents/index";
  if (value.startsWith(".aidlc/index/")) return `.agents/data/index/${value.slice(".aidlc/index/".length)}`;
  if (value === ".aidlc") return ".agents/project";
  if (value.startsWith(".aidlc/")) return `.agents/project/${value.slice(".aidlc/".length)}`;
  return value;
};

const rewriteStrings = (value: unknown): unknown => Array.isArray(value) ? value.map((entry) => typeof entry === "string" ? legacyReference(entry) : entry) : value;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Migrates the legacy loop roster in place to `loop.lead` / `loop.workers`, each
 * `{ "provider", "model"? }`: `loop.agents.{lead,workers}` (a bare provider string
 * such as `"codex"`, or an object) moves up into `loop`, a pre-release `loop.models`
 * entry (`{ lead: { model }, workers: { id: { model } } }`) is folded into its entry
 * as `model`, and `loop.agents` / `loop.models` are removed. An existing `loop.lead`
 * or `loop.workers` wins over the legacy wrapper, an entry's own `model` is never
 * overwritten, and a model for an unconfigured worker is dropped. When the legacy
 * wrapper is removed the block is rebuilt as `mode, lead, workers`, then the remaining
 * keys in their original order; an already-flat block keeps its key order.
 */
const migrateLoopRoster = (config: Record<string, unknown>): void => {
  const loop = config.loop;
  if (!isRecord(loop)) return;
  const legacy = isRecord(loop.agents) ? loop.agents : {};
  const models = isRecord(loop.models) ? loop.models : {};
  const modelWorkers = isRecord(models.workers) ? models.workers : {};
  const modelOf = (entry: unknown): string | undefined => isRecord(entry) && typeof entry.model === "string" ? entry.model : undefined;
  const migrate = (entry: unknown, model: string | undefined): unknown => {
    const base = typeof entry === "string" ? { provider: entry } : entry;
    if (!isRecord(base) || model === undefined || base.model !== undefined) return base;
    return { ...base, model };
  };
  const leadSource = loop.lead !== undefined ? loop.lead : legacy.lead;
  const workersSource = loop.workers !== undefined ? loop.workers : legacy.workers;
  const lead = leadSource === undefined ? undefined : migrate(leadSource, modelOf(models.lead));
  let workers: unknown = workersSource;
  if (isRecord(workersSource)) {
    const migrated: Record<string, unknown> = {};
    for (const [id, entry] of Object.entries(workersSource)) migrated[id] = migrate(entry, Object.hasOwn(modelWorkers, id) ? modelOf(modelWorkers[id]) : undefined);
    workers = migrated;
  }
  if (!Object.hasOwn(loop, "agents") && !Object.hasOwn(loop, "models")) {
    // Already flat: only convert bare provider strings in place, keeping key order.
    if (lead !== undefined) loop.lead = lead;
    if (workers !== undefined) loop.workers = workers;
    return;
  }
  const rest = Object.fromEntries(Object.entries(loop).filter(([key]) => !["mode", "lead", "workers", "agents", "models"].includes(key)));
  const rebuilt: Record<string, unknown> = { ...(loop.mode !== undefined ? { mode: loop.mode } : {}), ...(lead !== undefined ? { lead } : {}), ...(workers !== undefined ? { workers } : {}), ...rest };
  for (const key of Object.keys(loop)) delete loop[key];
  Object.assign(loop, rebuilt);
};

/** Rewrites legacy `.aidlc/` path references inside the JSON file formats that are known to hold them. */
const rewriteKnownJson = (relative: string, content: Buffer): { content: string; changed: boolean } | undefined => {
  const isConfig = relative === "config.json";
  const isProfile = /^profiles\/.+\/profile\.json$/.test(relative);
  const isAdapter = /^adapters\/.+\/adapter\.json$/.test(relative);
  if (!isConfig && !isProfile && !isAdapter) return undefined;
  const source = content.toString("utf8");
  const value = JSON.parse(source) as Record<string, unknown>;
  const before = JSON.stringify(value);
  if (isConfig || isProfile) {
    const discovery = value.discovery as Record<string, unknown> | undefined;
    const specs = value.specs as Record<string, unknown> | undefined;
    const rules = value.rules as Record<string, unknown> | undefined;
    if (discovery) {
      discovery.roots = rewriteStrings(discovery.roots);
      discovery.workspaceMarkers = rewriteStrings(discovery.workspaceMarkers);
    }
    if (specs) specs.roots = rewriteStrings(specs.roots);
    if (rules) rules.include = rewriteStrings(rules.include);
  }
  if (isConfig) migrateLoopRoster(value);
  if (isAdapter) {
    value.detect = rewriteStrings(value.detect);
    if (Array.isArray(value.files)) for (const file of value.files) {
      if (file && typeof file === "object" && typeof (file as Record<string, unknown>).path === "string") {
        (file as Record<string, unknown>).path = legacyReference((file as Record<string, unknown>).path as string);
      }
    }
  }
  const changed = before !== JSON.stringify(value);
  return { content: changed ? `${JSON.stringify(value, null, 2)}\n` : source, changed };
};

const migrationPayload = (relative: string, source: Buffer): Pick<PlannedWrite, "content" | "contentEncoding"> => {
  const rewritten = rewriteKnownJson(relative, source);
  return rewritten ? { content: rewritten.content } : { content: source.toString("base64"), contentEncoding: "base64" };
};

const payloadBuffer = (item: Pick<PlannedWrite, "content" | "contentEncoding">): Buffer => item.contentEncoding === "base64" ? Buffer.from(item.content, "base64") : Buffer.from(item.content, "utf8");

const legacyDestination = (relative: string): string => {
  if (relative === "config.json") return ".agents/config.json";
  if (relative === "index") return ".agents/index";
  if (relative.startsWith("index/")) return `.agents/data/index/${relative.slice("index/".length)}`;
  return `.agents/project/${relative}`;
};

/** Plans the copy of one legacy file into its destination, including a tracked delete of the source. */
const planMigrationFile = (project: string, plan: PlannedWrite[], sourcePath: string, destinationPath: string, legacyRelative: string): void => {
  const source = safePath(project, sourcePath);
  const payload = migrationPayload(legacyRelative, readFileSync(source));
  const destination = safePath(project, destinationPath);
  const existingPlan = plan.find((item) => item.path === destinationPath);
  const destinationContent = existingPlan && ([PLAN_ACTION.UPDATE, PLAN_ACTION.MIGRATE] as string[]).includes(existingPlan.action)
    ? payloadBuffer(existingPlan)
    : existsSync(destination) && lstatSync(destination).isFile() ? readFileSync(destination) : undefined;
  if (existsSync(destination) && !lstatSync(destination).isFile()) {
    plan.push({ path: destinationPath, owner: PROJECT_OWNER.AIDLC_PROJECT, ownershipClass: OWNERSHIP_CLASS.PROJECT, content: "", action: PLAN_ACTION.CONFLICT, reason: `legacy migration destination is not a regular file: ${sourcePath}` });
    return;
  }
  if (destinationContent) {
    if (!destinationContent.equals(payloadBuffer(payload))) {
      plan.push({ path: destinationPath, owner: PROJECT_OWNER.AIDLC_PROJECT, ownershipClass: OWNERSHIP_CLASS.PROJECT, ...payload, action: PLAN_ACTION.CONFLICT, reason: `legacy source differs from existing destination: ${sourcePath}` });
      return;
    }
  } else if (existingPlan?.action === PLAN_ACTION.CREATE) {
    if (existingPlan.ownershipClass === OWNERSHIP_CLASS.MANAGED && !payloadBuffer(existingPlan).equals(payloadBuffer(payload))) {
      Object.assign(existingPlan, { action: PLAN_ACTION.CONFLICT, reason: `legacy managed file differs from the new managed content: ${sourcePath}` });
      return;
    }
    Object.assign(existingPlan, payload, { action: PLAN_ACTION.MIGRATE, reason: `migrate legacy project file from ${sourcePath}` });
  } else {
    plan.push({ path: destinationPath, owner: PROJECT_OWNER.AIDLC_PROJECT, ownershipClass: OWNERSHIP_CLASS.PROJECT, ...payload, action: PLAN_ACTION.MIGRATE, reason: `migrate legacy project file from ${sourcePath}` });
  }
  if (!plan.some((item) => item.path === sourcePath && item.action === PLAN_ACTION.DELETE)) {
    plan.push({ path: sourcePath, owner: PROJECT_OWNER.AIDLC_PROJECT, ownershipClass: OWNERSHIP_CLASS.PROJECT, content: "", action: PLAN_ACTION.DELETE, reason: `remove migrated legacy project file after creating ${destinationPath}` });
  }
};

/** Walks the legacy `.aidlc/` tree, refusing symlinks and special entries with a conflicted plan entry. */
const planLegacyTreeMigration = (project: string, plan: PlannedWrite[]): void => {
  const legacyRoot = safePath(project, ".aidlc");
  if (!existsSync(legacyRoot)) return;
  if (lstatSync(legacyRoot).isSymbolicLink() || !lstatSync(legacyRoot).isDirectory()) {
    plan.push({ path: ".aidlc", owner: PROJECT_OWNER.AIDLC_PROJECT, ownershipClass: OWNERSHIP_CLASS.PROJECT, content: "", action: PLAN_ACTION.CONFLICT, reason: "legacy migration root must be a real directory" });
    return;
  }
  const visit = (directory: string, prefix = ""): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const sourcePath = `.aidlc/${relative}`;
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        plan.push({ path: sourcePath, owner: PROJECT_OWNER.AIDLC_PROJECT, ownershipClass: OWNERSHIP_CLASS.PROJECT, content: "", action: PLAN_ACTION.CONFLICT, reason: "legacy migration refuses symlink or special filesystem entry" });
      } else if (entry.isDirectory()) visit(safePath(project, sourcePath), relative);
      else planMigrationFile(project, plan, sourcePath, legacyDestination(relative), relative);
    }
  };
  visit(legacyRoot);
};

/** Rewrites legacy `.aidlc/` references and the legacy loop roster inside an already-installed canonical project config. */
const planExistingConfigRewrite = (project: string, plan: PlannedWrite[]): void => {
  const path = ".agents/config.json";
  const target = safePath(project, path);
  if (!existsSync(target)) return;
  const rewritten = rewriteKnownJson("config.json", readFileSync(target));
  if (!rewritten?.changed) return;
  const item = plan.find((candidate) => candidate.path === path);
  if (item) Object.assign(item, { content: rewritten.content, action: PLAN_ACTION.MIGRATE, reason: "migrate legacy references and loop roster in canonical project config" });
};

/** Moves the legacy `.agents/data/state/{repo-map,specs-index}` files into the data/index directory. */
const planLegacyIndexMigration = (project: string, plan: PlannedWrite[]): void => {
  for (const name of ["repo-map.md", "specs-index.md"]) {
    const source = `.agents/data/state/${name}`;
    if (existsSync(safePath(project, source))) planMigrationFile(project, plan, source, `.agents/data/index/${name}`, `index/${name}`);
  }
};

/** Plans the full legacy-layout migration: config rewrite, `.aidlc/` tree, and legacy index files. */
export const planProjectLayoutMigration = (project: string, plan: PlannedWrite[]): void => {
  planExistingConfigRewrite(project, plan);
  planLegacyTreeMigration(project, plan);
  planLegacyIndexMigration(project, plan);
};
