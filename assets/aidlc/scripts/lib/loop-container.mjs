/**
 * Docker access of loop workers, shared by the local and the fleet path: the Docker runner, confirmed container
 * removal, the `WorkerSandbox` port (preflight, spawnTurn, dispose) with its Docker implementation, and the one
 * container-turn routine (`runContainerTurn`) both paths run an agent turn through.
 * Every helper takes an injected `docker(args, { capture })` runner, so callers and tests choose how Docker is run.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runAgentTurn } from "./loop-drivers.mjs";
import { WORKER_CONTAINER_WORKSPACE, workerDockerInvocation } from "./loop-worker-docker.mjs";
import { COMMAND_TIMEOUT_MS } from "./constants/index.mjs";

/** PATH used for Docker commands when the host environment has none. */
const DEFAULT_DOCKER_PATH = "/usr/bin:/bin";
/** Image IDs accepted as immutable. */
const IMMUTABLE_IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

/** Default flag that forces container removal. */
const DEFAULT_FORCE_FLAG = "--force";

/** Outcome of removing a container. */
export const CONTAINER_REMOVAL = Object.freeze({
  REMOVED: "removed",
  GONE: "gone",
  ENGINE_UNAVAILABLE: "engine_unavailable",
  REMAINS: "remains"
});

/**
 * Builds a synchronous Docker runner: `docker(args)` runs silently and throws on failure;
 * `docker(args, { capture: true })` returns the trimmed stdout.
 * @param {{ hostPath?: string, execFile?: typeof execFileSync, timeoutMs?: number }} [options]
 */
export function createDockerRunner({ hostPath, execFile = execFileSync, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  const env = { PATH: hostPath ?? DEFAULT_DOCKER_PATH };
  return (args, { capture = false } = {}) => {
    if (!capture) return execFile("docker", args, { env, stdio: "ignore", timeout: timeoutMs });
    return execFile("docker", args, { env, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"] }).trim();
  };
}

/**
 * Returns the image ID of `image`, requiring it to be an immutable sha256 ID.
 * @param {(args: string[], options?: { capture?: boolean }) => string} docker
 * @param {string} image
 */
export function resolveImmutableImageId(docker, image) {
  const id = docker(["image", "inspect", "--format", "{{.Id}}", image], { capture: true });
  if (!IMMUTABLE_IMAGE_ID.test(id)) throw new Error("Docker worker image lacks immutable image ID");
  return id;
}

/**
 * Force-removes a container; returns whether Docker confirmed the removal.
 * @param {(args: string[]) => unknown} docker
 * @param {string} name
 * @param {string} [forceFlag] the `docker rm` force flag to pass
 */
export function removeContainer(docker, name, forceFlag = DEFAULT_FORCE_FLAG) {
  try {
    docker(["rm", forceFlag, name]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes a container and classifies a failed removal: an unreachable engine or a container that still
 * exists is cleanup-uncertain; a container that no longer exists counts as gone.
 * @param {(args: string[]) => unknown} docker
 * @param {string} name
 * @param {string} [forceFlag] the `docker rm` force flag to pass
 * @returns {string} one of CONTAINER_REMOVAL
 */
export function removeContainerChecked(docker, name, forceFlag = DEFAULT_FORCE_FLAG) {
  if (removeContainer(docker, name, forceFlag)) return CONTAINER_REMOVAL.REMOVED;
  try {
    docker(["info"]);
  } catch {
    return CONTAINER_REMOVAL.ENGINE_UNAVAILABLE;
  }
  try {
    docker(["inspect", name]);
    return CONTAINER_REMOVAL.REMAINS;
  } catch {
    return CONTAINER_REMOVAL.GONE;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Worker containers: names, labels, removal

/** Name prefix of worker containers (local and fleet). */
export const CONTAINER_PREFIX = "aidlc-worker-";
/** Name prefix of the throwaway containers of a preflight. */
const PREFLIGHT_CONTAINER_PREFIX = `${CONTAINER_PREFIX}preflight-`;
/** Container label that ties a worker container to the project root it was started for. */
export const PROJECT_LABEL_KEY = "aidlc.project";
const PROJECT_LABEL_HEX_LENGTH = 16;
/** Labels every worker turn container carries, in this order (the dashboard and the start-up sweep filter on them). */
export const CONTAINER_LABEL = Object.freeze({
  TASK: "aidlc.task",
  ITEM: "aidlc.item",
  WORKER: "aidlc.worker",
  ASSIGNMENT: "aidlc.assignment",
  PROJECT: PROJECT_LABEL_KEY
});
/** The `docker rm` force flag of worker container removal. */
const REMOVE_FORCE_FLAG = "-f";
const PREFLIGHT_FAILED_MESSAGE = "Docker engine, image, or provider CLI preflight failed";
/** Arguments that make a provider CLI print its version and exit: the preflight's proof that the CLI starts. */
const PREFLIGHT_COMMAND_ARGS = Object.freeze(["--version"]);
const CACHE_KEY_SEPARATOR = "\n";

/** The `aidlc.project` label value of a project root: a short digest, so the path itself never appears in `docker ps`. */
export function projectLabelValue(root) {
  return createHash("sha256").update(resolve(root)).digest("hex").slice(0, PROJECT_LABEL_HEX_LENGTH);
}

/** The labels of one worker turn container: task, item, worker, assignment and project. */
export function workerContainerLabels({ root, taskId, itemId, workerId, assignmentId }) {
  return {
    [CONTAINER_LABEL.TASK]: taskId,
    [CONTAINER_LABEL.ITEM]: itemId,
    [CONTAINER_LABEL.WORKER]: workerId,
    [CONTAINER_LABEL.ASSIGNMENT]: assignmentId,
    [CONTAINER_LABEL.PROJECT]: projectLabelValue(root)
  };
}

/** An error for a worker container that may still be running (and writing): its claim must be kept. */
export function cleanupUncertain(message) {
  return Object.assign(new Error(message), { cleanupUncertain: true });
}

/** Force-remove a worker container; when removal fails, throw a cleanup-uncertain error unless the container is verifiably gone. */
export function disposeContainer(docker, containerName) {
  const outcome = removeContainerChecked(docker, containerName, REMOVE_FORCE_FLAG);
  if (outcome === CONTAINER_REMOVAL.ENGINE_UNAVAILABLE) throw cleanupUncertain("Docker cleanup uncertain: engine unavailable");
  if (outcome === CONTAINER_REMOVAL.REMAINS) throw cleanupUncertain("Docker cleanup uncertain: container remains");
}

// ---------------------------------------------------------------------------------------------------------------
// The WorkerSandbox port

/** Preflight results proven for the lifetime of this process: `agent` + immutable image ID pairs. Failures are never stored. */
export function createPreflightCache() {
  const proven = new Set();
  const keyOf = (agent, imageId) => `${agent}${CACHE_KEY_SEPARATOR}${imageId}`;
  return {
    has: (agent, imageId) => proven.has(keyOf(agent, imageId)),
    add: (agent, imageId) => { proven.add(keyOf(agent, imageId)); }
  };
}

/** The cache the daemon process shares across local batches and fleet worker turns. */
const processPreflightCache = createPreflightCache();

/**
 * @typedef {object} WorkerSandbox The port both worker paths run provider turns through; Docker is its only implementation.
 * @property {(request: { agent: string, image: string, credentialEnv: string[] }) => string} preflight
 *   Proves the engine, the image and the provider CLI work; returns the immutable image ID the turns must use.
 *   Throws when anything is missing; a successful result is remembered per agent and image ID, a failure is not.
 * @property {(request: { workspace: string, image: string, command: string, args: string[], options: object,
 *   credentialEnv: string[], sessionHome?: string, labels?: object, containerName: string }) => object} spawnTurn
 *   Starts one named, labelled container running the provider command and returns the attached child process.
 * @property {(containerName: string) => void} dispose
 *   Removes a container for certain; throws a cleanup-uncertain error unless it is verifiably gone.
 */

/**
 * The Docker implementation of the WorkerSandbox port.
 * @param {object} options
 * @param {(args: string[], options?: { capture?: boolean }) => string} options.docker synchronous docker runner
 * @param {object} options.hostEnv host environment the credential values are read from
 * @param {number} options.uid non-root uid the container runs as
 * @param {number} options.gid non-root gid the container runs as
 * @param {typeof spawn} [options.spawnProcess] starts a turn process (injectable for tests)
 * @param {typeof execFileSync} [options.execFile] runs the preflight version check (injectable for tests)
 * @param {ReturnType<typeof createPreflightCache>} [options.preflightCache]
 * @returns {WorkerSandbox}
 */
export function createDockerSandbox({
  docker, hostEnv, uid, gid, spawnProcess = spawn, execFile = execFileSync, preflightCache = processPreflightCache
}) {
  /** Runs the provider CLI's version check in a throwaway named container and removes that container for certain. */
  const runVersionCheck = ({ agent, image, credentialEnv }) => {
    const workspace = mkdtempSync(join(tmpdir(), PREFLIGHT_CONTAINER_PREFIX));
    const containerName = `${PREFLIGHT_CONTAINER_PREFIX}${randomUUID()}`;
    let failure;
    try {
      const invocation = workerDockerInvocation({
        workspace, image, command: agent, args: [...PREFLIGHT_COMMAND_ARGS], credentialEnv, hostEnv, uid, gid, containerName
      });
      try {
        execFile(invocation.command, invocation.args, { env: invocation.env, stdio: "ignore", timeout: COMMAND_TIMEOUT_MS });
      } catch (error) {
        failure = new Error(PREFLIGHT_FAILED_MESSAGE, { cause: error });
      }
      disposeContainer(docker, containerName);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
    if (failure) throw failure;
  };
  return {
    preflight({ agent, image, credentialEnv }) {
      let imageId;
      try {
        imageId = resolveImmutableImageId(docker, image);
      } catch (error) {
        throw new Error(PREFLIGHT_FAILED_MESSAGE, { cause: error });
      }
      if (preflightCache.has(agent, imageId)) return imageId;
      try {
        docker(["info"]);
      } catch (error) {
        throw new Error(PREFLIGHT_FAILED_MESSAGE, { cause: error });
      }
      runVersionCheck({ agent, image: imageId, credentialEnv });
      preflightCache.add(agent, imageId);
      return imageId;
    },
    spawnTurn({ workspace, image, command, args, options, credentialEnv, sessionHome, labels, containerName }) {
      const invocation = workerDockerInvocation({
        workspace, image, command, args, credentialEnv, hostEnv, uid, gid, containerName, sessionHome, labels
      });
      return spawnProcess(invocation.command, invocation.args, { ...options, cwd: workspace, env: invocation.env, shell: false });
    },
    dispose: (containerName) => disposeContainer(docker, containerName)
  };
}

/**
 * Run one agent turn inside a fresh worker container and remove that container for certain afterwards.
 * `turn` carries the agent-turn options (agent, sessionId, prompt, timeoutMs, signal, env, onEvent, onSessionId);
 * its `root` and `spawnProcess` are replaced by the container workspace path and the sandbox. The worker log (when
 * given) records the container and tees the raw output. `beforeTurn(containerName)` runs after the log records the
 * container and before the turn starts. Throws a cleanup-uncertain error when the container's removal is not certain.
 * @param {object} request
 * @param {WorkerSandbox} request.sandbox
 * @param {string} request.workspace host path mounted at the container workspace
 * @param {string} request.image immutable image ID from the sandbox preflight
 * @param {string[]} request.credentialEnv
 * @param {string} [request.sessionHome]
 * @param {object} request.labels see workerContainerLabels
 * @param {object | null} [request.workerLog]
 * @param {number} request.turnNumber 1-based turn number recorded in the worker log
 * @param {(containerName: string) => Promise<void>} [request.beforeTurn]
 * @param {object} request.turn
 * @param {() => string} [request.newContainerName]
 */
export async function runContainerTurn({
  sandbox, workspace, image, credentialEnv, sessionHome, labels, workerLog, turnNumber, beforeTurn, turn,
  newContainerName = () => `${CONTAINER_PREFIX}${randomUUID()}`
}) {
  const containerName = newContainerName();
  let spawned = false;
  const spawnTurnProcess = (command, args, options) => {
    spawned = true;
    const child = sandbox.spawnTurn({ workspace, image, command, args, options, credentialEnv, sessionHome, labels, containerName });
    if (workerLog) {
      workerLog.tee(child);
      child.once("close", (code) => workerLog.turnEnd(code));
    }
    return child;
  };
  workerLog?.turnStart(containerName, turnNumber);
  await beforeTurn?.(containerName);
  try {
    return await runAgentTurn({ ...turn, root: WORKER_CONTAINER_WORKSPACE, spawnProcess: spawnTurnProcess });
  } finally {
    if (spawned) sandbox.dispose(containerName);
  }
}
