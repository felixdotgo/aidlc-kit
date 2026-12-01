import { lstatSync, realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { hasProvider, providerOf } from './loop-providers.mjs';
import { ID_PATTERN } from './constants/index.mjs';

/** Container workers receive credentials as environment keys only. OpenCode can
 * authenticate from environment variables too, so the worker path redirects its
 * XDG data/config roots into the worker's ephemeral HOME instead of failing.
 * The isolated LEAD container still rejects OpenCode (it needs a file-based
 * session store that host-brokered proposals do not use); that check lives in
 * the lead sandbox, not here. */
export const OPENCODE_CONTAINER_ERROR = 'OpenCode workers require file-based credentials and are not available in isolated containers yet';

const LABEL_PATTERN = ID_PATTERN;

/** Path the worker's checkout (snapshot or worktree) is mounted at inside its container. */
export const WORKER_CONTAINER_WORKSPACE = '/workspace';
/** Home directory of the non-root worker user inside its container. */
export const WORKER_CONTAINER_HOME = '/home/worker';
/** Resource limits and scratch sizes every worker container runs with (the same for local and fleet workers). */
export const WORKER_RESOURCE_LIMITS = Object.freeze({
  pidsLimit: '256',
  memory: '2g',
  cpus: '2',
  tmpfsTmp: '/tmp:rw,nosuid,nodev,size=256m',
  homeTmpfsOptions: 'rw,nosuid,nodev,size=128m'
});

/** Environment credential keys a containerized worker of `agent` receives.
 * OpenCode authenticates from the environment like codex/claude; its key
 * follows the configured model's provider (opencode-go → OPENCODE_API_KEY); see loop-providers.mjs. */
export function workerCredentialKeys(agent, env = process.env) {
  return providerOf(agent).credentialKeys(env);
}

/** Build a Docker invocation. This function never accepts a shell command or credentials in arguments. */
export function workerDockerInvocation({ workspace, image, command, args, credentialEnv, hostEnv, uid, gid, containerName, sessionHome, labels }) {
  const root = realpathSync(workspace);
  if (/[\x00-\x1f,]/.test(root)) throw new Error('Invalid Docker workspace path');
  if (typeof image !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/.test(image)) throw new Error('Explicit Docker image is required');
  if (!hasProvider(command) || !Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) throw new Error('Invalid worker provider command');
  if (!Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(gid) || gid < 1) throw new Error('Non-root worker uid and gid are required');
  if (!hostEnv || typeof hostEnv !== 'object' || !Array.isArray(credentialEnv) || !credentialEnv.length || credentialEnv.some((key) => !/^[A-Z][A-Z0-9_]*$/.test(key) || typeof hostEnv[key] !== 'string' || !hostEnv[key])) throw new Error('Explicit worker provider credentials are required');
  const allowed = providerOf(command).credentialAllowlist;
  if (credentialEnv.some((key) => !allowed.includes(key)) || new Set(credentialEnv).size !== credentialEnv.length) throw new Error('Unsupported worker credential environment');
  if (containerName !== undefined && (typeof containerName !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(containerName))) throw new Error('Invalid container name');
  // Optional `--label key=value` pairs (aidlc.task/item/worker/assignment) so the
  // dashboard can `docker ps --filter label=`; keys and values are plain identifiers.
  const labelArgs = [];
  if (labels !== undefined) {
    if (!labels || typeof labels !== 'object' || Array.isArray(labels)) throw new Error('Invalid container labels');
    for (const [key, value] of Object.entries(labels)) {
      if (!LABEL_PATTERN.test(key) || typeof value !== 'string' || !LABEL_PATTERN.test(value)) throw new Error(`Invalid container label: ${key}`);
      labelArgs.push('--label', `${key}=${value}`);
    }
  }
  let homeMount;
  if (sessionHome !== undefined) {
    const info = lstatSync(sessionHome);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o077)) throw new Error('Private worker session HOME is required');
    const home = realpathSync(sessionHome);
    if (/[\x00-\x1f,]/.test(home) || home === root || home.startsWith(`${root}${sep}`) || root.startsWith(`${home}${sep}`)) throw new Error('Worker session HOME must be separate from workspace');
    homeMount = `type=bind,src=${home},dst=${WORKER_CONTAINER_HOME}`;
  }
  const limits = WORKER_RESOURCE_LIMITS;
  const env = { PATH: hostEnv.PATH ?? '/usr/bin:/bin' };
  for (const key of credentialEnv) env[key] = hostEnv[key];
  const providerEnv = providerOf(command).containerEnv().flatMap((entry) => ['--env', entry]);
  const homeArgs = homeMount
    ? ['--mount', homeMount]
    : ['--tmpfs', `${WORKER_CONTAINER_HOME}:${limits.homeTmpfsOptions},uid=${uid},gid=${gid}`];
  const dockerArgs = [
    'run', '--rm', '--interactive', ...(containerName ? ['--name', containerName] : []), ...labelArgs,
    '--read-only', '--user', `${uid}:${gid}`, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', limits.pidsLimit, '--memory', limits.memory, '--cpus', limits.cpus, '--tmpfs', limits.tmpfsTmp, ...homeArgs,
    '--env', `HOME=${WORKER_CONTAINER_HOME}`, '--workdir', WORKER_CONTAINER_WORKSPACE,
    '--mount', `type=bind,src=${root},dst=${WORKER_CONTAINER_WORKSPACE}`,
    ...credentialEnv.flatMap((key) => ['--env', key]), ...providerEnv, '--entrypoint', command, image, ...args
  ];
  return { command: 'docker', args: dockerArgs, env };
}
