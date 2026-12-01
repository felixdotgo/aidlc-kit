/** Git access of the local worker batch: run git in a checkout, list changed paths, and require a clean integration checkout. */
import { execFileSync } from "node:child_process";
import { COMMAND_TIMEOUT_MS } from "./constants/index.mjs";

/** Workflow state and assignment records are lead-owned; their updates must not block integrating code-only commits. */
const WORKFLOW_DATA_PREFIX = ".agents/data/";
/** Length of the `XY ` status prefix of a porcelain v1 entry. */
const PORCELAIN_PREFIX_LENGTH = 3;

/** Git config that disables every project hook: the loop commits and merges on an agent's behalf, never running repository code. */
export const GIT_NO_HOOKS_ARGS = Object.freeze(["-c", "core.hooksPath=/dev/null"]);
/**
 * Parent environment variables git may need, lower-cased because Windows names are case-insensitive (`Path`):
 * search path, identity, locale, temp dirs, transport, and what credential helpers and commit signing read.
 */
const GIT_ENV_ALLOWLIST = new Set([
  "path", "pathext", "home", "user", "logname", "lang", "language", "tmpdir", "temp", "tmp", "ld_library_path",
  "systemroot", "windir", "comspec", "userprofile", "homedrive", "homepath", "appdata", "localappdata", "programdata",
  "xdg_config_home", "xdg_cache_home", "xdg_data_home", "xdg_runtime_dir", "dbus_session_bus_address", "display", "wayland_display",
  "ssh_auth_sock", "ssh_askpass", "gnupghome", "gpg_tty", "krb5ccname", "ssl_cert_file", "ssl_cert_dir",
  "gh_token", "github_token", "gh_enterprise_token", "gh_host", "gh_config_dir",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
]);
/** Variable families passed by prefix: locale, git's own settings, and the credential helpers of Git Credential Manager and AWS. */
const GIT_ENV_PREFIXES = Object.freeze(["lc_", "git_", "gcm_", "aws_"]);
/** `GIT_*` variables that point git at another repository or inject configuration; never passed. */
const GIT_ENV_REDIRECTING = new Set([
  "git_dir", "git_work_tree", "git_index_file", "git_object_directory", "git_alternate_object_directories", "git_common_dir",
  "git_namespace", "git_config_count", "git_config_parameters",
]);
const GIT_ENV_REDIRECTING_PREFIXES = Object.freeze(["git_config_key_", "git_config_value_"]);

const gitEnvAllowed = (name) => {
  const key = name.toLowerCase();
  if (GIT_ENV_REDIRECTING.has(key) || GIT_ENV_REDIRECTING_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
  return GIT_ENV_ALLOWLIST.has(key) || GIT_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
};

/** The minimal environment git runs with: the allowed variables of `parent`; provider keys and workflow tokens are dropped. */
export function gitEnv(parent = process.env) {
  const env = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value !== undefined && gitEnvAllowed(name)) env[name] = value;
  }
  return env;
}

/** Run git (hooks disabled, minimal environment) in `root` with child-process `options`; returns what `execFileSync` returns. */
export function execGit(root, args, options = {}) {
  return execFileSync("git", [...GIT_NO_HOOKS_ARGS, ...args], { cwd: root, timeout: COMMAND_TIMEOUT_MS, ...options, env: gitEnv() });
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
