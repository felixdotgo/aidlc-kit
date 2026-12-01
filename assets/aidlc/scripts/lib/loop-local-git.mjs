/** Git access of the local worker batch: run git in a checkout, list changed paths, and require a clean integration checkout. */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_TIMEOUT_MS, ENV } from "./constants/index.mjs";

/** Workflow state and assignment records are lead-owned; their updates must not block integrating code-only commits. */
const WORKFLOW_DATA_PREFIX = ".agents/data/";
/** Length of the `XY ` status prefix of a porcelain v1 entry. */
const PORCELAIN_PREFIX_LENGTH = 3;

/** The entry (directory, or file in a linked worktree) that makes a directory its own git checkout. */
const GIT_ENTRY = ".git";
/** Git config that disables every project hook: the loop commits and merges on an agent's behalf, never running repository code. */
export const GIT_NO_HOOKS_ARGS = Object.freeze(["-c", "core.hooksPath=/dev/null"]);
/**
 * The workflow's own tokens and the provider keys it manages: git never needs them, so its credential helpers, filters,
 * aliases and push hooks do not see them. Everything else passes (other secrets in the environment included), because credential helpers, proxies, signing and CI token
 * injection (`GIT_CONFIG_COUNT`, `CI_JOB_TOKEN`, ...) are driven by environment variables that cannot be listed.
 */
const GIT_ENV_SECRETS = new Set([
  ENV.AIDLC_FLEET_TOKEN, ENV.AIDLC_FLEET_REVIEWER_TOKEN, ENV.AIDLC_FLEET_LEAD_OWNER_TOKEN, ENV.AIDLC_MCP_TOKEN,
  ENV.MCP_FLEET_LEAD_TOKEN, ENV.MCP_FLEET_REVIEWER_TOKEN, ENV.MCP_FLEET_WORKER_TOKENS, ENV.MCP_STATE_AUTH_TOKEN, ENV.MCP_STATE_POSTGRES_URL,
  ENV.ANTHROPIC_API_KEY, ENV.OPENAI_API_KEY, ENV.OPENCODE_API_KEY, ENV.JIRA_TOKEN, ENV.TRELLO_KEY, ENV.TRELLO_TOKEN,
].map((name) => name.toLowerCase()));
/**
 * Variables that point git at another repository than the checkout it is run in (lower-cased). They are withheld where
 * the checkout has its own `.git`, so a worker worktree is never redirected; a checkout that exists only through them keeps them.
 */
const GIT_ENV_REDIRECTING = new Set([
  "git_dir", "git_work_tree", "git_index_file", "git_object_directory", "git_alternate_object_directories", "git_common_dir", "git_namespace",
]);

/** The environment git runs with: `parent` without the workflow and provider secrets and the repository-redirecting variables. */
export function gitEnv(parent = process.env, { keepRedirecting = false } = {}) {
  const env = {};
  for (const [name, value] of Object.entries(parent)) {
    const key = name.toLowerCase();
    if (value !== undefined && !GIT_ENV_SECRETS.has(key) && (keepRedirecting || !GIT_ENV_REDIRECTING.has(key))) env[name] = value;
  }
  return env;
}

/**
 * Run git (secrets withheld, hooks disabled) in `root` with child-process `options`; returns what `execFileSync` returns.
 * `hooks: true` leaves the project's hooks enabled: pushes need it, because Git LFS uploads its objects from `pre-push`.
 */
export function execGit(root, args, { hooks = false, ...options } = {}) {
  const env = gitEnv(process.env, { keepRedirecting: !existsSync(join(root, GIT_ENTRY)) });
  return execFileSync("git", [...(hooks ? [] : GIT_NO_HOOKS_ARGS), ...args], { cwd: root, timeout: COMMAND_TIMEOUT_MS, ...options, env });
}

/** Run git in `root` and return stdout. */
export function git(root, ...args) {
  return execGit(root, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Split NUL-separated git output into its non-empty entries. */
export function nulSeparated(value) {
  return value.split("\0").filter(Boolean);
}

/** Paths with working-tree changes in `root`. `--no-renames` yields one entry per path, including both sides of a rename. */
export function statusPaths(root) {
  const output = git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all");
  return nulSeparated(output).map((row) => row.slice(PORCELAIN_PREFIX_LENGTH));
}

/** Paths changed between two commits. */
export function commitPaths(root, base, head) {
  return nulSeparated(git(root, "diff", "--name-only", "-z", "--no-renames", base, head, "--"));
}

/**
 * Require a clean integration checkout outside workflow data. The dirty paths are named so an
 * `integration_blocked` event tells the operator exactly what to clean before the next dispatch retries.
 */
export function assertCleanCheckout(root) {
  const dirty = statusPaths(root).filter((path) => !path.startsWith(WORKFLOW_DATA_PREFIX));
  if (dirty.length) throw new Error(`Local integration worktree must be clean outside workflow data: ${dirty.join(", ")}`);
}
