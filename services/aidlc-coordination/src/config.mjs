/**
 * Service configuration: the only module that reads settings from an environment object.
 * `loadConfig(env)` validates every setting with zod and returns one frozen object; problems are reported together and never echo a value.
 */
import { z } from "zod";
import { DATABASE_BACKEND, DATABASE_BACKENDS, DEFAULT_HOST, DEFAULT_MCP_PORT, ENV, LOOP_ROLE, MIN_FLEET_TOKEN_LENGTH } from "./constants/index.mjs";

const FLAG_ENABLED = "1";
const FLAG_DISABLED = "0";
const LOCAL_HOSTS = Object.freeze(["127.0.0.1", "localhost", "::1"]);
const DEFAULT_SQLITE_PATH = "./data/mcp-state.db";
const MAX_PORT = 65535;
const DIGITS_PATTERN = /^\d+$/;
const BEYOND_LOCALHOST_MESSAGE = "MCP_STATE_AUTH_TOKEN is required when binding beyond localhost";
const FLEET_CREDENTIALS_MESSAGE = "fleet mode requires distinct lead, reviewer, and worker bearer credentials of at least 24 characters";
const WORKER_TOKENS_MESSAGE = "MCP_FLEET_WORKER_TOKENS must be a JSON object mapping worker ids to bearer tokens";
const MIN_FLEET_CREDENTIALS = 3;

/** Error thrown by `loadConfig`: `problems` lists one human-readable message per invalid setting. */
export class ConfigError extends Error {
  constructor(problems) {
    super(problems.join("\n"));
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const optionalText = z.string().optional();
const databaseSchema = z.enum(DATABASE_BACKENDS, { error: `${ENV.MCP_STATE_DATABASE} must be one of: ${DATABASE_BACKENDS.join(", ")}` });
const portSchema = z
  .string()
  .regex(DIGITS_PATTERN, `${ENV.MCP_STATE_PORT} must be an integer between 0 and ${MAX_PORT}`)
  .transform(Number)
  .refine((value) => value <= MAX_PORT, `${ENV.MCP_STATE_PORT} must be an integer between 0 and ${MAX_PORT}`);
const migrateSchema = z.enum([FLAG_ENABLED, FLAG_DISABLED], { error: `${ENV.MCP_STATE_MIGRATE_ON_START} must be ${FLAG_DISABLED} or ${FLAG_ENABLED}` });

const settingsSchema = z.object({
  database: databaseSchema.default(DATABASE_BACKEND.SQLITE),
  sqlitePath: z.string().default(DEFAULT_SQLITE_PATH),
  postgresUrl: optionalText,
  host: z.string().default(DEFAULT_HOST),
  port: portSchema.default(DEFAULT_MCP_PORT),
  token: optionalText,
  migrate: migrateSchema.default(FLAG_ENABLED),
  version: optionalText,
  fleetEnabled: z.string().optional(),
  fleetLeadToken: optionalText,
  fleetReviewerToken: optionalText,
  fleetWorkerTokens: optionalText,
  jiraBaseUrl: optionalText,
  jiraToken: optionalText,
  trelloKey: optionalText,
  trelloToken: optionalText,
  githubToken: optionalText,
});

/** Pick the raw settings out of the environment; an empty string counts as unset. */
const pickSettings = (env) => {
  const read = (name) => (env[name] === "" ? undefined : env[name]);
  return {
    database: read(ENV.MCP_STATE_DATABASE),
    sqlitePath: read(ENV.MCP_STATE_SQLITE_PATH),
    postgresUrl: read(ENV.MCP_STATE_POSTGRES_URL),
    host: read(ENV.MCP_STATE_HOST),
    port: read(ENV.MCP_STATE_PORT),
    token: read(ENV.MCP_STATE_AUTH_TOKEN),
    migrate: read(ENV.MCP_STATE_MIGRATE_ON_START),
    version: read(ENV.MCP_STATE_VERSION),
    fleetEnabled: read(ENV.MCP_FLEET_ENABLED),
    fleetLeadToken: read(ENV.MCP_FLEET_LEAD_TOKEN),
    fleetReviewerToken: read(ENV.MCP_FLEET_REVIEWER_TOKEN),
    fleetWorkerTokens: read(ENV.MCP_FLEET_WORKER_TOKENS),
    jiraBaseUrl: read(ENV.JIRA_BASE_URL),
    jiraToken: read(ENV.JIRA_TOKEN),
    trelloKey: read(ENV.TRELLO_KEY),
    trelloToken: read(ENV.TRELLO_TOKEN),
    githubToken: read(ENV.GITHUB_TOKEN),
  };
};

/** Parse the worker token map; returns `{ entries }` or `{ problem }`. */
const parseWorkerTokens = (text) => {
  if (text === undefined) return { entries: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { problem: WORKER_TOKENS_MESSAGE };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { problem: WORKER_TOKENS_MESSAGE };
  return { entries: Object.entries(parsed) };
};

/** Build the fleet credential list and its validation problems from the parsed settings. */
const fleetCredentialsOf = (settings) => {
  const workers = parseWorkerTokens(settings.fleetWorkerTokens);
  if (workers.problem) return { credentials: [], problems: [workers.problem] };
  const credentials = [
    { id: LOOP_ROLE.LEAD, role: LOOP_ROLE.LEAD, token: settings.fleetLeadToken },
    { id: LOOP_ROLE.REVIEWER, role: LOOP_ROLE.REVIEWER, token: settings.fleetReviewerToken },
    ...workers.entries.map(([id, token]) => ({ id, role: LOOP_ROLE.WORKER, token })),
  ];
  const invalid =
    credentials.length < MIN_FLEET_CREDENTIALS ||
    credentials.some((entry) => typeof entry.token !== "string" || entry.token.length < MIN_FLEET_TOKEN_LENGTH) ||
    new Set(credentials.map((entry) => entry.token)).size !== credentials.length;
  return { credentials, problems: invalid ? [FLEET_CREDENTIALS_MESSAGE] : [] };
};

/** Problems of the database settings, shared by the server and the migration entry. */
const databaseProblems = (settings) =>
  settings.database === DATABASE_BACKEND.POSTGRES && !settings.postgresUrl ? [`${ENV.MCP_STATE_POSTGRES_URL} is required for PostgreSQL`] : [];

/** Problems of the bind address and authentication settings; only a process that listens needs them. */
const bindProblems = (settings, fleetEnabled) =>
  !fleetEnabled && !LOCAL_HOSTS.includes(settings.host) && !settings.token ? [BEYOND_LOCALHOST_MESSAGE] : [];

/** Problems that depend on more than one setting. */
const crossChecks = (settings, fleetEnabled) => [...databaseProblems(settings), ...bindProblems(settings, fleetEnabled)];

const migrationSchema = settingsSchema.pick({ database: true, sqlitePath: true, postgresUrl: true });

/**
 * Read and validate only the settings the migration entry uses (database backend, SQLite path, PostgreSQL URL).
 * It does not bind a socket or authenticate anyone, so host, port, tokens and fleet settings are neither read nor checked.
 */
export const loadMigrationConfig = (env) => {
  const { database, sqlitePath, postgresUrl } = pickSettings(env);
  const parsed = migrationSchema.safeParse({ database, sqlitePath, postgresUrl });
  if (!parsed.success) throw new ConfigError(parsed.error.issues.map((issue) => issue.message));
  const problems = databaseProblems(parsed.data);
  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze({ ...parsed.data });
};

/**
 * Read and validate the whole configuration from an environment object (pass `process.env` in the entry point only).
 * Returns a deeply frozen object; throws ConfigError listing every problem without printing any value.
 */
export const loadConfig = (env) => {
  const parsed = settingsSchema.safeParse(pickSettings(env));
  if (!parsed.success) throw new ConfigError(parsed.error.issues.map((issue) => issue.message));
  const settings = parsed.data;
  const fleetEnabled = settings.fleetEnabled === FLAG_ENABLED;
  const fleet = fleetEnabled ? fleetCredentialsOf(settings) : { credentials: [], problems: [] };
  const problems = [...crossChecks(settings, fleetEnabled), ...fleet.problems];
  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze({
    database: settings.database,
    sqlitePath: settings.sqlitePath,
    postgresUrl: settings.postgresUrl,
    host: settings.host,
    port: settings.port,
    token: settings.token,
    migrateOnStart: settings.migrate === FLAG_ENABLED,
    version: settings.version ?? null,
    fleetEnabled,
    fleetCredentials: Object.freeze(fleet.credentials.map((entry) => Object.freeze(entry))),
    providers: Object.freeze({
      jiraBaseUrl: settings.jiraBaseUrl,
      jiraToken: settings.jiraToken,
      trelloKey: settings.trelloKey,
      trelloToken: settings.trelloToken,
      githubToken: settings.githubToken,
    }),
  });
};
