import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextAction } from "./store.mjs";
import { listFeaturesFromDb, loadFeatureFromDb, openStateDb, saveFeatureToDb } from "./store-sqlite.mjs";
import { ID_PATTERN, NEXT_ACTION, TASK_STATUS } from "./constants/index.mjs";

const checkedId = (id) => { if (!ID_PATTERN.test(id ?? "")) throw new Error(`Invalid feature/task id: ${id}`); return id; };
const directory = (root) => join(root, ".agents/data/features");
const pathOf = (root, id) => join(directory(root), `${checkedId(id)}.json`);
const safePath = (root, id) => {
  const dir = directory(root);
  let cursor = root;
  for (const part of [".agents", "data", "features"]) {
    cursor = join(cursor, part);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) throw new Error(`Feature path crosses symlink: ${id}`);
  }
  const path = pathOf(root, id);
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`Feature path crosses symlink: ${id}`);
  return path;
};

export const validateFeature = (feature, state) => {
  if (!feature || feature.schemaVersion !== 1 || !ID_PATTERN.test(feature.id ?? "") || typeof feature.integrationBranch !== "string" || !feature.integrationBranch.trim() || !Array.isArray(feature.tasks)) throw new Error("Invalid feature manifest");
  const byId = new Map();
  for (const item of feature.tasks) {
    if (!ID_PATTERN.test(item?.id ?? "") || !Array.isArray(item.dependsOn) || new Set(item.dependsOn).size !== item.dependsOn.length || byId.has(item.id)) throw new Error(`Invalid feature task: ${item?.id}`);
    if (!state.tasks[item.id] && !state.archive?.[item.id]) throw new Error(`Unknown feature task: ${item.id}`);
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
  if (existsSync(directory(root))) for (const name of readdirSync(directory(root)).filter((entry) => entry.endsWith(".json"))) {
    const id = name.slice(0, -5);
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
  mkdirSync(directory(root), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, `${JSON.stringify(feature, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
  return feature;
};
export const readyFeatureTasks = (feature, state) => {
  validateFeature(feature, state);
  const ready = []; const blocked = [];
  for (const item of feature.tasks) {
    const task = state.tasks[item.id] ?? state.archive?.[item.id];
    if (task.status === TASK_STATUS.DONE) continue;
    if (task.status === TASK_STATUS.CLOSED || task.status === TASK_STATUS.SUPERSEDED) { blocked.push({ id: item.id, waitingOn: [], reason: `Task is ${task.status}` }); continue; }
    const waitingOn = item.dependsOn.filter((id) => (state.tasks[id] ?? state.archive?.[id])?.status !== TASK_STATUS.DONE);
    if (waitingOn.length) blocked.push({ id: item.id, waitingOn });
    else ready.push({ id: item.id, nextAction: state.tasks[item.id] ? nextAction(state.tasks[item.id]) : { classification: NEXT_ACTION.TERMINAL, outcome: task.status } });
  }
  return { id: feature.id, ready, blocked };
};
