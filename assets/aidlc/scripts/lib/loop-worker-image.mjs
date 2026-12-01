import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomic } from "./fs-safe.mjs";
import { isLoopProvider, LOOP_PROVIDER_LIST } from "./loop-drivers.mjs";
import { hasProvider, providerOf } from "./loop-providers.mjs";
import { COMMAND_TIMEOUT_MS, ENV, LOOP_EVENT, WORKER_IMAGE_BUILD_TIMEOUT_MS } from "./constants/index.mjs";

/** Image tag must satisfy the same shape the Docker worker invocation accepts. */
const IMAGE_TAG = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;

/** Characters a version pin may contain (it reaches `docker build` as one argv element, never a shell). */
const CLI_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
/** Hex characters of the Dockerfile + build-args digest that make up the default tag. */
const TAG_DIGEST_LENGTH = 12;
const NODE_IMAGE_ARG = "NODE_IMAGE";
const DOCKER_COMMAND = "docker";
const SIGKILL_BUILD = "SIGKILL";
/** The Dockerfiles shipped next to the scripts: `<install>/aidlc/docker` (also `assets/aidlc/docker` in the source tree). */
const SHIPPED_DOCKER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docker");

const pinValue = (env, name) => (typeof env[name] === "string" ? env[name].trim() : "");

/**
 * The optional reproducibility pins from the environment as `docker build` args:
 * `AIDLC_WORKER_NODE_IMAGE` (base image) and `AIDLC_WORKER_CLI_VERSION` (the agent CLI version of `provider`).
 * Unset pins are left out so the Dockerfile defaults apply. Invalid values throw before reaching docker.
 */
export function workerBuildArgs(provider, env = process.env) {
  const args = [];
  const nodeImage = pinValue(env, ENV.AIDLC_WORKER_NODE_IMAGE);
  if (nodeImage) {
    if (!IMAGE_TAG.test(nodeImage)) throw new Error(`${ENV.AIDLC_WORKER_NODE_IMAGE} must be an image reference without spaces or shell characters`);
    args.push([NODE_IMAGE_ARG, nodeImage]);
  }
  const cliVersion = pinValue(env, ENV.AIDLC_WORKER_CLI_VERSION);
  if (cliVersion) {
    if (!CLI_VERSION.test(cliVersion)) throw new Error(`${ENV.AIDLC_WORKER_CLI_VERSION} must be a version or dist-tag (letters, digits, . _ + -)`);
    if (hasProvider(provider)) args.push([providerOf(provider).cliVersionArg, cliVersion]);
  }
  return args;
}

/**
 * Deterministic default tag for a provider: `aidlc-worker-<provider>:<12 hex>` where the digest covers the
 * Dockerfile bytes and the effective build args, so a changed Dockerfile or pin selects (and builds) a new image.
 * `root` selects the project's installed Dockerfile; without it the Dockerfile shipped beside these scripts is used.
 */
export function defaultWorkerImageTag(provider, { root, env = process.env } = {}) {
  const dockerfile = root ? workerDockerfilePath(root, provider) : join(SHIPPED_DOCKER_DIR, providerOf(provider).dockerfile);
  const hash = createHash("sha256");
  if (existsSync(dockerfile)) hash.update(readFileSync(dockerfile));
  for (const [name, value] of workerBuildArgs(provider, env)) hash.update(`\0${name}=${value}`);
  return `aidlc-worker-${provider}:${hash.digest("hex").slice(0, TAG_DIGEST_LENGTH)}`;
}

/** Validate an explicit image tag the way `workerDockerInvocation` will. */
export const validWorkerImageTag = (tag) => typeof tag === "string" && IMAGE_TAG.test(tag);

/** Resolve the shipped Dockerfile for a provider inside an installed project. */
export const workerDockerfilePath = (root, provider) => join(root, ".agents", "aidlc", "docker", providerOf(provider).dockerfile);

const dockerEnv = (env = process.env) => ({ PATH: env[ENV.PATH] ?? "/usr/bin:/bin" });

/** True when a local image with that tag already exists in the Docker daemon. */
export function dockerImageExists(image, env = process.env, exec = execFileSync) {
  try {
    const args = ["image", "inspect", "--format", "{{.Id}}", image];
    exec("docker", args, { env: dockerEnv(env), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: COMMAND_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}

/** Validate a build request and return the `docker build` arguments; emits the build event. */
function prepareBuild({ root, provider, image, env, onEvent }) {
  if (!isLoopProvider(provider)) throw new Error(`provider must be ${LOOP_PROVIDER_LIST}`);
  if (!validWorkerImageTag(image)) throw new Error("Explicit Docker image is required");
  const dockerfile = workerDockerfilePath(root, provider);
  if (!existsSync(dockerfile)) throw new Error(`Worker Dockerfile is missing: ${dockerfile}`);
  onEvent({ type: LOOP_EVENT.WORKER_IMAGE_BUILD, provider, image });
  const buildArgs = workerBuildArgs(provider, env).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]);
  return ["build", "-f", dockerfile, "-t", image, ...buildArgs, join(root, ".agents", "aidlc", "docker")];
}

/** Build a worker image from the shipped Dockerfile. Streams progress to the
 * terminal (stdio inherit) and returns the built tag. Never accepts a shell.
 * Synchronous for callers that cannot await; prefer `buildWorkerImageAsync`. */
export function buildWorkerImage({ root, provider, image, env = process.env, onEvent = () => {}, exec = execFileSync }) {
  const args = prepareBuild({ root, provider, image, env, onEvent });
  exec(DOCKER_COMMAND, args, { env: dockerEnv(env), stdio: "inherit", timeout: WORKER_IMAGE_BUILD_TIMEOUT_MS });
  return image;
}

/** Run `docker <args>` with inherited stdio, rejecting on a failed start, a non-zero exit, or `timeoutMs`. */
function runDockerAsync(args, { env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(DOCKER_COMMAND, args, { env, stdio: "inherit", shell: false });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(SIGKILL_BUILD); }, timeoutMs);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(Object.assign(new Error(`Command failed: ${DOCKER_COMMAND} ${args[0]} timed out after ${timeoutMs} ms`), { signal }));
      if (code === 0) return resolve();
      reject(Object.assign(new Error(`Command failed: ${DOCKER_COMMAND} ${args.join(" ")}`), { status: code, signal }));
    });
  });
}

/** Asynchronous `buildWorkerImage`: same checks, event, arguments, and result, bounded by `timeoutMs`. */
export async function buildWorkerImageAsync({ root, provider, image, env = process.env, onEvent = () => {}, run = runDockerAsync, timeoutMs = WORKER_IMAGE_BUILD_TIMEOUT_MS }) {
  const args = prepareBuild({ root, provider, image, env, onEvent });
  await run(args, { env: dockerEnv(env), timeoutMs });
  return image;
}

/** Build the image only when it is missing; otherwise return the existing tag. */
export function ensureWorkerImage({ root, provider, image, env = process.env, onEvent = () => {}, exec = execFileSync }) {
  if (dockerImageExists(image, env, exec)) return image;
  return buildWorkerImage({ root, provider, image, env, onEvent, exec });
}

/** Asynchronous `ensureWorkerImage`. */
export async function ensureWorkerImageAsync({ root, provider, image, env = process.env, onEvent = () => {}, exec = execFileSync, run, timeoutMs }) {
  if (dockerImageExists(image, env, exec)) return image;
  return buildWorkerImageAsync({ root, provider, image, env, onEvent, run, timeoutMs });
}

/** Persist the built tag into `config.loop.workerImage[provider]` so the local
 * supervisor can reuse it without a manual `export`. No-op when the project
 * config does not exist yet; credentials are never persisted. */
export function recordWorkerImage({ root, provider, image }) {
  if (!isLoopProvider(provider) || !validWorkerImageTag(image)) throw new Error("Cannot record an invalid worker image");
  const configPath = join(root, ".agents", "config.json");
  if (!existsSync(configPath)) return;
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  if (!config || typeof config !== "object" || Array.isArray(config)) return;
  const loop = (config.loop && typeof config.loop === "object" && !Array.isArray(config.loop)) ? config.loop : {};
  const workerImage = (loop.workerImage && typeof loop.workerImage === "object" && !Array.isArray(loop.workerImage)) ? loop.workerImage : {};
  if (workerImage[provider] === image) return;
  workerImage[provider] = image;
  loop.workerImage = workerImage;
  config.loop = loop;
  writeAtomic(configPath, `${JSON.stringify(config, null, 2)}\n`);
}
