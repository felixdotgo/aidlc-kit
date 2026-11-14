/**
 * Generic Docker container helpers for loop workers: availability/image preflight and confirmed container removal.
 * Every helper takes an injected `docker(args, { capture })` runner, so callers and tests choose how Docker is run.
 */
import { execFileSync } from "node:child_process";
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
 * Throws when the Docker engine is unreachable or `image` is not present locally.
 * @param {(args: string[], options?: { capture?: boolean }) => string} docker
 * @param {string} image
 */
export function assertDockerImageReady(docker, image) {
  docker(["info"]);
  docker(["image", "inspect", image]);
}

/**
 * Gives a `docker run` argument list an explicit container name and drops `--rm` (which must be arg 1),
 * so the caller can remove the container itself and confirm it is gone.
 * @param {string[]} args
 * @param {string} name
 */
export function nameContainerArgs(args, name) {
  const named = args.filter((arg, index) => !(index === 1 && arg === "--rm"));
  named.splice(1, 0, "--name", name);
  return named;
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
