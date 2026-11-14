/** Docker access of the local worker batch: engine and image preflight, and certain removal of worker containers. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { workerDockerInvocation } from "./loop-worker-docker.mjs";
import { COMMAND_TIMEOUT_MS } from "./constants/index.mjs";

const DEFAULT_PATH = "/usr/bin:/bin";
const PREFLIGHT_WORKSPACE_PREFIX = "aidlc-worker-preflight-";
const IMMUTABLE_IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const PREFLIGHT_FAILED_MESSAGE = "Docker engine, image, or provider CLI preflight failed";

/** An error for a worker container that may still be running (and writing): its claim must be kept. */
export function cleanupUncertain(message) {
  return Object.assign(new Error(message), { cleanupUncertain: true });
}

/** A minimal docker CLI with a scrubbed environment: `run(...args)` discards output, `output(...args)` returns stdout. */
export function createDockerCli() {
  const env = { PATH: process.env.PATH ?? DEFAULT_PATH };
  return {
    run: (...args) => execFileSync("docker", args, { env, stdio: "ignore", timeout: COMMAND_TIMEOUT_MS }),
    output: (...args) => execFileSync("docker", args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: COMMAND_TIMEOUT_MS }),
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
      const id = docker.output("image", "inspect", "--format", "{{.Id}}", agentImage).trim();
      if (!IMMUTABLE_IMAGE_ID.test(id)) throw new Error("Docker worker image lacks immutable image ID");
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
  try {
    docker.run("rm", "-f", containerName);
  } catch {
    try {
      docker.run("info");
    } catch {
      throw cleanupUncertain("Docker cleanup uncertain: engine unavailable");
    }
    try {
      docker.run("inspect", containerName);
      throw cleanupUncertain("Docker cleanup uncertain: container remains");
    } catch (error) {
      if (error.cleanupUncertain) throw error;
    }
  }
}
