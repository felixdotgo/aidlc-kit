/**
 * Responsibility: execution items of a task: dependency DAG and readiness, owned-path partition overlap and batch selection.
 * `loopPartitionStrict` is the only function here that reads the environment and the project config (the small-change
 * track in `small-change.mjs` reads them too).
 */
/** @typedef {import("./types.mjs").Worker} Worker */
/** @typedef {import("./types.mjs").TaskItem} TaskItem */
/** @typedef {import("./types.mjs").Task} Task */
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

const hasDuplicates = (/** @type {readonly unknown[]} */ list) => new Set(list).size !== list.length;

const invalidDependsOn = (/** @type {unknown} */ dependsOn) => {
  return !Array.isArray(dependsOn)
    || hasDuplicates(dependsOn)
    || dependsOn.some((dep) => typeof dep !== "string" || !dep);
};

const invalidOwnedPath = (/** @type {string} */ path) => {
  return typeof path !== "string"
    || !path
    || isAbsolute(path)
    || path === ".."
    || path.startsWith("../")
    || path.includes("\\")
    || path.split("/").includes("..");
};

const invalidOwnedPaths = (/** @type {unknown} */ ownedPaths) => {
  return !Array.isArray(ownedPaths) || hasDuplicates(ownedPaths) || ownedPaths.some(invalidOwnedPath);
};

/** True when `tags` is not a list of at most `WORKER_TAGS_MAX` distinct ID-shaped worker tags. */
export const invalidWorkerTags = (/** @type {unknown} */ tags) => {
  return !Array.isArray(tags)
    || tags.length > WORKER_TAGS_MAX
    || hasDuplicates(tags)
    || tags.some((tag) => typeof tag !== "string" || !ID_PATTERN.test(tag));
};

/** Reject an item whose declared dependencies, owned paths or required worker tags are malformed. */
const assertItemDeclarations = (/** @type {Task} */ task, /** @type {TaskItem} */ item) => {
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
export const readyTaskItems = (/** @type {Task} */ task) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item]));
  if (byId.size !== task.tasks.length) throw new Error(`Duplicate execution item: ${task.id}`);
  const visiting = new Set();
  const visited = new Set();
  const visit = (/** @type {string} */ id) => {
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
const ownedPathKey = (/** @type {string} */ path) => String(path).replace(/\/+$/, "");

/** True when two owned paths are equal or one contains the other by path segment. */
export const pathOverlaps = (/** @type {string} */ left, /** @type {string} */ right) => {
  const a = ownedPathKey(left);
  const b = ownedPathKey(right);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
};

/** True when any path of `left` overlaps any path of `right`. */
export const pathsOverlap = (/** @type {string[]} */ left = [], /** @type {string[]} */ right = []) => left.some((a) => right.some((b) => pathOverlaps(a, b)));

const itemAncestors = (/** @type {Task} */ task) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item]));
  const memo = new Map();
  const walk = (/** @type {string} */ id, trail = new Set()) => {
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
  return (/** @type {string} */ id) => walk(id);
};

/**
 * Pairs of open items that may run concurrently (neither depends on the other).
 * @returns {TaskItem[][]}
 */
export const concurrentItemPairs = (/** @type {Task} */ task) => {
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
export const partitionDiagnostics = (/** @type {Task} */ task, { strict = true } = {}) => {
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
    const shared = (a.ownedPaths ?? []).filter((/** @type {string} */ path) => (b.ownedPaths ?? []).some((other) => pathOverlaps(path, other)));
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
const scopedOpenItems = (/** @type {Task} */ task) => (task.tasks ?? []).filter((item) => {
  return !SETTLED_ITEM_STATUSES.includes(item.status) && Array.isArray(item.ownedPaths) && item.ownedPaths.length;
});

/** Overlap between this task's open scoped items and another task's: involved item IDs and shared paths. */
const crossTaskOverlap = (/** @type {TaskItem[]} */ mine, /** @type {TaskItem[]} */ theirs) => {
  const itemIds = { mine: new Set(), theirs: new Set() };
  const shared = new Set();
  for (const a of mine) {
    for (const b of theirs) {
      const common = /** @type {string[]} */ (a.ownedPaths).filter((
        /** @type {string} */ path
      ) => /** @type {string[]} */ (b.ownedPaths).some((other) => pathOverlaps(path, other)));
      if (!common.length) continue;
      itemIds.mine.add(a.id);
      itemIds.theirs.add(b.id);
      for (const path of common) shared.add(path);
    }
  }
  return { mine: [...itemIds.mine], theirs: [...itemIds.theirs], shared: [...shared] };
};

/** Approve-plan cross-task check: one WARN per other unfinished task whose open items own paths overlapping this task's. */
export const crossTaskOverlapDiagnostics = (/** @type {Task} */ task, /** @type {Task[]} */ otherTasks = []) => {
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
export const loopPartitionStrict = (/** @type {string} */ root) => {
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
export const selectBuildBatch = (
  /** @type {Task} */ task,
  { capacity = Infinity, busyPaths = [], exclude = [] } = /** @type {{ capacity?: number, busyPaths?: string[], exclude?: string[] }} */ ({})
) => {
  const byId = new Map(task.tasks.map((item) => [item.id, item]));
  const selected = [];
  const deferred = [];
  const taken = /** @type {{ id: string, owned: string[] }[]} */ ([]);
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
export const effectiveWorkers = (
  providers = /** @type {Record<string, string | undefined>} */ ({}),
  configuredTags = /** @type {Record<string, string[]>} */ ({})
) => {
  return Object.entries(providers).map(([id, provider]) => {
    const implicit = provider ? [id, provider] : [id];
    return { id, tags: [...new Set([...(configuredTags[id] ?? []), ...implicit])] };
  });
};

/** True when `worker` (`{ id, tags }`) carries every tag in `requires`. */
export const workerSatisfies = (/** @type {Worker} */ worker, /** @type {string[]} */ requires = []) => requires.every((tag) => worker.tags.includes(tag));

/** @type {(a: bigint, b: bigint) => bigint} */
const gcd = (a, b) => (b === 0n ? a : gcd(b, a % b));

/** Least common multiple of 1..`count`, the exact scale that makes every `1 / k` (k <= count) an integer. */
const scaleFor = (/** @type {number} */ count) => {
  let scale = 1n;
  for (let k = 2n; k <= BigInt(count); k += 1n) scale = (scale / gcd(scale, k)) * k;
  return scale;
};

/** Indices into `workers` (roster order) of the workers satisfying each item's `requires`; built once per call. */
const eligibleIndicesByItem = (/** @type {TaskItem[]} */ items, /** @type {Worker[]} */ workers) => items.map((/** @type {TaskItem} */ item) => {
  const indices = /** @type {number[]} */ ([]);
  workers.forEach((/** @type {Worker} */ worker, index) => { if (workerSatisfies(worker, item.requires)) indices.push(index); });
  return indices;
});

/** Scarcity weight of each item: `scale / eligible workers` for an item with a non-empty `requires` that some
 * worker can take, else 0n (an item without `requires` creates no demand). Exact integers scaled by `scale`. */
const itemWeights = (
  /** @type {TaskItem[]} */ items,
  /** @type {number[][]} */ eligibleByItem,
  /** @type {bigint} */ scale
) => items.map((/** @type {TaskItem} */ item, index) => {
  const eligible = eligibleByItem[index].length;
  return item.requires?.length && eligible ? scale / BigInt(eligible) : 0n;
});

/** The worker with the lowest load among `candidates` (worker indices); ties keep roster order (the previous rule). */
const leastLoaded = (/** @type {number[]} */ candidates, /** @type {Worker[]} */ workers, /** @type {Record<string, number>} */ load) => {
  let best;
  for (const index of candidates) {
    if (best === undefined || (load[workers[index].id] ?? 0) < (load[workers[best].id] ?? 0)) best = index;
  }
  return best;
};

/** Chooser for the scarcity rule. `demand[w]` starts as the weighted demand of every item `w` is eligible for and
 * loses an item's weight when the pass reaches that item, so at each choice it is the weighted demand of the items
 * after the current one. Picks the lowest demand, then the lowest load; ties keep roster order. */
const constrainedChooser = (
  /** @type {number[][]} */ eligibleByItem,
  /** @type {bigint[]} */ weights,
  /** @type {Worker[]} */ workers,
  /** @type {Record<string, number>} */ load
) => {
  const demand = workers.map(() => 0n);
  eligibleByItem.forEach((eligible, item) => { for (const index of eligible) demand[index] += weights[item]; });
  return (/** @type {number[]} */ candidates, /** @type {number} */ item) => {
    for (const index of eligibleByItem[item]) demand[index] -= weights[item];
    let best;
    for (const index of candidates) {
      if (best === undefined || demand[index] < demand[best]
        || (demand[index] === demand[best] && (load[workers[index].id] ?? 0) < (load[workers[best].id] ?? 0))) best = index;
    }
    return best;
  };
};

/** One greedy pass in item order; `choose(candidates, itemIndex)` picks a worker index among the unused eligible ones. */
const greedyAssign = (
  /** @type {TaskItem[]} */ items,
  /** @type {Worker[]} */ workers,
  /** @type {number[][]} */ eligibleByItem,
  /** @type {(candidates: number[], index: number) => number | undefined} */ choose
) => {
  const used = new Set();
  const assigned = /** @type {{ itemId: string, workerId: string }[]} */ ([]);
  const deferred = /** @type {{ id: string, reason: string }[]} */ ([]);
  items.forEach((/** @type {TaskItem} */ item, index) => {
    const eligible = eligibleByItem[index];
    if (!eligible.length) {
      deferred.push({ id: item.id, reason: DEFER_REASON.NO_ELIGIBLE_WORKER });
      return;
    }
    const worker = choose(eligible.filter((entry) => !used.has(workers[entry].id)), index);
    if (worker === undefined) {
      deferred.push({ id: item.id, reason: DEFER_REASON.CAPACITY });
      return;
    }
    used.add(workers[worker].id);
    assigned.push({ itemId: item.id, workerId: workers[worker].id });
  });
  return { assigned, deferred };
};

/** Pair items (`{ id, requires? }`, priority order) with workers (`{ id, tags }`, effective tags) for one
 * dispatch pass; `load` maps worker ID -> active jobs. Items are assigned in order and each worker takes at most
 * one item per call. Among the unused workers carrying every required tag the choice is: (1) the lowest
 * scarcity-weighted later demand (each later item with `requires` that the worker satisfies counts
 * 1 / the number of roster workers eligible for it, compared exactly), so a worker that scarce later items need
 * stays free for them; (2) the lowest load; (3) roster order. The result is never worse than the previous rule
 * (least loaded, roster order): if that rule assigns strictly more items its result is returned. Without any
 * `requires` both rules coincide. An item whose eligible workers are all taken is deferred for capacity; an
 * item no worker of the roster can take is deferred as `no eligible worker`. Cost: eligibility is computed once
 * per call (items x workers x tags, shared by both passes) and the later demand is kept incrementally, so the two
 * passes cost items x workers instead of recomputing the demand per candidate. Pure. */
export const assignWorkers = (/** @type {TaskItem[]} */ items, /** @type {Worker[]} */ workers, load = {}) => {
  const eligibleByItem = eligibleIndicesByItem(items, workers);
  const weights = itemWeights(items, eligibleByItem, scaleFor(workers.length));
  const constrained = greedyAssign(items, workers, eligibleByItem, constrainedChooser(eligibleByItem, weights, workers, load));
  const previous = greedyAssign(items, workers, eligibleByItem, (/** @type {number[]} */ candidates) => leastLoaded(candidates, workers, load));
  return previous.assigned.length > constrained.assigned.length ? previous : constrained;
};

/** Dispatch error for items no worker of the roster can take, naming each item and its required tags. */
export const noEligibleWorkerError = (/** @type {string} */ taskId, /** @type {TaskItem[]} */ items) => {
  const details = items.map((/** @type {TaskItem} */ item) => `${item.id} (requires ${(item.requires ?? []).join(", ")})`).join("; ");
  return new Error(`No configured worker of ${taskId} carries every tag required by build item ${details}; `
    + "add the tags to a worker (loop.workers.<id>.tags in .agents/config.json) or change the item's --requires");
};
