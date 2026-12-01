import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { loadConfig } from "../src/config.mjs";
import { PostgresCoordinationRepository, SqliteCoordinationRepository, createCoordinationRepository } from "../src/coordination.mjs";
import { PostgresFleetRepository, SqliteFleetRepository, createFleetRepository } from "../src/fleet.mjs";
import { createChangeNotifier } from "../src/change-notifier.mjs";
import { PostgresStateRepository, SqliteStateRepository, createRepository } from "../src/repository.mjs";
import { buildServer } from "../src/server.mjs";
import { BACKENDS, backendFactories, createSharedPostgresPool } from "../src/store/backends.mjs";
import { applyPostgresMigrations } from "../src/store/migration-runner.mjs";
import { MIGRATIONS } from "../src/store/migrations.mjs";
import { createPostgresPool, sharedPostgresPool } from "../src/store/postgres-pool.mjs";
import { runMainToExit, startService } from "./service-process.mjs";

const POSTGRES_URL = process.env.TEST_POSTGRES_URL;
const FAKE_URL = "postgres://postgres:unused@127.0.0.1:1/unused";
const SHARED_POOL_MAX = 3;
const STATEMENT_TIMEOUT_MS = 150;
const SLOW_STATEMENT_SECONDS = 2;
const WAIT_MS = 3000;
const SHORT_DELAY_MS = 150;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const withDatabase = async (run) => {
  const admin = new pg.Pool({ connectionString: POSTGRES_URL });
  const name = `aidlc_pool_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(POSTGRES_URL);
  url.pathname = `/${name}`;
  try {
    await run(url.toString());
  } finally {
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }
};

test("the registry maps each backend name to its three repository factories", () => {
  assert.deepEqual(Object.keys(BACKENDS).sort(), ["postgres", "sqlite"]);
  for (const factories of Object.values(BACKENDS)) assert.deepEqual(Object.keys(factories).sort(), ["coordination", "fleet", "state"]);
  const sqlite = { database: "sqlite", sqlitePath: ":memory:" };
  const repos = [createRepository(sqlite), createFleetRepository(sqlite), createCoordinationRepository(sqlite)];
  assert.deepEqual(
    repos.map((repository) => repository.constructor),
    [SqliteStateRepository, SqliteFleetRepository, SqliteCoordinationRepository],
  );
  repos.forEach((repository) => repository.close());
  const noBackend = createRepository({ sqlitePath: ":memory:" });
  assert.ok(noBackend instanceof SqliteStateRepository);
  noBackend.close();
});

test("an unknown backend fails with the message of the configuration check", () => {
  assert.throws(() => createRepository({ database: "mysql" }), { message: "MCP_STATE_DATABASE must be one of: sqlite, postgres" });
  assert.throws(() => backendFactories({ database: "mysql" }), /must be one of: sqlite, postgres/);
  assert.throws(() => loadConfig({ MCP_STATE_DATABASE: "mysql" }), (error) => error.problems.includes("MCP_STATE_DATABASE must be one of: sqlite, postgres"));
});

test("the PostgreSQL repositories share one pool, and only its owner ends it", async () => {
  const config = { database: "postgres", postgresUrl: FAKE_URL, postgresPoolMax: SHARED_POOL_MAX, postgresStatementTimeoutMs: STATEMENT_TIMEOUT_MS };
  const shared = createSharedPostgresPool(config);
  assert.equal(shared.pool.options.max, SHARED_POOL_MAX);
  assert.equal(shared.pool.options.statement_timeout, STATEMENT_TIMEOUT_MS);
  const repos = [createRepository(config, shared), createFleetRepository(config, shared), createCoordinationRepository(config, shared)];
  assert.deepEqual(
    repos.map((repository) => repository.constructor),
    [PostgresStateRepository, PostgresFleetRepository, PostgresCoordinationRepository],
  );
  assert.ok(repos.every((repository) => repository.pool === shared.pool));
  let ended = 0;
  shared.pool.end = async () => void (ended += 1);
  for (const repository of repos) await repository.close();
  assert.equal(ended, 0, "closing a repository leaves the shared pool open");
  await Promise.all([shared.close(), shared.close()]);
  await shared.close();
  assert.equal(ended, 1, "the shared pool is ended exactly once");
});

test("a repository constructed with a URL keeps its own pool with the driver defaults and ends it on close", async () => {
  const repository = new PostgresStateRepository(FAKE_URL);
  assert.equal(repository.pool.options.statement_timeout, undefined);
  assert.equal(repository.pool.options.max, 10);
  let ended = 0;
  repository.pool.end = async () => void (ended += 1);
  await repository.close();
  assert.equal(ended, 1);
});

test("the shared pool is not created for SQLite, and a disabled timeout is not sent to the server", () => {
  assert.equal(createSharedPostgresPool({ database: "sqlite" }), null);
  const pool = createPostgresPool({ connectionString: FAKE_URL, max: 4, statementTimeoutMs: 0 });
  assert.deepEqual([pool.options.max, pool.options.statement_timeout], [4, undefined]);
  assert.equal(sharedPostgresPool(pool).pool, pool);
});

test("with a shared pool of one connection, a pending workspace_wait holds none: writes and other reads still run", { skip: !POSTGRES_URL }, async () => {
  await withDatabase(async (url) => {
    const config = { database: "postgres", postgresUrl: url, postgresPoolMax: 1, postgresStatementTimeoutMs: STATEMENT_TIMEOUT_MS };
    const shared = createSharedPostgresPool(config);
    const repository = createRepository(config, shared);
    const coordination = createCoordinationRepository(config, shared);
    const fleet = createFleetRepository(config, shared);
    const notifier = createChangeNotifier();
    try {
      await repository.migrate();
      repository.onCommit = (workspace) => notifier.notify("state", workspace);
      const server = buildServer(repository, coordination, fleet, { id: "lead", role: "lead" }, { notifier });
      const waiting = server._registeredTools.workspace_wait.handler({ workspace: "w", scope: "state", sinceRevision: 0, waitMs: WAIT_MS });
      await delay(SHORT_DELAY_MS);
      assert.equal(shared.pool.totalCount - shared.pool.idleCount, 0, "no connection is checked out while the wait is pending");
      const task = { id: "T1", title: "t", type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "-", artifacts: { intent: ".agents/data/tasks/T1/intent.md", design: ".agents/data/tasks/T1/design.md", workplan: ".agents/data/tasks/T1/workplan.md" }, decisions: [], tasks: [], evidence: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
      await repository.apply("w", 0, "k1", { type: "upsertTask", taskId: "T1", task }, "/p");
      assert.deepEqual(JSON.parse((await waiting).content[0].text), { revision: 1, changed: true });
      assert.equal(await fleet.revision("w"), 0);
    } finally {
      notifier.close();
      for (const repo of [repository, coordination, fleet]) await repo.close();
      await shared.close();
    }
  });
});

test("the statement timeout cancels a slow statement of the pool but not a migration", { skip: !POSTGRES_URL }, async () => {
  await withDatabase(async (url) => {
    const shared = createSharedPostgresPool({ database: "postgres", postgresUrl: url, postgresPoolMax: 2, postgresStatementTimeoutMs: STATEMENT_TIMEOUT_MS });
    try {
      await assert.rejects(() => shared.pool.query("SELECT pg_sleep($1)", [SLOW_STATEMENT_SECONDS]), /statement timeout/);
      const tightPool = createPostgresPool({ connectionString: url, statementTimeoutMs: 1 });
      try {
        assert.deepEqual(await applyPostgresMigrations(tightPool), MIGRATIONS.map((migration) => migration.version));
      } finally {
        await tightPool.end();
      }
    } finally {
      await shared.close();
    }
  });
});

test("the service on PostgreSQL ends the shared pool once on SIGTERM and exits 0", { skip: !POSTGRES_URL }, async () => {
  await withDatabase(async (url) => {
    const service = await startService({
      MCP_STATE_DATABASE: "postgres",
      MCP_STATE_POSTGRES_URL: url,
      MCP_POSTGRES_POOL_MAX: "2",
      MCP_POSTGRES_STATEMENT_TIMEOUT_MS: "2000",
    });
    try {
      assert.equal((await fetch(`http://127.0.0.1:${service.port}/readyz`)).status, 200);
      service.child.kill("SIGTERM");
      assert.deepEqual(await service.exited, { code: 0, signal: null });
      assert.match(service.stderr(), /shutdown_complete/);
      assert.doesNotMatch(service.stderr(), /more than once|shutdown_failed/);
    } finally {
      await service.stop();
    }
  });
});

test("invalid pool settings stop the start-up with one line per problem", async () => {
  const { code, stderr } = await runMainToExit({ MCP_POSTGRES_POOL_MAX: "0", MCP_POSTGRES_STATEMENT_TIMEOUT_MS: "soon" });
  assert.notEqual(code, 0);
  assert.match(stderr, /MCP_POSTGRES_POOL_MAX must be an integer between 1 and 1000/);
  assert.match(stderr, /MCP_POSTGRES_STATEMENT_TIMEOUT_MS must be an integer between 0 and 3600000/);
});
