import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAtomic } from "./fs-safe.mjs";
import { isLoopProvider } from "./loop-drivers.mjs";
import { COMMAND_TIMEOUT_MS, ENV, LOOP_EVENT, PROVIDER } from "./constants/index.mjs";

/** Image tag must satisfy the same shape the Docker worker invocation accepts. */
const IMAGE_TAG = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;

/** Characters a version pin may contain (it reaches `docker build` as one argv element, never a shell). */
const CLI_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
/** Hex characters of the Dockerfile + build-args digest that make up the default tag. */
const TAG_DIGEST_LENGTH = 12;
const NODE_IMAGE_ARG = "NODE_IMAGE";
/** The Dockerfile `ARG` that pins each provider's agent CLI version. */
const CLI_VERSION_ARG = Object.freeze({
  [PROVIDER.CLAUDE]: "CLAUDE_CLI_VERSION",
  [PROVIDER.CODEX]: "CODEX_CLI_VERSION",
  [PROVIDER.OPENCODE]: "OPENCODE_CLI_VERSION",
});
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
    const name = CLI_VERSION_ARG[provider];
    if (name) args.push([name, cliVersion]);
  }
  return args;
}

/**
 * Deterministic default tag for a provider: `aidlc-worker-<provider>:<12 hex>` where the digest covers the
 * Dockerfile bytes and the effective build args, so a changed Dockerfile or pin selects (and builds) a new image.
 * `root` selects the project's installed Dockerfile; without it the Dockerfile shipped beside these scripts is used.
 */
export function defaultWorkerImageTag(provider, { root, env = process.env } = {}) {
  const dockerfile = root ? workerDockerfilePath(root, provider) : join(SHIPPED_DOCKER_DIR, `Dockerfile.${provider}`);
  const hash = createHash("sha256");
  if (existsSync(dockerfile)) hash.update(readFileSync(dockerfile));
  for (const [name, value] of workerBuildArgs(provider, env)) hash.update(`\0${name}=${value}`);
  return `aidlc-worker-${provider}:${hash.digest("hex").slice(0, TAG_DIGEST_LENGTH)}`;
}

/** Validate an explicit image tag the way `workerDockerInvocation` will. */
export const validWorkerImageTag = (tag) => typeof tag === "string" && IMAGE_TAG.test(tag);

/** Resolve the shipped Dockerfile for a provider inside an installed project. */
export const workerDockerfilePath = (root, provider) => join(root, ".agents", "aidlc", "docker", `Dockerfile.${provider}`);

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

/** Build a worker image from the shipped Dockerfile. Streams progress to the
 * terminal (stdio inherit) and returns the built tag. Never accepts a shell. */
export function buildWorkerImage({ root, provider, image, env = process.env, onEvent = () => {}, exec = execFileSync }) {
  if (!isLoopProvider(provider)) throw new Error(`provider must be codex, claude, or opencode`);
  if (!validWorkerImageTag(image)) throw new Error("Explicit Docker image is required");
  const dockerfile = workerDockerfilePath(root, provider);
  if (!existsSync(dockerfile)) throw new Error(`Worker Dockerfile is missing: ${dockerfile}`);
  onEvent({ type: LOOP_EVENT.WORKER_IMAGE_BUILD, provider, image });
  const buildArgs = workerBuildArgs(provider, env).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]);
  exec("docker", ["build", "-f", dockerfile, "-t", image, ...buildArgs, join(root, ".agents", "aidlc", "docker")], { env: dockerEnv(env), stdio: "inherit" });
  return image;
}

/** Build the image only when it is missing; otherwise return the existing tag. */
export function ensureWorkerImage({ root, provider, image, env = process.env, onEvent = () => {}, exec = execFileSync }) {
  if (dockerImageExists(image, env, exec)) return image;
  return buildWorkerImage({ root, provider, image, env, onEvent, exec });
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
