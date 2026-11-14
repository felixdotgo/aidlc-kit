/** Docker access of the local worker batch: engine and image preflight, and certain removal of worker containers. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { CONTAINER_REMOVAL, createDockerRunner, removeContainerChecked, resolveImmutableImageId } from "./loop-container.mjs";
import { workerDockerInvocation } from "./loop-worker-docker.mjs";
import { COMMAND_TIMEOUT_MS, ENV } from "./constants/index.mjs";

/** Name prefix of local worker containers. */
export const CONTAINER_PREFIX = "aidlc-worker-";
/** Container label that ties a worker container to the project root it was started for. */
export const PROJECT_LABEL_KEY = "aidlc.project";
const PROJECT_LABEL_HEX_LENGTH = 16;
const REMOVE_FORCE_FLAG = "-f";
const PREFLIGHT_WORKSPACE_PREFIX = "aidlc-worker-preflight-";
const PREFLIGHT_FAILED_MESSAGE = "Docker engine, image, or provider CLI preflight failed";

/** The `aidlc.project` label value of a project root: a short digest, so the path itself never appears in `docker ps`. */
export function projectLabelValue(root) {
  return createHash("sha256").update(resolve(root)).digest("hex").slice(0, PROJECT_LABEL_HEX_LENGTH);
}

/** An error for a worker container that may still be running (and writing): its claim must be kept. */
export function cleanupUncertain(message) {
  return Object.assign(new Error(message), { cleanupUncertain: true });
}

/** A minimal docker CLI with a scrubbed environment: `run(...args)` discards output, `output(...args)` returns stdout. */
export function createDockerCli() {
  const docker = createDockerRunner({ hostPath: process.env[ENV.PATH] });
  return {
    run: (...args) => docker(args),
    output: (...args) => docker(args, { capture: true }),
  };
}

/**
 * Check the engine, that every image has an immutable ID, and that each provider CLI starts.
 * Runs each provider CLI through workerDockerInvocation (not a bare `docker run`) so OpenCode's HOME/XDG roots are
 * redirected to a writable tmpfs: a raw invocation fails under `--read-only` with `EROFS: mkdir '/home/node/.local'`.
 */
export function preflightDocker({ docker, images, jobs, credentialsFor, uid, gid }) {
  const preflightWorkspace = mkdtempSync(join(tmpdir(), PREFLIGHT_WORKSPACE_PREFIX));
  try {
    docker.run("info");
    for (const [agent, agentImage] of Object.entries(images)) {
      resolveImmutableImageId((args) => docker.output(...args), agentImage);
      const representative = jobs.find((job) => job.agent === agent);
      const invocation = workerDockerInvocation({
        workspace: preflightWorkspace,
        image: agentImage,
        command: agent,
        args: ["--version"],
        credentialEnv: credentialsFor(representative),
        hostEnv: process.env,
        uid,
        gid,
      });
      execFileSync(invocation.command, invocation.args, { env: invocation.env, stdio: "ignore", timeout: COMMAND_TIMEOUT_MS });
    }
  } catch {
    throw new Error(PREFLIGHT_FAILED_MESSAGE);
  } finally {
    rmSync(preflightWorkspace, { recursive: true, force: true });
  }
}

/** Force-remove a worker container; when removal fails, throw a cleanup-uncertain error unless the container is verifiably gone. */
export function removeWorkerContainer(docker, containerName) {
  const runner = (args) => docker.run(...args);
  const outcome = removeContainerChecked(runner, containerName, REMOVE_FORCE_FLAG);
  if (outcome === CONTAINER_REMOVAL.ENGINE_UNAVAILABLE) throw cleanupUncertain("Docker cleanup uncertain: engine unavailable");
  if (outcome === CONTAINER_REMOVAL.REMAINS) throw cleanupUncertain("Docker cleanup uncertain: container remains");
}
