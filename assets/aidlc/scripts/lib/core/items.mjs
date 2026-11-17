/**
 * Responsibility: execution items of a task: dependency DAG and readiness, owned-path partition overlap and batch selection.
 * `loopPartitionStrict` is the only function here that reads the environment and the project config (the small-change
 * track in `small-change.mjs` reads them too).
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  DIAGNOSTIC_CODE, DIAGNOSTIC_LEVEL, ENV, FLEET_ENABLED_FLAG, ID_PATTERN, ITEM_STATUS, LOOP_MODE, OPEN_ITEM_STATUSES, SETTLED_ITEM_STATUSES,
  TERMINAL_TASK_STATUSES, WORKER_TAGS_MAX
} from "../constants/index.mjs";
import { projectConfigPath } from "./paths.mjs";

/** Defer reasons reported by `selectBuildBatch` and `assignWorkers`. */
export const DEFER_REASON = Object.freeze({
  UNRESOLVED_ASSIGNMENT: "unresolved assignment",
  NO_OWNED_PATHS: "no owned paths",
  BUSY_PATH: "busy path held by an active assignment",
  CAPACITY: "capacity",
  NO_ELIGIBLE_WORKER: "no eligible worker"
});

const hasDuplicates = (list) => new Set(list).size !== list.length;

const invalidDependsOn = (dependsOn) => {
  return !Array.isArray(dependsOn)
    || hasDuplicates(dependsOn)
    || dependsOn.some((dep) => typeof dep !== "string" || !dep);
};

const invalidOwnedPath = (path) => {
  return typeof path !== "string"
    || !path
    || isAbsolute(path)
    || path === ".."
    || path.startsWith("../")
    || path.includes("\\")
    || path.split("/").includes("..");
};

const invalidOwnedPaths = (ownedPaths) => {
  return !Array.isArray(ownedPaths) || hasDuplicates(ownedPaths) || ownedPaths.some(invalidOwnedPath);
};

/** True when `tags` is not a list of at most `WORKER_TAGS_MAX` distinct ID-shaped worker tags. */
export const invalidWorkerTags = (tags) => {
  return !Array.isArray(tags)
    || tags.length > WORKER_TAGS_MAX
    || hasDuplicates(tags)
    || tags.some((tag) => typeof tag !== "string" || !ID_PATTERN.test(tag));
};

/** Reject an item whose declared dependencies, owned paths or required worker tags are malformed. */
const assertItemDeclarations = (task, item) => {
  if (item.dependsOn !== undefined && invalidDependsOn(item.dependsOn)) {
    throw new Error(`Invalid execution dependencies: ${task.id}/${item.id}`);
  }
  if (item.ownedPaths !== undefined && invalidOwnedPaths(item.ownedPaths)) {
    throw new Error(`Invalid owned paths: ${task.id}/${item.id}`);
  }
  if (item.requires !== undefined && invalidWorkerTags(item.requires)) {
    throw new Error(`Invalid required worker tags (at most ${WORKER_TAGS_MAX} distinct IDs): ${task.id}/${item.id}`);
  }
};

/** Dependency-ready and blocked open items of a task; throws on duplicates, cycles and unknown dependencies. */
export const readyTaskItems = (task) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item]));
  if (byId.size !== task.tasks.length) throw new Error(`Duplicate execution item: ${task.id}`);
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) throw new Error(`Cyclic execution dependency: ${task.id}/${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (dep === id || !byId.has(dep)) throw new Error(`Unknown execution dependency: ${task.id}/${id}/${dep}`);
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const item of task.tasks) {
    assertItemDeclarations(task, item);
    visit(item.id);
  }
  const ready = [];
  const blocked = [];
  for (const item of task.tasks) {
    const waitingOn = (item.dependsOn ?? []).filter((dep) => byId.get(dep)?.status !== ITEM_STATUS.DONE);
    if (item.status === ITEM_STATUS.DONE && waitingOn.length) {
      throw new Error(`Completed item has incomplete prerequisites: ${task.id}/${item.id}`);
    }
    if (!OPEN_ITEM_STATUSES.includes(item.status)) continue;
    if (waitingOn.length) blocked.push({ id: item.id, waitingOn });
    else ready.push(item.id);
  }
  return { ready, blocked };
};

/* Parallel work partition: owned paths overlap by path segment (`a` overlaps `a/b`, not `ab`).
 * Two open items can run concurrently unless one is a direct or transitive dependency of the other. */
const ownedPathKey = (path) => String(path).replace(/\/+$/, "");

/** True when two owned paths are equal or one contains the other by path segment. */
export const pathOverlaps = (left, right) => {
  const a = ownedPathKey(left);
  const b = ownedPathKey(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
};

/** True when any path of `left` overlaps any path of `right`. */
export const pathsOverlap = (left = [], right = []) => left.some((a) => right.some((b) => pathOverlaps(a, b)));

const itemAncestors = (task) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item]));
  const memo = new Map();
  const walk = (id, trail = new Set()) => {
    if (memo.has(id)) return memo.get(id);
    const found = new Set();
    if (trail.has(id)) return found;
    trail.add(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      found.add(dep);
      for (const deeper of walk(dep, trail)) found.add(deeper);
    }
    trail.delete(id);
    memo.set(id, found);
    return found;
  };
  return (id) => walk(id);
};

/** Pairs of open items that may run concurrently (neither depends on the other). */
export const concurrentItemPairs = (task) => {
  const open = task.tasks.filter((item) => !SETTLED_ITEM_STATUSES.includes(item.status));
  const ancestors = itemAncestors(task);
  const pairs = [];
  for (let i = 0; i < open.length; i += 1) {
    for (let j = i + 1; j < open.length; j += 1) {
      const a = open[i];
      const b = open[j];
      if (!ancestors(a.id).has(b.id) && !ancestors(b.id).has(a.id)) pairs.push([a, b]);
    }
  }
  return pairs;
};

/** Approve-plan partition check. `strict` (enabled loop) makes findings ERRORs; otherwise WARNs. */
export const partitionDiagnostics = (task, { strict = true } = {}) => {
  const level = strict ? DIAGNOSTIC_LEVEL.ERROR : DIAGNOSTIC_LEVEL.WARN;
  const diagnostics = [];
  const unscoped = task.tasks.filter((item) => {
    return !SETTLED_ITEM_STATUSES.includes(item.status) && !(Array.isArray(item.ownedPaths) && item.ownedPaths.length);
  });
  if (unscoped.length) {
    diagnostics.push({
      level,
      code: DIAGNOSTIC_CODE.PARTITION_SCOPE,
      message: `Build items need owned paths (--owns) for parallel workers: ${unscoped.map((item) => item.id).join(", ")}`
    });
  }
  for (const [a, b] of concurrentItemPairs(task)) {
    const shared = (a.ownedPaths ?? []).filter((path) => (b.ownedPaths ?? []).some((other) => pathOverlaps(path, other)));
    if (shared.length) {
      diagnostics.push({
        level,
        code: DIAGNOSTIC_CODE.PARTITION_OVERLAP,
        message: `Items ${a.id} and ${b.id} can run concurrently but both own ${shared.join(", ")}; `
          + "split the paths or add --depends-on"
      });
    }
  }
  return diagnostics;
};

/** Non-settled items of `task` that declare owned paths. */
const scopedOpenItems = (task) => (task.tasks ?? []).filter((item) => {
  return !SETTLED_ITEM_STATUSES.includes(item.status) && Array.isArray(item.ownedPaths) && item.ownedPaths.length;
});

/** Overlap between this task's open scoped items and another task's: involved item IDs and shared paths. */
const crossTaskOverlap = (mine, theirs) => {
  const itemIds = { mine: new Set(), theirs: new Set() };
  const shared = new Set();
  for (const a of mine) {
    for (const b of theirs) {
      const common = a.ownedPaths.filter((path) => b.ownedPaths.some((other) => pathOverlaps(path, other)));
      if (!common.length) continue;
      itemIds.mine.add(a.id);
      itemIds.theirs.add(b.id);
      for (const path of common) shared.add(path);
    }
  }
  return { mine: [...itemIds.mine], theirs: [...itemIds.theirs], shared: [...shared] };
};

/** Approve-plan cross-task check: one WARN per other unfinished task whose open items own paths overlapping this task's. */
export const crossTaskOverlapDiagnostics = (task, otherTasks = []) => {
  const mine = scopedOpenItems(task);
  if (!mine.length) return [];
  const diagnostics = [];
  for (const other of otherTasks) {
    if (!other || other.id === task.id || TERMINAL_TASK_STATUSES.includes(other.status)) continue;
    const overlap = crossTaskOverlap(mine, scopedOpenItems(other));
    if (!overlap.shared.length) continue;
    diagnostics.push({
      level: DIAGNOSTIC_LEVEL.WARN,
      code: DIAGNOSTIC_CODE.PARTITION_CROSS_TASK,
      message: `Task ${other.id} has open items (${overlap.theirs.join(", ")}) owning paths shared with this task's items `
        + `(${overlap.mine.join(", ")}): ${overlap.shared.join(", ")}; coordinate the order of the two tasks`
    });
  }
  return diagnostics;
};

/** The partition check is strict when the loop is enabled: `loop.mode` local/fleet in the project config, or
 * running inside a fleet-enabled coordination service. A missing config means the default `off`; an
 * unreadable or corrupt config fails closed (strict). Besides the small-change track (`small-change.mjs`), this is the
 * only core code that reads `process.env` and the project config. */
export const loopPartitionStrict = (root) => {
  if (process.env[ENV.MCP_FLEET_ENABLED] === FLEET_ENABLED_FLAG) return true;
  if (root === undefined) return false;
  const path = projectConfigPath(root);
  if (!existsSync(path)) return false;
  try {
    const mode = JSON.parse(readFileSync(path, "utf8"))?.loop?.mode;
    return mode === LOOP_MODE.LOCAL || mode === LOOP_MODE.FLEET;
  } catch {
    return true;
  }
};

/** Pick the next dispatchable batch: dependency-ready items in plan order, at most `capacity`,
 * skipping items that overlap each other, `busyPaths`, or are listed in `exclude`. Never throws for overlap. */
export const selectBuildBatch = (task, { capacity = Infinity, busyPaths = [], exclude = [] } = {}) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item]));
  const selected = [];
  const deferred = [];
  const taken = [];
  for (const id of readyTaskItems(task).ready) {
    const owned = byId.get(id)?.ownedPaths ?? [];
    if (exclude.includes(id)) {
      deferred.push({ id, reason: DEFER_REASON.UNRESOLVED_ASSIGNMENT });
      continue;
    }
    if (!owned.length) {
      deferred.push({ id, reason: DEFER_REASON.NO_OWNED_PATHS });
      continue;
    }
    if (pathsOverlap(owned, busyPaths)) {
      deferred.push({ id, reason: DEFER_REASON.BUSY_PATH });
      continue;
    }
    const clash = taken.find((entry) => pathsOverlap(owned, entry.owned));
    if (clash) {
      deferred.push({ id, reason: `overlaps ${clash.id}` });
      continue;
    }
    if (selected.length >= capacity) {
      deferred.push({ id, reason: DEFER_REASON.CAPACITY });
      continue;
    }
    selected.push(id);
    taken.push({ id, owned });
  }
  return { selected, deferred };
};

/* Worker selection by tags: a worker can take an item when its effective tags include every tag in `requires`. */

/** Effective workers in roster order: configured tags plus the implicit tags, the worker's own ID and its
 * provider name. `providers` maps worker ID -> provider (undefined when unknown); `configuredTags` maps
 * worker ID -> configured tags. */
export const effectiveWorkers = (providers = {}, configuredTags = {}) => {
  return Object.entries(providers).map(([id, provider]) => {
    const implicit = provider ? [id, provider] : [id];
    return { id, tags: [...new Set([...(configuredTags[id] ?? []), ...implicit])] };
  });
};

/** True when `worker` (`{ id, tags }`) carries every tag in `requires`. */
export const workerSatisfies = (worker, requires = []) => requires.every((tag) => worker.tags.includes(tag));

/** Number of `laterItems` with a non-empty `requires` that `worker` satisfies: how much the later items need it. */
const laterDemand = (worker, laterItems) =>
  laterItems.filter((item) => item.requires?.length && workerSatisfies(worker, item.requires)).length;

/** The best worker among `candidates`: lowest later demand, then lowest load; ties keep roster order. */
const pickWorker = (candidates, laterItems, load) => {
  let best;
  let bestDemand = 0;
  for (const worker of candidates) {
    const demand = laterDemand(worker, laterItems);
    if (!best || demand < bestDemand || (demand === bestDemand && (load[worker.id] ?? 0) < (load[best.id] ?? 0))) {
      best = worker;
      bestDemand = demand;
    }
  }
  return best;
};

/** Pair items (`{ id, requires? }`, priority order) with workers (`{ id, tags }`, effective tags) for one
 * dispatch pass; `load` maps worker ID -> active jobs. Items are assigned in order and each worker takes at most
 * one item per call. Among the unused workers carrying every required tag the choice is: (1) the lowest later
 * demand, the number of later items with `requires` the worker satisfies, so a worker that later constrained
 * items need stays free for them; (2) the lowest load; (3) roster order. Without any `requires` the later
 * demand is 0 for everyone, so load and roster order decide. An item whose eligible workers are all taken is
 * deferred for capacity; an item no worker of the roster can take is deferred as `no eligible worker`. Pure. */
export const assignWorkers = (items, workers, load = {}) => {
  const used = new Set();
  const assigned = [];
  const deferred = [];
  items.forEach((item, index) => {
    const eligible = workers.filter((worker) => workerSatisfies(worker, item.requires));
    if (!eligible.length) {
      deferred.push({ id: item.id, reason: DEFER_REASON.NO_ELIGIBLE_WORKER });
      return;
    }
    const worker = pickWorker(eligible.filter((entry) => !used.has(entry.id)), items.slice(index + 1), load);
    if (!worker) {
      deferred.push({ id: item.id, reason: DEFER_REASON.CAPACITY });
      return;
    }
    used.add(worker.id);
    assigned.push({ itemId: item.id, workerId: worker.id });
  });
  return { assigned, deferred };
};

/** Dispatch error for items no worker of the roster can take, naming each item and its required tags. */
export const noEligibleWorkerError = (taskId, items) => {
  const details = items.map((item) => `${item.id} (requires ${(item.requires ?? []).join(", ")})`).join("; ");
  return new Error(`No configured worker of ${taskId} carries every tag required by build item ${details}; `
    + "add the tags to a worker (loop.workers.<id>.tags in .agents/config.json) or change the item's --requires");
};
