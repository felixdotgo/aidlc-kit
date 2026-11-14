import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { MIGRATIONS } from "../src/store/migrations.mjs";
import { pendingMigrations } from "../src/store/migration-runner.mjs";
import {
  COORDINATION_POSTGRES_DDL,
  COORDINATION_SQLITE_DDL,
  FLEET_POSTGRES_DDL,
  FLEET_SQLITE_DDL,
  STATE_POSTGRES_DDL,
  STATE_SQLITE_DDL,
} from "../src/store/schema.mjs";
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
  assert.deepEqual(pendingMigrations([]).map((migration) => migration.version), [1]);
  assert.deepEqual(pendingMigrations([1]), []);
});

test("a repository does not create its schema implicitly", async () => {
  const repo = new SqliteStateRepository(":memory:");
  try {
    assert.deepEqual(repo.pendingMigrations(), [1]);
    await assert.rejects(() => repo.get("w"), /no such table/);
  } finally {
    repo.close();
  }
});

test("sqlite migrate creates the schema, records the version and is idempotent", async () => {
  const repo = new SqliteStateRepository(":memory:");
  try {
    assert.deepEqual(repo.migrate(), [1]);
    assert.deepEqual(repo.migrate(), []);
    assert.deepEqual(repo.pendingMigrations(), []);
    const rows = repo.db.prepare("SELECT version, name, applied_at FROM schema_migrations").all();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].version, rows[0].name], [1, "initial-schema"]);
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
      assert.deepEqual(repo.pendingMigrations(), [1]);
      assert.deepEqual(repo.migrate(), [1]);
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
    assert.deepEqual(applied, [[1], []]);
    assert.equal(left.db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get().n, 1);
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
    assert.deepEqual(JSON.parse(runCli(env)), { applied: [1] });
    assert.deepEqual(JSON.parse(runCli(env)), { applied: [] });
  } finally {
    cleanup();
  }
});

test("MCP_STATE_MIGRATE_ON_START=0 refuses a database that is behind and starts once it is migrated", async () => {
  const { file, cleanup } = tempDb();
  const env = { MCP_STATE_DATABASE: "sqlite", MCP_STATE_SQLITE_PATH: file, MCP_STATE_HOST: "127.0.0.1", MCP_STATE_PORT: "0", MCP_STATE_MIGRATE_ON_START: "0" };
  try {
    const failed = await runMainToExit(env);
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /database schema is behind \(pending migrations: 1\); run `npm run migrate`/);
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
    assert.match(service.stderr(), /"event":"migrations_applied","versions":\[1\]/);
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
      assert.deepEqual(await repos[0].pendingMigrations(), [1]);
      const results = await Promise.all(repos.map((repo) => repo.migrate()));
      assert.equal(results.filter((applied) => applied.length === 1).length, 1);
      assert.deepEqual(await repos[0].pendingMigrations(), []);
      assert.equal(Number((await repos[0].pool.query("SELECT COUNT(*) AS n FROM schema_migrations")).rows[0].n), 1);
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
      assert.deepEqual(await repo.pendingMigrations(), [1]);
      assert.deepEqual(await repo.migrate(), [1]);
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
