/**
 * Zero-config environment for the local loop daemon.
 *
 * Merges three sources, highest priority first:
 *   1. the invoking shell (`process.env`) — never overridden;
 *   2. the AIDLC env file (`AIDLC_ENV_FILE`, default `.agents/loop.env`), a minimal dotenv;
 *   3. values derived from the configured providers' own config files:
 *      - `AIDLC_LOOP_EVENT_LOG` → `.agents/data/loop/ui-events.jsonl` (dashboard live log);
 *      - `AIDLC_OPENCODE_MODEL` → `model` of the OpenCode config (project > OPENCODE_CONFIG > global);
 *      - worker credentials → OpenCode `auth.json`, Codex `$CODEX_HOME/auth.json`
 *        (`OPENAI_API_KEY`), Claude Code settings `env.ANTHROPIC_API_KEY` (local > project > user).
 *
 * Only providers listed in `loop.lead` / `loop.workers` are inspected. Secret values are never printed,
 * logged, written to disk, or returned in a report; the report names their source only.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isLoopProvider, LOOP_PROVIDERS } from "./loop-drivers.mjs";
import { defaultWorkerImageTag } from "./loop-worker-image.mjs";
import { envWithModel, providerOf, requiresModel } from "./loop-providers.mjs";
import { workerCredentialKeys } from "./loop-worker-docker.mjs";
import { invalidWorkerTags } from "./store.mjs";
import { ENV, ENV_SOURCE, LOOP_MODE, LOOP_ROLE, PROBLEM_LEVEL, WORKER_TAGS_MAX } from "./constants/index.mjs";

export const DEFAULT_ENV_FILE = ".agents/loop.env";
/** Source label of a value passed programmatically (tests, callers); it beats every other source. */
export const SOURCE_EXPLICIT = "explicit";
const LINUX_PLATFORM = "linux";
const DOCKER_COMMAND = "docker";
const WORKTREES_DIR_NAME = "aidlc-local-worktrees";
const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_FILE_BYTES = 1024 * 1024;
/** The only values a report may show; every other variable (any env-file key) is "set"/"missing". */
const DISPLAY_KEYS = new Set([ENV.AIDLC_OPENCODE_MODEL, ENV.AIDLC_LOOP_EVENT_LOG, ENV.AIDLC_WORKER_DOCKER_IMAGE, ENV.AIDLC_LOCAL_WORKTREES_ROOT, ENV.AIDLC_ENV_FILE]);
/** Where an environment value came from, as shown in the report. */

export const isSecretKey = (key) => !DISPLAY_KEYS.has(key);

/** Minimal dotenv: `KEY=VALUE`, optional `export `, `#` comments, single/double quotes. No expansion. */
export function parseEnvFile(text, label = "env file") {
  const values = {};
  const lines = String(text).replace(/^﻿/, "").split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const match = /^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/.exec(line);
    if (!match || !KEY.test(match[1])) throw new Error(`${label}:${index + 1}: expected KEY=VALUE`);
    const [, key, rest] = match;
    let value = rest;
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      const end = value.indexOf(quote, 1);
      if (end < 0) throw new Error(`${label}:${index + 1}: unterminated ${quote === '"' ? "double" : "single"} quote`);
      const tail = value.slice(end + 1).trim();
      if (tail && !tail.startsWith("#")) throw new Error(`${label}:${index + 1}: unexpected text after the closing quote`);
      value = value.slice(1, end);
      if (quote === '"') value = value.replace(/\\n/g, "\n").replace(/\\"/g, '"');
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
    }
    values[key] = value;
  });
  return values;
}

/** The env file to load: `AIDLC_ENV_FILE` (relative to root) or the default; `explicit` marks a user choice. */
export function resolveEnvFile(root, env = process.env) {
  const chosen = typeof env[ENV.AIDLC_ENV_FILE] === "string" && env[ENV.AIDLC_ENV_FILE].trim() ? env[ENV.AIDLC_ENV_FILE].trim() : "";
  return { path: resolve(root, chosen || DEFAULT_ENV_FILE), explicit: Boolean(chosen) };
}

const realOrSelf = (path) => { try { return realpathSync(path); } catch { return resolve(path); } };
const within = (base, target) => { const rel = relative(base, target); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };

/**
 * Reads a small regular file (symlinks are followed). With `confine`, a symlinked file must
 * resolve inside the project or the home directory, both compared by their real paths so a
 * project reached through a symlink (macOS /tmp, ~/code -> /mnt/...) still works.
 */
function readTrustedFile(path, { root, home }, { confine = false } = {}) {
  if (!existsSync(path)) return undefined;
  const real = realpathSync(path);
  if (confine && lstatSync(path).isSymbolicLink() && !within(realOrSelf(root), real) && !(home && within(realOrSelf(home), real))) throw new Error(`${path} links outside the project and home directory`);
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
  if (stat.size > MAX_FILE_BYTES) throw new Error(`${path} is larger than 1 MiB`);
  return readFileSync(real, "utf8");
}

/** JSON with `//` and block comments and trailing commas (OpenCode `.jsonc`). Strings are kept intact. */
export function parseJsonc(text) {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1); i = j; continue;
    }
    if (char === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i += 1; out += "\n"; continue; }
    if (char === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); i = end < 0 ? text.length : end + 1; continue; }
    out += char;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

const readJson = (path, context, { jsonc = false } = {}) => {
  try {
    const text = readTrustedFile(path, context);
    return text === undefined ? undefined : jsonc ? parseJsonc(text) : JSON.parse(text);
  } catch (error) {
    // Never echo a parser message: V8 quotes the source text around the error, which may be a key.
    const reason = error instanceof SyntaxError ? "not valid JSON" : error instanceof Error ? error.message : String(error);
    context.problems.push({ level: PROBLEM_LEVEL.WARNING, key: "", message: `ignored ${path}: ${reason}` });
    return undefined;
  }
};

const PROVIDER_CHOICE = `<${LOOP_PROVIDERS.join("|")}>`;
const ENTRY_SHAPE = `{ "provider": "${PROVIDER_CHOICE}", "model"?: "<model>" }`;
const WORKER_ENTRY_SHAPE = `{ "provider": "${PROVIDER_CHOICE}", "model"?: "<model>", "tags"?: ["<tag>", …] }`;
/** Keys of a lead entry; a worker entry also accepts WORKER_TAGS_KEY. */
const PROVIDER_ENTRY_KEYS = Object.freeze(["provider", "model"]);
const WORKER_TAGS_KEY = "tags";

/**
 * The single reader of `config.loop.lead` / `config.loop.workers`, each entry `{ provider, model? }` (a worker
 * may add `tags`). Returns the runtime roster shape the supervisor and drivers use: `lead` (provider),
 * `workers` (`{ id: provider }`), `models` (`{ lead?: { model }, workers: { id: { model } } }`), and `tags`
 * (`{ id: configured tags }`, implicit tags not included), plus human-readable `problems` for invalid or legacy
 * entries (a bare provider string, or the old `loop.agents` wrapper). Invalid entries are left out; model
 * formats are checked by `loadLoopEnv`.
 */
export function loopRoster(config) {
  const loop = config?.loop;
  const problems = [];
  const result = { lead: undefined, workers: {}, models: { workers: {} }, tags: {}, problems };
  if (!loop || typeof loop !== "object" || Array.isArray(loop)) return result;
  if (loop.agents !== undefined) problems.push('loop.agents is the legacy roster; move lead and workers up into "loop", each { "provider": … }, in .agents/config.json (aidlc-kit init/upgrade migrates it)');
  const read = (entry, label, keys, shape) => {
    if (typeof entry === "string") { problems.push(`${label} is a bare provider string; write it as { "provider": ${JSON.stringify(entry)} } in .agents/config.json (aidlc-kit init/upgrade migrates this legacy form)`); return undefined; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || !isLoopProvider(entry.provider) || Object.keys(entry).some((key) => !keys.includes(key))) { problems.push(`${label} must be an object ${shape} (.agents/config.json)`); return undefined; }
    return entry;
  };
  if (loop.lead !== undefined) {
    const lead = read(loop.lead, "loop.lead", PROVIDER_ENTRY_KEYS, ENTRY_SHAPE);
    if (lead) { result.lead = lead.provider; if (lead.model !== undefined) result.models.lead = { model: lead.model }; }
  }
  const workers = loop.workers;
  if (workers !== undefined && (!workers || typeof workers !== "object" || Array.isArray(workers))) problems.push(`loop.workers must be an object mapping worker IDs to ${WORKER_ENTRY_SHAPE} (.agents/config.json)`);
  else for (const [id, value] of Object.entries(workers ?? {})) {
    const label = `loop.workers.${id}`;
    const entry = read(value, label, [...PROVIDER_ENTRY_KEYS, WORKER_TAGS_KEY], WORKER_ENTRY_SHAPE);
    if (!entry) continue;
    if (entry.tags !== undefined && invalidWorkerTags(entry.tags)) { problems.push(`${label}.tags must be a list of at most ${WORKER_TAGS_MAX} distinct tags (letters, digits, ".", "_", "-") (.agents/config.json)`); continue; }
    result.workers[id] = entry.provider;
    if (entry.model !== undefined) result.models.workers[id] = { model: entry.model };
    if (entry.tags?.length) result.tags[id] = [...entry.tags];
  }
  return result;
}

/** Unique providers of `loop.lead` / `loop.workers` (lead first), and the worker subset. */
export function loopProviders(config) {
  const { lead, workers: roster } = loopRoster(config);
  const workers = [...new Set(Object.values(roster))];
  return { lead, workers, all: [...new Set([...(lead ? [lead] : []), ...workers])] };
}

/** The model one agent resolves to: its `model` in `loop.lead` / `loop.workers` when present, else the
 *  shared AIDLC_OPENCODE_MODEL (opencode only). Codex/Claude return undefined when
 *  unset, keeping the provider's own default. `agentId` is `"lead"` or a worker id. */
export function agentModel({ agentId, provider, models, env = process.env }) {
  const entry = agentId === LOOP_ROLE.LEAD ? models?.lead : models?.workers?.[agentId];
  const fromConfig = entry && typeof entry === "object" && !Array.isArray(entry) && typeof entry.model === "string" && entry.model.trim() ? entry.model.trim() : undefined;
  if (fromConfig) return fromConfig;
  return providerOf(provider).defaultModel(env);
}

const nonEmpty = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/**
 * The single resolver of the worker image of one provider, highest priority first:
 * `explicit` (docker.images[provider], docker.image) > the environment (`AIDLC_WORKER_DOCKER_IMAGE`: the shell, then the
 * env file, both already merged into `env`) > `config.loop.workerImage[provider]` (`workerImages`) > the content-addressed default.
 * Returns `{ image, source }`; `source` is `explicit`, `shell`/`file` (see `envSources`), `config` or `derived`.
 */
export function resolveWorkerImage({ provider, env = process.env, envSources = {}, workerImages = {}, explicit, root } = {}) {
  const given = nonEmpty(explicit);
  if (given) return { image: given, source: SOURCE_EXPLICIT };
  const fromEnv = nonEmpty(env[ENV.AIDLC_WORKER_DOCKER_IMAGE]);
  if (fromEnv) return { image: fromEnv, source: envSources[ENV.AIDLC_WORKER_DOCKER_IMAGE] ?? ENV_SOURCE.SHELL };
  const fromConfig = nonEmpty(workerImages?.[provider]);
  if (fromConfig) return { image: fromConfig, source: ENV_SOURCE.CONFIG };
  return { image: defaultWorkerImageTag(provider, { root, env }), source: ENV_SOURCE.DERIVED };
}

/** The directory of the local worker worktrees: `explicit` > `AIDLC_LOCAL_WORKTREES_ROOT` > a directory under the OS temp dir. */
export function resolveWorktreesRoot({ explicit, env = process.env } = {}) {
  return resolve(explicit ?? env[ENV.AIDLC_LOCAL_WORKTREES_ROOT] ?? join(tmpdir(), WORKTREES_DIR_NAME));
}

/** True when `command` resolves on PATH (PATHEXT-aware on Windows). */
export function hasCommand(command, env = process.env) {
  const exts = process.platform === "win32" ? (env[ENV.PATHEXT] ?? ".EXE;.CMD;.BAT").split(";") : [""];
  return String(env[ENV.PATH] ?? "").split(delimiter).filter(Boolean).some((dir) => exts.some((ext) => { try { return statSync(join(dir, command + ext)).isFile(); } catch { return false; } }));
}

/** Whether git would ignore the env file; outside a work tree there is nothing to commit. */
const gitignored = (root, envFile) => {
  const rel = relative(root, envFile);
  if (rel.startsWith("..") || isAbsolute(rel)) return true;
  const result = spawnSync("git", ["check-ignore", "-q", "--", rel.split(sep).join("/")], { cwd: root, stdio: "ignore", timeout: 5000 });
  return result.error ? true : result.status !== 1;
};

/**
 * Resolves the daemon environment. `applied` holds only the keys to add to the
 * process (file + derived); shell keys are left untouched. `problems` with level
 * `error` must stop the daemon before it starts.
 */
export function loadLoopEnv({ root, config, env = process.env, home = homedir(), commandExists = hasCommand, platform = process.platform } = {}) {
  root = resolve(root ?? ".");
  const problems = [], notes = [];
  const context = { root, env, home, problems, notes };
  context.readJson = (path, options) => readJson(path, context, options);
  const roster = loopRoster(config);
  const providers = loopProviders(config);
  const mode = config?.loop?.mode ?? LOOP_MODE.OFF;
  const sources = {}, applied = {};
  const merged = { ...env };
  // Anything the shell exports, even an empty value, is never overridden.
  const set = (key, value, source) => { if (merged[key] !== undefined) return false; merged[key] = value; applied[key] = value; sources[key] = source; return true; };
  for (const key of Object.keys(env)) sources[key] = ENV_SOURCE.SHELL;

  const envFile = resolveEnvFile(root, env);
  let fileKeys = [];
  try {
    const text = readTrustedFile(envFile.path, context, { confine: true });
    if (text === undefined) {
      if (envFile.explicit) problems.push({ level: PROBLEM_LEVEL.ERROR, key: ENV.AIDLC_ENV_FILE, message: `env file not found: ${envFile.path}` });
    } else {
      const values = parseEnvFile(text, relative(root, envFile.path) || envFile.path);
      fileKeys = Object.keys(values);
      for (const [key, value] of Object.entries(values)) if (value !== "") set(key, value, ENV_SOURCE.FILE);
      if (!gitignored(root, envFile.path)) problems.push({ level: PROBLEM_LEVEL.WARNING, key: "", message: `${relative(root, envFile.path)} is not git-ignored; add "loop.env" to .agents/.gitignore so credentials are never committed` });
    }
  } catch (error) {
    problems.push({ level: PROBLEM_LEVEL.ERROR, key: ENV.AIDLC_ENV_FILE, message: error instanceof Error ? error.message : String(error) });
  }

  if (mode !== LOOP_MODE.LOCAL && mode !== LOOP_MODE.FLEET) problems.push({ level: PROBLEM_LEVEL.ERROR, key: "", message: `loop.mode is off: set "loop": { "mode": "local", "lead": { "provider": "${PROVIDER_CHOICE}" }, "workers": { "worker-a": { "provider": "<provider>" } } } in .agents/config.json, or run: aidlc-kit init --loop-mode local` });
  else if (!roster.problems.length && (!providers.lead || !providers.workers.length)) problems.push({ level: PROBLEM_LEVEL.ERROR, key: "", message: `loop needs a lead and at least one worker, each { "provider": "${PROVIDER_CHOICE}" }, in .agents/config.json` });
  for (const message of roster.problems) problems.push({ level: PROBLEM_LEVEL.ERROR, key: "", message });

  set(ENV.AIDLC_LOOP_EVENT_LOG, join(root, ".agents", "data", "loop", "ui-events.jsonl"), ENV_SOURCE.DERIVED);

  const keys = new Set([ENV.AIDLC_LOOP_EVENT_LOG]);
  const models = roster.models;
  for (const provider of providers.all) {
    const shared = providerOf(provider).sharedModel;
    if (!shared) continue;
    const modelEnv = providerOf(provider).modelEnv;
    keys.add(modelEnv);
    if (!merged[modelEnv]) { const found = shared.discover(context); if (found) set(modelEnv, found.value, found.source); }
    const model = merged[modelEnv];
    if (model === "" && sources[modelEnv] === ENV_SOURCE.SHELL) problems.push({ level: PROBLEM_LEVEL.ERROR, key: modelEnv, message: shared.emptyMessage });
    else if (model && !providerOf(provider).modelPattern.test(model)) problems.push({ level: PROBLEM_LEVEL.ERROR, key: modelEnv, message: shared.invalidMessage(sources[modelEnv]) });
  }

  // Per-agent model resolution: an agent's own `model` (specific) beats the shared
  // value; only opencode falls back to AIDLC_OPENCODE_MODEL — codex/claude keep
  // their provider's own default when unset.
  const modelMap = {};
  const modelEntries = [];
  const resolveAgent = (agentId, provider) => {
    const entry = agentId === LOOP_ROLE.LEAD ? models?.lead : models?.workers?.[agentId];
    const label = agentId === LOOP_ROLE.LEAD ? "loop.lead" : `loop.workers.${agentId}`;
    if (entry !== undefined) {
      if (typeof entry.model !== "string" || !entry.model.trim()) {
        problems.push({ level: PROBLEM_LEVEL.ERROR, key: "", message: `${label}.model must be a non-empty string (.agents/config.json)` });
        return undefined;
      }
      const model = entry.model.trim();
      if (!providerOf(provider).modelPattern.test(model)) {
        problems.push({ level: PROBLEM_LEVEL.ERROR, key: "", message: `${label}.model ${providerOf(provider).modelRule}` });
        return undefined;
      }
      return { model, source: ENV_SOURCE.CONFIG };
    }
    if (!requiresModel(provider)) return undefined; // provider default
    const modelEnv = providerOf(provider).modelEnv;
    const model = merged[modelEnv];
    if (!model) {
      const subject = agentId === LOOP_ROLE.LEAD ? "lead" : `worker ${agentId}`;
      problems.push({ level: PROBLEM_LEVEL.ERROR, key: modelEnv, message: providerOf(provider).sharedModel.missingMessage(subject, label, relative(root, envFile.path)) });
      return undefined;
    }
    return { model, source: sources[modelEnv] ?? ENV_SOURCE.SHELL };
  };
  if (providers.lead) {
    const resolved = resolveAgent(LOOP_ROLE.LEAD, providers.lead);
    if (resolved) { modelMap.lead = resolved.model; modelEntries.push({ key: "model.lead", set: true, source: resolved.source, secret: false, value: resolved.model }); }
  }
  for (const [workerId, provider] of Object.entries(roster.workers)) {
    const resolved = resolveAgent(workerId, provider);
    if (resolved) { modelMap[workerId] = resolved.model; modelEntries.push({ key: `model.${workerId}`, set: true, source: resolved.source, secret: false, value: resolved.model }); }
  }

  const workerKeys = new Set();
  const workerAgents = Object.entries(roster.workers);
  for (const provider of providers.workers) {
    // Different opencode workers may resolve different models (and credential key
    // prefixes): union the credential keys their models require.
    const needed = [...new Set(workerAgents.filter(([, agentProvider]) => agentProvider === provider).flatMap(([workerId]) => workerCredentialKeys(provider, modelMap[workerId] ? envWithModel(provider, merged, modelMap[workerId]) : merged)))];
    needed.forEach((key) => workerKeys.add(key));
    if (needed.every((key) => merged[key])) { needed.forEach((key) => keys.add(key)); continue; }
    for (const credential of providerOf(provider).deriveCredentials(merged, context)) set(credential.key, credential.value, credential.source);
    for (const key of needed) {
      keys.add(key);
      if (!merged[key]) {
        const note = notes.find((entry) => entry.provider === provider);
        problems.push({ level: PROBLEM_LEVEL.WARNING, key, message: note ? note.message : `${provider} workers need ${key} for the build phase: add it to ${relative(root, envFile.path)}` });
      }
    }
  }

  const localWorkers = mode === LOOP_MODE.LOCAL && providers.workers.length > 0;
  if (localWorkers && platform !== LINUX_PLATFORM) problems.push({ level: PROBLEM_LEVEL.ERROR, key: "", message: `local workers are not supported on ${platform}: the build phase needs a Linux host with Docker; use fleet mode or a Linux host` });
  if (mode === LOOP_MODE.LOCAL && !commandExists(DOCKER_COMMAND, merged)) problems.push({ level: localWorkers ? PROBLEM_LEVEL.ERROR : PROBLEM_LEVEL.WARNING, key: "", message: "docker was not found on PATH; local workers run in Docker during the build phase" });
  for (const key of [ENV.AIDLC_WORKER_DOCKER_IMAGE, ENV.AIDLC_LOCAL_WORKTREES_ROOT, ...fileKeys]) if (merged[key]) keys.add(key);

  const entries = [...keys].map((key) => {
    const secret = isSecretKey(key);
    const present = Boolean(merged[key]);
    return { key, set: present, source: present ? sources[key] ?? ENV_SOURCE.SHELL : null, secret, ...(present && !secret ? { value: merged[key] } : {}) };
  });
  for (const entry of modelEntries) entries.push(entry);
  if (localWorkers) {
    for (const provider of providers.workers) {
      try {
        const resolved = resolveWorkerImage({ provider, env: merged, envSources: sources, workerImages: config?.loop?.workerImage, root });
        entries.push({ key: `image.${provider}`, set: true, source: resolved.source, secret: false, value: resolved.image });
      } catch (error) {
        // An invalid build pin (AIDLC_WORKER_NODE_IMAGE / AIDLC_WORKER_CLI_VERSION) is a problem row, like every other invalid setting.
        const message = error instanceof Error ? error.message : String(error);
        if (!problems.some((problem) => problem.message === message)) problems.push({ level: PROBLEM_LEVEL.ERROR, key: "", message });
      }
    }
  }
  // Worker keys detected from another tool's config reach Docker workers only, never the
  // host lead (a claude/codex lead would otherwise switch from its own login to API-key
  // billing). Env-file keys are explicit, like shell exports, and reach the lead too.
  const leadExclude = [...workerKeys].filter((key) => key in applied && String(sources[key]).startsWith(`${ENV_SOURCE.DERIVED}:`));
  if (leadExclude.length) applied[ENV.AIDLC_LEAD_ENV_EXCLUDE] = leadExclude.join(",");
  return { root, mode, providers: providers.all, envFile: { path: envFile.path, explicit: envFile.explicit, loaded: fileKeys.length > 0 || existsSync(envFile.path) }, entries, models: modelMap, problems, applied, ok: !problems.some((problem) => problem.level === PROBLEM_LEVEL.ERROR) };
}

/** A report safe to print: the `applied` values are dropped. */
export const publicReport = ({ applied: _applied, ...report }) => report;

export function formatLoopEnvReport(report) {
  const lines = [];
  lines.push(`Loop environment (${report.mode} mode)`);
  lines.push(`  providers : ${report.providers.length ? report.providers.join(", ") : "none configured"}`);
  lines.push(`  env file  : ${report.envFile.path}${report.envFile.loaded ? "" : " (not found)"}`);
  const width = Math.max(4, ...report.entries.map((entry) => entry.key.length));
  for (const entry of report.entries) {
    const shown = !entry.set ? "missing" : entry.secret ? "set" : entry.value;
    lines.push(`  ${entry.set ? "✓" : "✗"} ${entry.key.padEnd(width)}  ${shown}${entry.source ? `  [${entry.source}]` : ""}`);
  }
  for (const problem of report.problems) lines.push(`  ${problem.level === PROBLEM_LEVEL.ERROR ? "ERROR" : "WARN "} ${problem.message}`);
  if (report.ok) lines.push("  ready: the daemon can start");
  return lines.join("\n");
}
