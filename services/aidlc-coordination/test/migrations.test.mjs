import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { MIGRATIONS } from "../src/store/migrations.mjs";
import { payloadDigest } from "../src/domain/fleet-commands.mjs";
import { PostgresCoordinationRepository, SqliteCoordinationRepository } from "../src/coordination.mjs";
import { PostgresFleetRepository } from "../src/fleet.mjs";
import { MIGRATION_LOCK_TIMEOUT_MS, applyPostgresMigrations, applySqliteMigrations, pendingMigrations } from "../src/store/migration-runner.mjs";
import {
  COORDINATION_POSTGRES_DDL,
  COORDINATION_SQLITE_DDL,
  FLEET_POSTGRES_DDL,
  FLEET_SQLITE_DDL,
  STATE_POSTGRES_DDL,
  STATE_SQLITE_DDL,
} from "../src/store/schema.mjs";
import { loadConfig, loadMigrationConfig } from "../src/config.mjs";
import { openSqliteDatabase } from "../src/store/db-helpers.mjs";
import { SqliteStateRepository } from "../src/repository.mjs";
import { PostgresStateRepository } from "../src/repository.mjs";
import { SqliteFleetRepository } from "../src/fleet.mjs";
import { runMainToExit, startService } from "./service-process.mjs";

const POSTGRES_URL = process.env.TEST_POSTGRES_URL;
const ALL_VERSIONS = MIGRATIONS.map((migration) => migration.version);
const MIGRATE_CLI = fileURLToPath(new URL("../src/migrate.mjs", import.meta.url));
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-mig-"));
  return { dir, file: join(dir, "state.db"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};
const runCli = (env) => execFileSync(process.execPath, [MIGRATE_CLI], { env: { ...process.env, ...env }, encoding: "utf8" });

test("the migration list is ordered, and migration 1 is exactly the original schema", () => {
  assert.deepEqual(MIGRATIONS.map((migration) => migration.version), MIGRATIONS.map((_, index) => index + 1));
  const [first] = MIGRATIONS;
  assert.deepEqual([...first.sqlite], [...STATE_SQLITE_DDL, ...FLEET_SQLITE_DDL, ...COORDINATION_SQLITE_DDL]);
  assert.deepEqual([...first.postgres], [...STATE_POSTGRES_DDL, ...FLEET_POSTGRES_DDL, ...COORDINATION_POSTGRES_DDL]);
  assert.ok(first.sqlite.every((statement) => statement.startsWith("CREATE TABLE IF NOT EXISTS")));
});

test("pendingMigrations filters by applied versions", () => {
  assert.deepEqual(pendingMigrations([]).map((migration) => migration.version), ALL_VERSIONS);
  assert.deepEqual(pendingMigrations([1]).map((migration) => migration.version), ALL_VERSIONS.slice(1));
  assert.deepEqual(pendingMigrations(ALL_VERSIONS), []);
});

test("a repository does not create its schema implicitly", async () => {
  const repo = new SqliteStateRepository(":memory:");
  try {
    assert.deepEqual(repo.pendingMigrations(), ALL_VERSIONS);
    await assert.rejects(() => repo.get("w"), /no such table/);
  } finally {
    repo.close();
  }
});

test("sqlite migrate creates the schema, records the version and is idempotent", async () => {
  const repo = new SqliteStateRepository(":memory:");
  try {
    assert.deepEqual(repo.migrate(), ALL_VERSIONS);
    assert.deepEqual(repo.migrate(), []);
    assert.deepEqual(repo.pendingMigrations(), []);
    const rows = repo.db.prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version").all();
    assert.equal(rows.length, ALL_VERSIONS.length);
    assert.deepEqual(rows.map((row) => [row.version, row.name]), [[1, "initial-schema"], [2, "audit-trail"], [3, "idempotency-binding-and-retention"], [4, "event-cursor-indexes"]]);
    assert.ok(!Number.isNaN(Date.parse(rows[0].applied_at)));
    assert.equal((await repo.get("w")).revision, 0);
  } finally {
    repo.close();
  }
});

test("sqlite adopts a database created by the old code without changing its data", async () => {
  const { file, cleanup } = tempDb();
  try {
    const legacy = openSqliteDatabase(file);
    legacy.exec([...STATE_SQLITE_DDL, ...FLEET_SQLITE_DDL, ...COORDINATION_SQLITE_DDL].join("\n"));
    const insertState = "INSERT INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES (?, ?, ?, ?, ?)";
    legacy.prepare(insertState).run("old", 3, '{"tasks":{}}', "{}", "then");
    legacy.prepare("INSERT INTO fleet_workspaces (workspace, revision, fleet, updated_at) VALUES (?, ?, ?, ?)").run("old", 2, "{}", "then");
    legacy.close();
    const repo = new SqliteStateRepository(file);
    try {
      assert.deepEqual(repo.pendingMigrations(), ALL_VERSIONS);
      assert.deepEqual(repo.migrate(), ALL_VERSIONS);
      assert.deepEqual(repo.db.prepare("SELECT workspace, revision, state, task_index, updated_at FROM state_workspaces").all(), [
        { workspace: "old", revision: 3, state: '{"tasks":{}}', task_index: "{}", updated_at: "then" },
      ]);
      assert.equal(repo.db.prepare("SELECT revision FROM fleet_workspaces WHERE workspace = 'old'").get().revision, 2);
      assert.ok(repo.db.prepare("PRAGMA table_info(state_gate_checkpoints)").all().some((column) => column.name === "phase"));
      assert.equal((await repo.get("old")).revision, 3);
    } finally {
      repo.close();
    }
  } finally {
    cleanup();
  }
});

test("two sqlite connections migrating the same file apply each migration once", () => {
  const { file, cleanup } = tempDb();
  try {
    const left = new SqliteStateRepository(file);
    const right = new SqliteFleetRepository(file);
    const applied = [left.migrate(), right.migrate()];
    assert.deepEqual(applied, [ALL_VERSIONS, []]);
    assert.equal(left.db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n, ALL_VERSIONS.length);
    left.close();
    right.close();
  } finally {
    cleanup();
  }
});

test("npm run migrate (src/migrate.mjs) applies once and reports the versions on stdout", () => {
  const { file, cleanup } = tempDb();
  try {
    const env = { MCP_STATE_DATABASE: "sqlite", MCP_STATE_SQLITE_PATH: file };
    assert.deepEqual(JSON.parse(runCli(env)), { applied: ALL_VERSIONS });
    assert.deepEqual(JSON.parse(runCli(env)), { applied: [] });
  } finally {
    cleanup();
  }
});

/** Environment entries of one `ENV` instruction of the Dockerfile (KEY=value pairs). */
const dockerfileEnv = () => {
  const text = readFileSync(fileURLToPath(new URL("../Dockerfile", import.meta.url)), "utf8");
  const pairs = text.split("\n").filter((line) => line.startsWith("ENV ")).flatMap((line) => line.slice("ENV ".length).split(/\s+/));
  return Object.fromEntries(pairs.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1).replaceAll("${APP_VERSION}", "")]));
};

/** `environment` entries of one compose service (the compose file is plain two-space YAML). */
const composeServiceEnv = (service) => {
  const lines = readFileSync(fileURLToPath(new URL("../compose.yaml", import.meta.url)), "utf8").split("\n");
  const start = lines.findIndex((line) => line === `  ${service}:`);
  const end = lines.findIndex((line, index) => index > start && /^  \S/.test(line));
  const block = lines.slice(start, end === -1 ? undefined : end);
  const env = block.findIndex((line) => line === "    environment:");
  const entries = block.slice(env + 1).filter((line) => /^ {6}\S/.test(line));
  return Object.fromEntries(entries.map((line) => [line.trim().split(":")[0], line.slice(line.indexOf(":") + 1).trim().replace(/^"(.*)"$/, "$1")]));
};

test("src/migrate.mjs exits 0 with the environment of the compose migrate container (Dockerfile ENV + compose environment)", () => {
  const { file, cleanup } = tempDb();
  try {
    const compose = composeServiceEnv("migrate");
    assert.equal(compose.MCP_STATE_DATABASE, "sqlite");
    const image = dockerfileEnv();
    assert.equal(image.MCP_STATE_HOST, "0.0.0.0");
    // Exactly what the container sees; only the SQLite path moves from the /data volume to a temp directory.
    const env = { PATH: process.env.PATH, ...image, ...compose, MCP_STATE_SQLITE_PATH: file };
    assert.equal(env.MCP_STATE_AUTH_TOKEN, undefined);
    const stdout = execFileSync(process.execPath, [MIGRATE_CLI], { env, encoding: "utf8" });
    assert.deepEqual(JSON.parse(stdout), { applied: ALL_VERSIONS });
  } finally {
    cleanup();
  }
});

test("every compose service environment loads with the Dockerfile ENV (migrate services as migration config, app services as server config)", () => {
  const image = dockerfileEnv();
  const resolved = (service) =>
    Object.fromEntries(
      Object.entries({ ...image, ...composeServiceEnv(service) }).map(([key, value]) => [
        key,
        value.replace(/\$\{[A-Z_]+:\?[^}]*\}/g, "x".repeat(32)).replace("${MCP_POSTGRES_PASSWORD}", "x".repeat(32)),
      ]),
    );
  for (const service of ["migrate", "migrate-fleet"]) loadMigrationConfig(resolved(service));
  for (const service of ["aidlc-coordination", "fleet-coordination"]) {
    const env = resolved(service);
    if (service === "fleet-coordination") {
      env.MCP_FLEET_LEAD_TOKEN = "l".repeat(32);
      env.MCP_FLEET_REVIEWER_TOKEN = "r".repeat(32);
      env.MCP_FLEET_WORKER_TOKENS = JSON.stringify({ w1: "w".repeat(32) });
    }
    assert.equal(loadConfig(env).migrateOnStart, false, service);
  }
});

test("MCP_STATE_MIGRATE_ON_START=0 refuses a database that is behind and starts once it is migrated", async () => {
  const { file, cleanup } = tempDb();
  const env = { MCP_STATE_DATABASE: "sqlite", MCP_STATE_SQLITE_PATH: file, MCP_STATE_HOST: "127.0.0.1", MCP_STATE_PORT: "0", MCP_STATE_MIGRATE_ON_START: "0" };
  try {
    const failed = await runMainToExit(env);
    assert.equal(failed.code, 1);
    assert.ok(failed.stderr.includes(`database schema is behind (pending migrations: ${ALL_VERSIONS.join(", ")}); run \`npm run migrate\``));
    runCli(env);
    const service = await startService(env);
    try {
      assert.equal((await fetch(`http://127.0.0.1:${service.port}/readyz`)).status, 200);
    } finally {
      await service.stop();
    }
  } finally {
    cleanup();
  }
});

test("the default start-up migrates an empty database", async () => {
  const service = await startService();
  try {
    assert.equal((await fetch(`http://127.0.0.1:${service.port}/readyz`)).status, 200);
    assert.ok(service.stderr().includes(`"event":"migrations_applied","versions":${JSON.stringify(ALL_VERSIONS)}`));
  } finally {
    await service.stop();
  }
});

const withPostgresDatabase = async (run) => {
  const admin = new pg.Pool({ connectionString: POSTGRES_URL });
  const name = `aidlc_mig_${randomUUID().replaceAll("-", "")}`;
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

test("postgres: concurrent migrations apply once under the advisory lock", { skip: !POSTGRES_URL }, async () => {
  await withPostgresDatabase(async (url) => {
    const repos = [1, 2, 3, 4].map(() => new PostgresStateRepository(url));
    try {
      assert.deepEqual(await repos[0].pendingMigrations(), ALL_VERSIONS);
      const results = await Promise.all(repos.map((repo) => repo.migrate()));
      assert.equal(results.filter((applied) => applied.length === ALL_VERSIONS.length).length, 1);
      assert.deepEqual(await repos[0].pendingMigrations(), []);
      assert.equal(Number((await repos[0].pool.query("SELECT COUNT(*) AS n FROM schema_migrations")).rows[0].n), ALL_VERSIONS.length);
      assert.equal((await repos[0].get("w")).revision, 0);
    } finally {
      await Promise.all(repos.map((repo) => repo.close()));
    }
  });
});

test("postgres: a database created by the old code is adopted without changing its data", { skip: !POSTGRES_URL }, async () => {
  await withPostgresDatabase(async (url) => {
    const legacy = new pg.Pool({ connectionString: url });
    for (const statement of [...STATE_POSTGRES_DDL, ...FLEET_POSTGRES_DDL, ...COORDINATION_POSTGRES_DDL]) await legacy.query(statement);
    await legacy.query("INSERT INTO state_workspaces (workspace, revision, state, task_index, updated_at) VALUES ('old', 3, '{\"tasks\":{}}', '{}', 'then')");
    await legacy.end();
    const repo = new PostgresStateRepository(url);
    try {
      assert.deepEqual(await repo.pendingMigrations(), ALL_VERSIONS);
      assert.deepEqual(await repo.migrate(), ALL_VERSIONS);
      assert.deepEqual(await repo.migrate(), []);
      const rows = (await repo.pool.query("SELECT workspace, revision::int AS revision, updated_at FROM state_workspaces")).rows;
      assert.deepEqual(rows, [{ workspace: "old", revision: 3, updated_at: "then" }]);
      assert.equal((await repo.get("old")).revision, 3);
    } finally {
      await repo.close();
    }
  });
});

test("postgres: repositories no longer run DDL per transaction", { skip: !POSTGRES_URL }, async () => {
  await withPostgresDatabase(async (url) => {
    const repo = new PostgresStateRepository(url);
    try {
      await assert.rejects(() => repo.get("w"), /state_workspaces/);
      await repo.migrate();
      assert.equal((await repo.get("w")).revision, 0);
    } finally {
      await repo.close();
    }
  });
});

const OLD_EVENT_COMMAND = '{"type":"upsertTask"}';
const AUDIT_COLUMNS = ["principal", "request_id"];
const FLEET_EVENT_COLUMNS = ["id", "workspace", "tool", "operation", "principal", "request_id", "task_id", "job_id", "revision", "recorded_at"];
const OLD_EVENT_VIEW = [{ cursor: 1, revision: 1, command: { type: "upsertTask" }, recordedAt: "then" }];
const insertOldEventSql = (placeholder) =>
  `INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES ('old', 1, 'k1', ${placeholder}, 'then')`;

test("sqlite: migration 2 upgrades a version 1 database additively and keeps its events", async () => {
  const { file, cleanup } = tempDb();
  try {
    const db = openSqliteDatabase(file);
    assert.deepEqual(applySqliteMigrations(db, [MIGRATIONS[0]]), [1]);
    db.prepare(insertOldEventSql("?")).run(OLD_EVENT_COMMAND);
    const before = db.prepare("PRAGMA table_info(state_events)").all().map((column) => column.name);
    assert.deepEqual(before.filter((name) => AUDIT_COLUMNS.includes(name)), []);
    db.close();
    const repo = new SqliteStateRepository(file);
    try {
      assert.deepEqual(repo.pendingMigrations(), ALL_VERSIONS.slice(1));
      assert.deepEqual(repo.migrate(), ALL_VERSIONS.slice(1));
      assert.deepEqual(repo.db.prepare("SELECT workspace, revision, idempotency_key, command, recorded_at, principal, request_id FROM state_events").all(), [
        { workspace: "old", revision: 1, idempotency_key: "k1", command: OLD_EVENT_COMMAND, recorded_at: "then", principal: null, request_id: null },
      ]);
      assert.deepEqual(repo.db.prepare("PRAGMA table_info(fleet_events)").all().map((column) => column.name), FLEET_EVENT_COLUMNS);
      assert.deepEqual(repo.migrate(), []);
      assert.deepEqual(await repo.eventsSince("old", 0), OLD_EVENT_VIEW);
    } finally {
      repo.close();
    }
  } finally {
    cleanup();
  }
});

test("postgres: migration 2 upgrades a version 1 database additively and keeps its events", { skip: !POSTGRES_URL }, async () => {
  await withPostgresDatabase(async (url) => {
    const pool = new pg.Pool({ connectionString: url });
    assert.deepEqual(await applyPostgresMigrations(pool, [MIGRATIONS[0]]), [1]);
    await pool.query(insertOldEventSql("$1"), [OLD_EVENT_COMMAND]);
    await pool.end();
    const repo = new PostgresStateRepository(url);
    try {
      assert.deepEqual(await repo.pendingMigrations(), ALL_VERSIONS.slice(1));
      assert.deepEqual(await repo.migrate(), ALL_VERSIONS.slice(1));
      assert.deepEqual(await repo.migrate(), []);
      const rows = (await repo.pool.query("SELECT workspace, revision::int AS revision, principal, request_id FROM state_events")).rows;
      assert.deepEqual(rows, [{ workspace: "old", revision: 1, principal: null, request_id: null }]);
      const columnSql = "SELECT column_name FROM information_schema.columns WHERE table_name = 'fleet_events' ORDER BY ordinal_position";
      assert.deepEqual((await repo.pool.query(columnSql)).rows.map((row) => row.column_name), FLEET_EVENT_COLUMNS);
      assert.deepEqual(await repo.eventsSince("old", 0), OLD_EVENT_VIEW);
    } finally {
      await repo.close();
    }
  });
});

// Schema 2 databases with idempotency rows written by the previous release: three stores, old fleet entry shape, state fingerprints.
const SCHEMA_2 = MIGRATIONS.slice(0, 2);
const IDEMPOTENCY_TABLES = ["state_idempotency", "fleet_idempotency", "coordination_idempotency"];
const NEW_IDEMPOTENCY_COLUMNS = ["principal", "payload_digest", "created_at"];
const FLEET_COMMAND = { type: "feature_apply", feature: { id: "F1", integrationBranch: "feature/one", tasks: [{ id: "T1", dependsOn: [] }] } };
const BOARD_COMMAND = { type: "upsert_task", task: { id: "K1", title: "K1", status: "ready", assignees: [] } };
const OLD_STATE_RESPONSE = { revision: 1, old: "state" };
const OLD_FLEET_RESPONSE = { workspace: "old", revision: 1, fleet: { schemaVersion: 1, features: {}, leads: {}, supervisors: {}, jobs: {} }, updatedAt: "then" };
const OLD_BOARD_RESPONSE = { workspace: "old", revision: 1, old: "board" };
const OLD_FLEET_ENTRY = { payloadDigest: payloadDigest("lead", "lead", FLEET_COMMAND), response: OLD_FLEET_RESPONSE };

/** Seed one idempotency row per store with the schema 2 column list; `run(sql, params)` executes on the backend. */
const seedSchema2Rows = async (run, placeholder) => {
  const values = `(${placeholder(1)}, ${placeholder(2)}, ${placeholder(3)})`;
  await run(`INSERT INTO state_idempotency (workspace, idempotency_key, response) VALUES ${values}`, ["old", "sk", JSON.stringify(OLD_STATE_RESPONSE)]);
  await run(`INSERT INTO state_request_fingerprints (workspace, idempotency_key, digest) VALUES ${values}`, ["old", "sk", "old-digest"]);
  await run(`INSERT INTO fleet_idempotency (workspace, idempotency_key, response) VALUES ${values}`, ["old", "lead:lead:fk", JSON.stringify(OLD_FLEET_ENTRY)]);
  await run(`INSERT INTO coordination_idempotency (workspace, idempotency_key, response) VALUES ${values}`, ["old", "bk", JSON.stringify(OLD_BOARD_RESPONSE)]);
};

/** The assertions both backends share once their schema 2 database has been migrated to the latest version. */
const assertUpgradedIdempotency = async ({ state, fleet, board, rows, before }) => {
  for (const table of IDEMPOTENCY_TABLES) {
    const [row] = await rows(`SELECT principal, payload_digest, created_at FROM ${table}`);
    assert.equal(row.principal, null, table);
    assert.equal(row.payload_digest, null, table);
    assert.ok(Number(row.created_at) >= before, `${table} rows are stamped with the migration time, never older`);
  }
  assert.deepEqual(await state.apply("old", 0, "sk", { type: "ignored" }, "/workspace/project"), OLD_STATE_RESPONSE);
  assert.deepEqual(await fleet.apply("old", 0, "fk", "lead", "lead", FLEET_COMMAND), OLD_FLEET_RESPONSE);
  const otherFeature = { ...FLEET_COMMAND, feature: { ...FLEET_COMMAND.feature, id: "F2" } };
  await assert.rejects(() => fleet.apply("old", 0, "fk", "lead", "lead", otherFeature), /idempotency payload mismatch/);
  assert.deepEqual(JSON.parse(JSON.stringify(await board.apply("old", 0, "bk", "human", "writer", BOARD_COMMAND))), OLD_BOARD_RESPONSE);
  assert.equal((await board.apply("old", 0, "new-key", "human", "writer", BOARD_COMMAND)).revision, 1);
  const [stored] = await rows("SELECT principal, payload_digest, created_at FROM coordination_idempotency WHERE idempotency_key = 'new-key'");
  assert.equal(stored.principal, "writer:human");
  assert.match(stored.payload_digest, /^[0-9a-f]{64}$/);
  assert.ok(Number(stored.created_at) >= before);
  const otherTask = { ...BOARD_COMMAND, task: { ...BOARD_COMMAND.task, title: "other" } };
  await assert.rejects(() => board.apply("old", 0, "new-key", "human", "writer", otherTask), /Idempotency key was already used with a different request/);
};

test("sqlite: migration 3 upgrades a schema 2 database with existing idempotency rows and keeps them replayable", async () => {
  const { file, cleanup } = tempDb();
  try {
    const db = openSqliteDatabase(file);
    assert.deepEqual(applySqliteMigrations(db, SCHEMA_2), [1, 2]);
    await seedSchema2Rows(async (sql, params) => db.prepare(sql).run(...params), () => "?");
    for (const table of IDEMPOTENCY_TABLES) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
      assert.deepEqual(columns.filter((name) => NEW_IDEMPOTENCY_COLUMNS.includes(name)), []);
    }
    db.close();
    const before = Date.now() - 1000;
    const repos = { state: new SqliteStateRepository(file), fleet: new SqliteFleetRepository(file), board: new SqliteCoordinationRepository(file) };
    try {
      assert.deepEqual(repos.state.pendingMigrations(), ALL_VERSIONS.slice(2));
      assert.deepEqual(repos.state.migrate(), ALL_VERSIONS.slice(2));
      assert.deepEqual(repos.state.migrate(), []);
      await assertUpgradedIdempotency({ ...repos, before, rows: async (sql) => repos.state.db.prepare(sql).all() });
    } finally {
      Object.values(repos).forEach((repo) => repo.close());
    }
  } finally {
    cleanup();
  }
});

test("postgres: migration 3 upgrades a schema 2 database with existing idempotency rows and keeps them replayable", { skip: !POSTGRES_URL }, async () => {
  await withPostgresDatabase(async (url) => {
    const pool = new pg.Pool({ connectionString: url });
    assert.deepEqual(await applyPostgresMigrations(pool, SCHEMA_2), [1, 2]);
    await seedSchema2Rows((sql, params) => pool.query(sql, params), (index) => `$${index}`);
    await pool.end();
    const before = Date.now() - 1000;
    const repos = { state: new PostgresStateRepository(url), fleet: new PostgresFleetRepository(url), board: new PostgresCoordinationRepository(url) };
    try {
      assert.deepEqual(await repos.state.pendingMigrations(), ALL_VERSIONS.slice(2));
      assert.deepEqual(await repos.state.migrate(), ALL_VERSIONS.slice(2));
      assert.deepEqual(await repos.state.migrate(), []);
      await assertUpgradedIdempotency({ ...repos, before, rows: async (sql) => (await repos.state.pool.query(sql)).rows });
    } finally {
      await Promise.all(Object.values(repos).map((repo) => repo.close()));
    }
  });
});

const SCHEMA_3 = MIGRATIONS.slice(0, 3);
const CURSOR_INDEXES = Object.freeze({ state_events_workspace: "state_events", coordination_events_workspace: "coordination_events" });
const SEEDED_EVENTS = 3;
const STATE_EVENTS_SINCE_SQL = "SELECT id FROM state_events WHERE workspace = ? AND id > ? ORDER BY id ASC LIMIT 100";

test("migration 4 only adds the event cursor indexes", () => {
  const migration = MIGRATIONS.find((candidate) => candidate.version === 4);
  assert.equal(migration.name, "event-cursor-indexes");
  for (const statements of [migration.sqlite, migration.postgres]) {
    assert.equal(statements.length, Object.keys(CURSOR_INDEXES).length);
    assert.ok(statements.every((statement) => statement.startsWith("CREATE INDEX IF NOT EXISTS") && statement.includes("(workspace, id)")));
  }
});

test("sqlite: migration 4 upgrades a schema 3 database, keeps its events and serves the cursor reads from the new indexes", async () => {
  const { file, cleanup } = tempDb();
  try {
    const db = openSqliteDatabase(file);
    assert.deepEqual(applySqliteMigrations(db, SCHEMA_3), [1, 2, 3]);
    for (let revision = 1; revision <= SEEDED_EVENTS; revision += 1) {
      db.prepare("INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES (?, ?, ?, ?, ?)").run("old", revision, `k${revision}`, "{}", "2026-01-01T00:00:00.000Z");
      db.prepare("INSERT INTO coordination_events (workspace, task_id, type, revision, actor, digest, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run("old", "B1", "task_upserted", revision, "human", "d", "2026-01-01T00:00:00.000Z");
    }
    for (const index of Object.keys(CURSOR_INDEXES)) assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(index), undefined);
    db.close();
    const state = new SqliteStateRepository(file);
    const board = new SqliteCoordinationRepository(file);
    try {
      assert.deepEqual(state.pendingMigrations(), [4]);
      assert.deepEqual(state.migrate(), [4]);
      assert.deepEqual(state.migrate(), []);
      for (const [index, table] of Object.entries(CURSOR_INDEXES)) {
        const columns = state.db.prepare(`PRAGMA index_info(${index})`).all().map((column) => column.name);
        assert.deepEqual(columns, ["workspace", "id"], `${table} index`);
      }
      assert.equal((await state.eventsSince("old", 0)).length, SEEDED_EVENTS);
      assert.equal((await board.eventsSince("old", 0)).length, SEEDED_EVENTS);
      const plan = state.db.prepare(`EXPLAIN QUERY PLAN ${STATE_EVENTS_SINCE_SQL}`).all("old", 1).map((row) => row.detail).join(" ");
      assert.match(plan, /state_events_workspace \(workspace=\? AND id>\?\)/);
    } finally {
      state.close();
      board.close();
    }
  } finally {
    cleanup();
  }
});

test("postgres: migration 4 upgrades a schema 3 database, keeps its events and creates the cursor indexes", { skip: !POSTGRES_URL }, async () => {
  await withPostgresDatabase(async (url) => {
    const pool = new pg.Pool({ connectionString: url });
    assert.deepEqual(await applyPostgresMigrations(pool, SCHEMA_3), [1, 2, 3]);
    for (let revision = 1; revision <= SEEDED_EVENTS; revision += 1) {
      await pool.query("INSERT INTO state_events (workspace, revision, idempotency_key, command, recorded_at) VALUES ($1, $2, $3, $4, $5)", ["old", revision, `k${revision}`, "{}", "2026-01-01T00:00:00.000Z"]);
      await pool.query("INSERT INTO coordination_events (workspace, task_id, type, revision, actor, digest, recorded_at) VALUES ($1, $2, $3, $4, $5, $6, $7)", ["old", "B1", "task_upserted", revision, "human", "d", "2026-01-01T00:00:00.000Z"]);
    }
    const indexNames = async () => (await pool.query("SELECT indexname FROM pg_indexes WHERE indexname = ANY($1)", [Object.keys(CURSOR_INDEXES)])).rows.map((row) => row.indexname);
    assert.deepEqual(await indexNames(), []);
    await pool.end();
    const state = new PostgresStateRepository(url);
    const board = new PostgresCoordinationRepository(url);
    try {
      assert.deepEqual(await state.pendingMigrations(), [4]);
      assert.deepEqual(await state.migrate(), [4]);
      assert.deepEqual(await state.migrate(), []);
      const created = (await state.pool.query("SELECT indexname, indexdef FROM pg_indexes WHERE indexname = ANY($1) ORDER BY indexname", [Object.keys(CURSOR_INDEXES)])).rows;
      assert.deepEqual(created.map((row) => row.indexname), Object.keys(CURSOR_INDEXES).sort());
      assert.ok(created.every((row) => row.indexdef.includes("(workspace, id)")));
      assert.equal((await state.eventsSince("old", 0)).length, SEEDED_EVENTS);
      assert.equal((await board.eventsSince("old", 0)).length, SEEDED_EVENTS);
    } finally {
      await Promise.all([state.close(), board.close()]);
    }
  });
});

test("postgres: a migration that cannot get its locks fails fast with a clear message, changes nothing and succeeds once the lock is gone", { skip: !POSTGRES_URL }, async () => {
  await withPostgresDatabase(async (url) => {
    const pool = new pg.Pool({ connectionString: url });
    const blocker = new pg.Client({ connectionString: url });
    try {
      assert.equal(MIGRATION_LOCK_TIMEOUT_MS, 10000);
      assert.deepEqual(await applyPostgresMigrations(pool, [MIGRATIONS[0]]), [1]);
      await blocker.connect();
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE state_idempotency IN ACCESS SHARE MODE");
      const started = Date.now();
      await assert.rejects(
        () => applyPostgresMigrations(pool, MIGRATIONS, { lockTimeoutMs: 300 }),
        (error) => /could not take its database locks within 0\.3 s .* nothing was changed/.test(error.message) && error.cause.code === "55P03",
      );
      assert.ok(Date.now() - started < 5000, "failed fast instead of queueing");
      assert.deepEqual((await pool.query("SELECT version::int AS version FROM schema_migrations ORDER BY version")).rows.map((row) => row.version), [1], "rolled back");
      await blocker.query("ROLLBACK");
      assert.deepEqual(await applyPostgresMigrations(pool, MIGRATIONS, { lockTimeoutMs: 300 }), ALL_VERSIONS.slice(1));
    } finally {
      await blocker.end();
      await pool.end();
    }
  });
});
