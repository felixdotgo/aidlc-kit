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
import { applyPostgresMigrations, applySqliteMigrations, pendingMigrations } from "../src/store/migration-runner.mjs";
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
  assert.deepEqual(pendingMigrations([]).map((migration) => migration.version), [1, 2]);
  assert.deepEqual(pendingMigrations([1]).map((migration) => migration.version), [2]);
  assert.deepEqual(pendingMigrations([1, 2]), []);
});

test("a repository does not create its schema implicitly", async () => {
  const repo = new SqliteStateRepository(":memory:");
  try {
    assert.deepEqual(repo.pendingMigrations(), [1, 2]);
    await assert.rejects(() => repo.get("w"), /no such table/);
  } finally {
    repo.close();
  }
});

test("sqlite migrate creates the schema, records the version and is idempotent", async () => {
  const repo = new SqliteStateRepository(":memory:");
  try {
    assert.deepEqual(repo.migrate(), [1, 2]);
    assert.deepEqual(repo.migrate(), []);
    assert.deepEqual(repo.pendingMigrations(), []);
    const rows = repo.db.prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version").all();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => [row.version, row.name]), [[1, "initial-schema"], [2, "audit-trail"]]);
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
      assert.deepEqual(repo.pendingMigrations(), [1, 2]);
      assert.deepEqual(repo.migrate(), [1, 2]);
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
    assert.deepEqual(applied, [[1, 2], []]);
    assert.equal(left.db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n, 2);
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
    assert.deepEqual(JSON.parse(runCli(env)), { applied: [1, 2] });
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
    assert.deepEqual(JSON.parse(stdout), { applied: [1, 2] });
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
    assert.match(failed.stderr, /database schema is behind \(pending migrations: 1, 2\); run `npm run migrate`/);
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
    assert.match(service.stderr(), /"event":"migrations_applied","versions":\[1,2\]/);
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
      assert.deepEqual(await repos[0].pendingMigrations(), [1, 2]);
      const results = await Promise.all(repos.map((repo) => repo.migrate()));
      assert.equal(results.filter((applied) => applied.length === 2).length, 1);
      assert.deepEqual(await repos[0].pendingMigrations(), []);
      assert.equal(Number((await repos[0].pool.query("SELECT COUNT(*) AS n FROM schema_migrations")).rows[0].n), 2);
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
      assert.deepEqual(await repo.pendingMigrations(), [1, 2]);
      assert.deepEqual(await repo.migrate(), [1, 2]);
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
      assert.deepEqual(repo.pendingMigrations(), [2]);
      assert.deepEqual(repo.migrate(), [2]);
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
      assert.deepEqual(await repo.pendingMigrations(), [2]);
      assert.deepEqual(await repo.migrate(), [2]);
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
