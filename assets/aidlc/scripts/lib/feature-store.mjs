import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { assertNoSymlinkPath, writeProjection } from "./fs-safe.mjs";
import { nextAction, ownEntry } from "./store.mjs";
import { listFeaturesFromDb, loadFeatureFromDb, openStateDb, saveFeatureToDb } from "./store-sqlite.mjs";
import { ID_PATTERN, NEXT_ACTION, TASK_STATUS } from "./constants/index.mjs";

/** Version written into every feature manifest. */
export const FEATURE_SCHEMA_VERSION = 1;
/** Project-relative directory of the feature manifest projections. */
const FEATURES_DIR_REL = ".agents/data/features";
const MANIFEST_EXTENSION = ".json";

const checkedId = (id) => { if (!ID_PATTERN.test(id ?? "")) throw new Error(`Invalid feature/task id: ${id}`); return id; };
const directory = (root) => join(root, FEATURES_DIR_REL);
const pathOf = (root, id) => join(directory(root), `${checkedId(id)}${MANIFEST_EXTENSION}`);
const safePath = (root, id) => {
  assertNoSymlinkPath(root, `${FEATURES_DIR_REL}/${checkedId(id)}${MANIFEST_EXTENSION}`, { message: `Feature path crosses symlink: ${id}` });
  return pathOf(root, id);
};

/** The live or archived task named `id` (own entries only: ids such as `constructor` are not inherited members). */
const taskOf = (state, id) => ownEntry(state.tasks, id) ?? ownEntry(state.archive, id);

export const validateFeature = (feature, state) => {
  if (!feature || feature.schemaVersion !== FEATURE_SCHEMA_VERSION || !ID_PATTERN.test(feature.id ?? "") || typeof feature.integrationBranch !== "string" || !feature.integrationBranch.trim() || !Array.isArray(feature.tasks)) throw new Error("Invalid feature manifest");
  const byId = new Map();
  for (const item of feature.tasks) {
    if (!ID_PATTERN.test(item?.id ?? "") || !Array.isArray(item.dependsOn) || new Set(item.dependsOn).size !== item.dependsOn.length || byId.has(item.id)) throw new Error(`Invalid feature task: ${item?.id}`);
    if (!taskOf(state, item.id)) throw new Error(`Unknown feature task: ${item.id}`);
    byId.set(item.id, item);
  }
  const visiting = new Set(); const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) throw new Error(`Cyclic feature dependency: ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id).dependsOn) {
      if (!byId.has(dep)) throw new Error(`Unknown feature dependency: ${id}/${dep}`);
      visit(dep);
    }
    visiting.delete(id); visited.add(id);
  };
  for (const id of byId.keys()) visit(id);
  return feature;
};

export const loadFeature = (root, id, state) => {
  const path = safePath(root, id);
  const db = openStateDb(root);
  const stored = loadFeatureFromDb(db, id);
  if (stored !== undefined) return validateFeature(stored, state);
  if (!existsSync(path)) return undefined;
  const feature = validateFeature(JSON.parse(readFileSync(path, "utf8")), state);
  saveFeatureToDb(db, id, feature);
  return feature;
};
export const listFeatures = (root, state) => {
  const db = openStateDb(root);
  if (existsSync(directory(root))) for (const name of readdirSync(directory(root)).filter((entry) => entry.endsWith(MANIFEST_EXTENSION))) {
    const id = name.slice(0, -MANIFEST_EXTENSION.length);
    if (!loadFeatureFromDb(db, id)) {
      const feature = validateFeature(JSON.parse(readFileSync(join(directory(root), name), "utf8")), state);
      saveFeatureToDb(db, id, feature);
    }
  }
  return listFeaturesFromDb(db).map(({ manifest }) => validateFeature(manifest, state));
};
export const saveFeature = (root, feature, state) => {
  validateFeature(feature, state);
  const db = openStateDb(root);
  saveFeatureToDb(db, feature.id, feature);
  const path = safePath(root, feature.id);
  writeProjection(path, `${JSON.stringify(feature, null, 2)}\n`);
  return feature;
};
export const readyFeatureTasks = (feature, state) => {
  validateFeature(feature, state);
  const ready = []; const blocked = [];
  for (const item of feature.tasks) {
    const task = taskOf(state, item.id);
    if (task.status === TASK_STATUS.DONE) continue;
    if (task.status === TASK_STATUS.CLOSED || task.status === TASK_STATUS.SUPERSEDED) { blocked.push({ id: item.id, waitingOn: [], reason: `Task is ${task.status}` }); continue; }
    const waitingOn = item.dependsOn.filter((id) => taskOf(state, id)?.status !== TASK_STATUS.DONE);
    if (waitingOn.length) blocked.push({ id: item.id, waitingOn });
    else ready.push({ id: item.id, nextAction: ownEntry(state.tasks, item.id) ? nextAction(ownEntry(state.tasks, item.id)) : { classification: NEXT_ACTION.TERMINAL, outcome: task.status } });
  }
  return { id: feature.id, ready, blocked };
};
