import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, loadConfig, loadMigrationConfig } from "../src/config.mjs";

const LEAD = "l".repeat(32);
const REVIEWER = "r".repeat(32);
const WORKER = "w".repeat(32);
const fleetEnv = (extra = {}) => ({
  MCP_FLEET_ENABLED: "1",
  MCP_FLEET_LEAD_TOKEN: LEAD,
  MCP_FLEET_REVIEWER_TOKEN: REVIEWER,
  MCP_FLEET_WORKER_TOKENS: JSON.stringify({ w1: WORKER }),
  ...extra,
});
const problemsOf = (env) => {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  assert.fail("expected loadConfig to throw");
};

test("an empty environment yields the documented defaults in one frozen object", () => {
  const config = loadConfig({});
  assert.equal(config.database, "sqlite");
  assert.equal(config.sqlitePath, "./data/mcp-state.db");
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 8787);
  assert.equal(config.migrateOnStart, true);
  assert.equal(config.fleetEnabled, false);
  assert.equal(config.version, null);
  assert.deepEqual([...config.fleetCredentials], []);
  assert.ok(Object.isFrozen(config) && Object.isFrozen(config.providers) && Object.isFrozen(config.fleetCredentials));
});

test("an empty string counts as unset", () => {
  const config = loadConfig({ MCP_STATE_PORT: "", MCP_STATE_DATABASE: "", MCP_STATE_AUTH_TOKEN: "" });
  assert.equal(config.port, 8787);
  assert.equal(config.database, "sqlite");
  assert.equal(config.token, undefined);
});

test("an unknown MCP_STATE_DATABASE is an error even when fleet mode is off", () => {
  assert.deepEqual(problemsOf({ MCP_STATE_DATABASE: "postgresql" }), ["MCP_STATE_DATABASE must be one of: sqlite, postgres"]);
});

test("postgres requires a connection URL and the URL never appears in messages", () => {
  assert.deepEqual(problemsOf({ MCP_STATE_DATABASE: "postgres" }), ["MCP_STATE_POSTGRES_URL is required for PostgreSQL"]);
  const config = loadConfig({ MCP_STATE_DATABASE: "postgres", MCP_STATE_POSTGRES_URL: "postgres://u:secret@h/db" });
  assert.equal(config.postgresUrl, "postgres://u:secret@h/db");
});

test("MCP_STATE_PORT must be an integer between 0 and 65535", () => {
  for (const bad of ["abc", "70000", "-1", "8787.5", "65536", " 80"]) {
    assert.deepEqual(problemsOf({ MCP_STATE_PORT: bad }), ["MCP_STATE_PORT must be an integer between 0 and 65535"], bad);
  }
  assert.equal(loadConfig({ MCP_STATE_PORT: "65535" }).port, 65535);
  assert.equal(loadConfig({ MCP_STATE_PORT: "0" }).port, 0);
});

test("MCP_STATE_MIGRATE_ON_START accepts only 0 or 1", () => {
  assert.equal(loadConfig({ MCP_STATE_MIGRATE_ON_START: "0" }).migrateOnStart, false);
  assert.equal(loadConfig({ MCP_STATE_MIGRATE_ON_START: "1" }).migrateOnStart, true);
  assert.deepEqual(problemsOf({ MCP_STATE_MIGRATE_ON_START: "yes" }), ["MCP_STATE_MIGRATE_ON_START must be 0 or 1"]);
});

test("binding beyond localhost requires a token unless fleet mode authenticates", () => {
  assert.deepEqual(problemsOf({ MCP_STATE_HOST: "0.0.0.0" }), ["MCP_STATE_AUTH_TOKEN is required when binding beyond localhost"]);
  assert.equal(loadConfig({ MCP_STATE_HOST: "0.0.0.0", MCP_STATE_AUTH_TOKEN: "t" }).token, "t");
  assert.equal(loadConfig(fleetEnv({ MCP_STATE_HOST: "0.0.0.0" })).fleetEnabled, true);
});

test("fleet credentials keep their exact rules and message", () => {
  const message = "fleet mode requires distinct lead, reviewer, and worker bearer credentials of at least 24 characters";
  assert.deepEqual(problemsOf({ MCP_FLEET_ENABLED: "1" }), [message]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_LEAD_TOKEN: "short" })), [message]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_REVIEWER_TOKEN: LEAD })), [message]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_WORKER_TOKENS: "{}" })), [message]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_WORKER_TOKENS: JSON.stringify({ w1: 5 }) })), [message]);
  const config = loadConfig(fleetEnv());
  assert.deepEqual(
    config.fleetCredentials.map((entry) => [entry.id, entry.role]),
    [["lead", "lead"], ["reviewer", "reviewer"], ["w1", "worker"]],
  );
});

test("malformed MCP_FLEET_WORKER_TOKENS reports a clear message and never the value", () => {
  const expected = ["MCP_FLEET_WORKER_TOKENS must be a JSON object mapping worker ids to bearer tokens"];
  for (const bad of ["{not json", "[]", "null", "\"text\""]) {
    const problems = problemsOf(fleetEnv({ MCP_FLEET_WORKER_TOKENS: bad }));
    assert.deepEqual(problems, expected, bad);
  }
  assert.ok(!problemsOf(fleetEnv({ MCP_FLEET_WORKER_TOKENS: `{"w1":"${WORKER}` })).join("\n").includes(WORKER));
});

test("worker tokens are ignored while fleet mode is off", () => {
  assert.deepEqual([...loadConfig({ MCP_FLEET_WORKER_TOKENS: "{broken" }).fleetCredentials], []);
});

test("every problem is reported together and provider credentials are passed down", () => {
  assert.equal(problemsOf({ MCP_STATE_DATABASE: "mysql", MCP_STATE_PORT: "x" }).length, 2);
  const config = loadConfig({
    JIRA_BASE_URL: "https://j",
    JIRA_TOKEN: "jt",
    TRELLO_KEY: "k",
    TRELLO_TOKEN: "tt",
    GITHUB_TOKEN: "gt",
    MCP_STATE_VERSION: "1.2.3",
  });
  assert.deepEqual({ ...config.providers }, { jiraBaseUrl: "https://j", jiraToken: "jt", trelloKey: "k", trelloToken: "tt", githubToken: "gt" });
  assert.equal(config.version, "1.2.3");
});

test("migration config loads without the bind and authentication settings while the server config still refuses them", () => {
  const env = { MCP_STATE_HOST: "0.0.0.0", MCP_STATE_DATABASE: "sqlite", MCP_STATE_SQLITE_PATH: "/data/mcp-state.db" };
  const config = loadMigrationConfig(env);
  assert.equal(config.database, "sqlite");
  assert.equal(config.sqlitePath, "/data/mcp-state.db");
  assert.ok(Object.isFrozen(config));
  assert.deepEqual(problemsOf(env), ["MCP_STATE_AUTH_TOKEN is required when binding beyond localhost"]);
});

test("migration config still validates the database settings and ignores unrelated invalid ones", () => {
  assert.throws(() => loadMigrationConfig({ MCP_STATE_DATABASE: "mysql" }), /MCP_STATE_DATABASE must be one of/);
  assert.throws(() => loadMigrationConfig({ MCP_STATE_DATABASE: "postgres" }), /MCP_STATE_POSTGRES_URL is required for PostgreSQL/);
  const postgres = loadMigrationConfig({ MCP_STATE_DATABASE: "postgres", MCP_STATE_POSTGRES_URL: "postgres://u:p@h:5432/d", MCP_STATE_PORT: "not-a-port" });
  assert.equal(postgres.postgresUrl, "postgres://u:p@h:5432/d");
});

test("the PostgreSQL pool settings default to 10 connections and a 30 s statement timeout, and accept explicit values", () => {
  const defaults = loadConfig({});
  assert.deepEqual([defaults.postgresPoolMax, defaults.postgresStatementTimeoutMs], [10, 30000]);
  const set = loadConfig({ MCP_POSTGRES_POOL_MAX: "25", MCP_POSTGRES_STATEMENT_TIMEOUT_MS: "0" });
  assert.deepEqual([set.postgresPoolMax, set.postgresStatementTimeoutMs], [25, 0]);
  assert.equal(loadConfig({ MCP_POSTGRES_POOL_MAX: "", MCP_POSTGRES_STATEMENT_TIMEOUT_MS: "" }).postgresPoolMax, 10);
});

test("the PostgreSQL acquire timeout defaults to 10 s, accepts 0 to disable it and is validated strictly", () => {
  assert.equal(loadConfig({}).postgresAcquireTimeoutMs, 10000);
  assert.equal(loadConfig({ MCP_POSTGRES_ACQUIRE_TIMEOUT_MS: "0" }).postgresAcquireTimeoutMs, 0);
  assert.equal(loadConfig({ MCP_POSTGRES_ACQUIRE_TIMEOUT_MS: "250" }).postgresAcquireTimeoutMs, 250);
  assert.equal(loadConfig({ MCP_POSTGRES_ACQUIRE_TIMEOUT_MS: "" }).postgresAcquireTimeoutMs, 10000);
  const message = "MCP_POSTGRES_ACQUIRE_TIMEOUT_MS must be an integer between 0 and 3600000";
  for (const value of ["3600001", "-1", "1.5", "10s", "1e3", " 5"]) assert.deepEqual(problemsOf({ MCP_POSTGRES_ACQUIRE_TIMEOUT_MS: value }), [message], value);
});

test("the PostgreSQL pool settings are validated strictly", () => {
  const POOL_MESSAGE = "MCP_POSTGRES_POOL_MAX must be an integer between 1 and 1000";
  const TIMEOUT_MESSAGE = "MCP_POSTGRES_STATEMENT_TIMEOUT_MS must be an integer between 0 and 3600000";
  for (const value of ["0", "1001", "-1", "1.5", "ten", " 5", "5ms"]) assert.deepEqual(problemsOf({ MCP_POSTGRES_POOL_MAX: value }), [POOL_MESSAGE], value);
  for (const value of ["3600001", "-1", "1.5", "30s", "1e3"]) assert.deepEqual(problemsOf({ MCP_POSTGRES_STATEMENT_TIMEOUT_MS: value }), [TIMEOUT_MESSAGE], value);
});
