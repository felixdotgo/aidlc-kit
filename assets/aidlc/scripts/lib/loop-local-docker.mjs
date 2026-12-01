/** Docker access of the local worker batch: the minimal docker CLI of the start-up sweep and the names it filters on. */
import { CONTAINER_PREFIX, PROJECT_LABEL_KEY, createDockerRunner, projectLabelValue } from "./loop-container.mjs";
import { ENV } from "./constants/index.mjs";

export { CONTAINER_PREFIX, PROJECT_LABEL_KEY, projectLabelValue };

/** A minimal docker CLI with a scrubbed environment: `run(...args)` discards output, `output(...args)` returns stdout. */
export function createDockerCli() {
  const docker = createDockerRunner({ hostPath: process.env[ENV.PATH] });
  return {
    run: (...args) => docker(args),
    output: (...args) => docker(args, { capture: true }),
  };
}
