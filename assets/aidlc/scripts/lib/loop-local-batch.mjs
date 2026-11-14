/** Pure validation and planning of a local worker batch: jobs, limits, path scopes, Docker images, credentials, and model env. */
import { isAbsolute, sep } from "node:path";
import { pathOverlaps } from "./store.mjs";
import { isLoopProvider } from "./loop-drivers.mjs";
import { CLAIM_LEASE_MS, ENV, ID_PATTERN, LOOP_LIMIT_BOUNDS, PROVIDER } from "./constants/index.mjs";

const MAX_OWNED_PATHS = 64;
/** Path segments a worker may never own. */
const FORBIDDEN_SEGMENTS = new Set([".", "..", ".git", ".agents"]);
/** Environment variable that carries a job's model, per provider (every other provider uses the Anthropic variable). */
const MODEL_ENV_BY_PROVIDER = Object.freeze({
  [PROVIDER.OPENCODE]: ENV.AIDLC_OPENCODE_MODEL,
  [PROVIDER.CODEX]: ENV.AIDLC_CODEX_MODEL,
});

/** True for a valid task, item, or worker identifier. */
export function identifier(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}

/** True for a relative, normalized path outside `.git` and `.agents` with no control characters. */
export function safePath(path) {
  if (typeof path !== "string" || path.length === 0 || isAbsolute(path) || path.includes("\\")) return false;
  if (path.split("/").some((part) => !part || FORBIDDEN_SEGMENTS.has(part))) return false;
  return !/[\x00-\x1f]/.test(path);
}

/** True when every path is safe and inside one of the `scopes` (the scope itself or below it). */
export function scoped(paths, scopes) {
  return paths.every((path) => safePath(path) && scopes.some((scope) => path === scope || path.startsWith(`${scope}/`)));
}

/** True when `worktreesRoot` is the checkout or inside it. */
export function worktreesInsideCheckout(root, worktreesRoot) {
  return root === worktreesRoot || worktreesRoot.startsWith(`${root}${sep}`);
}

/** Validate the batch identity, worktree location, and numeric limits (the first failing check throws). */
export function validateBatchParameters({ root, worktreesRoot, taskId, jobs, timeoutMs, leaseMs, maxTurns, maxStallTurns }) {
  if (!identifier(taskId) || !Array.isArray(jobs) || !jobs.length) throw new Error("Valid task and non-empty jobs are required");
  if (worktreesInsideCheckout(root, worktreesRoot)) throw new Error("Worker worktree root must be outside the integration checkout");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("Invalid timeout or lease");
  if (!Number.isSafeInteger(leaseMs) || leaseMs < CLAIM_LEASE_MS.MIN || leaseMs > CLAIM_LEASE_MS.MAX) throw new Error("Invalid timeout or lease");
  const turnsInvalid = !Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > LOOP_LIMIT_BOUNDS.maxTurns;
  const stallInvalid = !Number.isSafeInteger(maxStallTurns) || maxStallTurns < 1 || maxStallTurns > LOOP_LIMIT_BOUNDS.maxStallTurns;
  if (turnsInvalid || stallInvalid) throw new Error("Invalid worker turn or stall limit");
}

/** Drop trailing slashes and duplicates from a job's owned paths (in place), as the dispatcher may send either form. */
function normalizeOwnedPaths(job) {
  if (!Array.isArray(job.ownedPaths)) return;
  const trimmed = job.ownedPaths.map((path) => (typeof path === "string" ? path.replace(/\/+$/, "") : path)).filter((path) => path);
  job.ownedPaths = [...new Set(trimmed)];
}

/** True when a normalized job has valid ids, provider, prompt, and owned paths. */
function jobIsValid(job) {
  if (!identifier(job.itemId) || !identifier(job.workerId) || !isLoopProvider(job.agent)) return false;
  if (typeof job.prompt !== "string" || !job.prompt.trim()) return false;
  return Array.isArray(job.ownedPaths) && job.ownedPaths.length > 0 && job.ownedPaths.length <= MAX_OWNED_PATHS && job.ownedPaths.every(safePath);
}

/**
 * Normalize and validate every job: well-formed, distinct items and workers, non-overlapping scopes.
 * These are last-resort guards: the dispatcher partitions batches (selectBuildBatch), so plan data should never reach them.
 */
export function validateJobs(jobs) {
  const ids = new Set();
  const workers = new Set();
  const scopes = [];
  for (const job of jobs) {
    normalizeOwnedPaths(job);
    if (!jobIsValid(job)) throw new Error("Invalid local job");
    if (ids.has(job.itemId) || workers.has(job.workerId)) throw new Error("Items and workers must be distinct within a batch");
    ids.add(job.itemId);
    workers.add(job.workerId);
    for (const path of job.ownedPaths) {
      if (scopes.some((prior) => pathOverlaps(path, prior))) throw new Error(`Overlapping assignment scope: ${path}`);
      scopes.push(path);
    }
  }
}

/**
 * Validate the Docker settings against the jobs and resolve what each job runs with.
 * Returns `{ uid, gid, images, credentialsFor(job) }`, `images` being the image per provider used by the jobs.
 * Credential keys follow the worker's own resolved model prefix (different opencode workers may need different keys);
 * the provider key stays a fallback.
 */
export function resolveWorkerDocker({ docker, jobs, host = { platform: process.platform, uid: process.getuid?.(), gid: process.getgid?.() } }) {
  const hasImages = docker && typeof docker.images === "object" && !Array.isArray(docker.images);
  const configured = docker && (typeof docker.image === "string" || hasImages);
  if (host.platform !== "linux" || !configured || !docker.credentials || typeof docker.credentials !== "object") {
    throw new Error("Linux Docker worker isolation and explicit image and provider credentials are required");
  }
  for (const job of jobs) {
    if (job.model !== undefined && typeof job.model !== "string") throw new Error("Invalid local job model");
  }
  if (!host.uid || !host.gid) throw new Error("Docker workers require a non-root host user");
  const images = {};
  for (const agent of new Set(jobs.map((job) => job.agent))) {
    const specific = hasImages && typeof docker.images[agent] === "string" && docker.images[agent] ? docker.images[agent] : undefined;
    const agentImage = specific ?? docker.image;
    if (typeof agentImage !== "string" || !agentImage) throw new Error(`Worker Docker image is required for provider ${agent}`);
    images[agent] = agentImage;
  }
  const credentialsFor = (job) => docker.credentials[job.workerId] ?? docker.credentials[job.agent];
  return { uid: host.uid, gid: host.gid, images, credentialsFor };
}

/** A job's model reaches the agent via its provider-specific variable; the container itself only ever receives credential keys. */
export function jobModelEnv(job, baseEnv) {
  if (typeof job.model !== "string" || !job.model.trim()) return baseEnv;
  return { ...baseEnv, [MODEL_ENV_BY_PROVIDER[job.agent] ?? ENV.ANTHROPIC_MODEL]: job.model.trim() };
}
