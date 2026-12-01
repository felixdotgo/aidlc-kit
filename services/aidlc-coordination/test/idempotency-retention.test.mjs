import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CoordinationConflict, PostgresCoordinationRepository, SqliteCoordinationRepository } from "../src/coordination.mjs";
import { PostgresFleetRepository, SqliteFleetRepository } from "../src/fleet.mjs";
import { PostgresStateRepository, SqliteStateRepository } from "../src/repository.mjs";
import { loadConfig } from "../src/config.mjs";
import { IDEMPOTENCY_PURGE_INTERVAL_MS, retentionCutoff } from "../src/domain/idempotency.mjs";
import { migrated } from "./migrated.mjs";

const POSTGRES_URL = process.env.TEST_POSTGRES_URL;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROOT = "/workspace/project";
const TABLES = { state: "state_idempotency", fleet: "fleet_idempotency", board: "coordination_idempotency" };
const task = (id) => ({ type: "upsert_task", task: { id, title: id, status: "ready", assignees: [] } });
const feature = (id) => ({ type: "feature_apply", feature: { id, integrationBranch: `feature/${id}`, tasks: [{ id: `X-${id}`, dependsOn: [] }] } });
const stateTask = (id) => ({
  type: "upsertTask",
  taskId: id,
  task: {
    id,
    title: id,
    type: "infra",
    phase: "clarify",
    gate: "G0_confirm",
    status: "blocked_on_user",
    language: "en",
    risk: "normal",
    areas: ["root"],
    branch: "-",
    artifacts: { intent: `.agents/data/tasks/${id}/intent.md`, design: `.agents/data/tasks/${id}/design.md`, workplan: `.agents/data/tasks/${id}/workplan.md` },
    decisions: [],
    tasks: [],
    evidence: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
});

/** One harness per backend: three repositories on one database with the given retention options, plus raw SQL for aging and counting rows. */
const BACKENDS = [
  {
    name: "sqlite",
    async open(options) {
      const dir = mkdtempSync(join(tmpdir(), "aidlc-retention-"));
      const file = join(dir, "state.db");
      const repos = {
        state: await migrated(new SqliteStateRepository(file, options)),
        fleet: await migrated(new SqliteFleetRepository(file, options)),
        board: await migrated(new SqliteCoordinationRepository(file, options)),
      };
      return {
        ...repos,
        workspace: `ret-${randomUUID()}`,
        exec: async (sql) => repos.state.db.exec(sql),
        count: async (table) => Number(repos.state.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n),
        async close() {
          Object.values(repos).forEach((repo) => repo.close());
          rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
];
if (POSTGRES_URL) {
  BACKENDS.push({
    name: "postgres",
    async open(options) {
      const repos = {
        state: await migrated(new PostgresStateRepository(POSTGRES_URL, options)),
        fleet: await migrated(new PostgresFleetRepository(POSTGRES_URL, options)),
        board: await migrated(new PostgresCoordinationRepository(POSTGRES_URL, options)),
      };
      const workspace = `ret-${randomUUID()}`;
      return {
        ...repos,
        workspace,
        exec: async (sql) => repos.state.pool.query(sql),
        count: async (table) => Number((await repos.state.pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace = $1`, [workspace])).rows[0].n),
        async close() {
          for (const table of [...Object.values(TABLES), "state_request_fingerprints"]) await repos.state.pool.query(`DELETE FROM ${table} WHERE workspace = $1`, [workspace]);
          for (const table of ["state_events", "state_workspaces", "fleet_events", "fleet_workspaces", "coordination_events", "coordination_workspaces"]) {
            await repos.state.pool.query(`DELETE FROM ${table} WHERE workspace = $1`, [workspace]);
          }
          await Promise.all(Object.values(repos).map((repo) => repo.close()));
        },
      };
    },
  });
}

const scenario = (name, options, run) => {
  for (const backend of BACKENDS) {
    test(`[${backend.name}] ${name}`, async () => {
      const clock = { now: Date.now() };
      const harness = await backend.open({ ...options, now: () => clock.now });
      try {
        await run({ ...harness, clock });
      } finally {
        await harness.close();
      }
    });
  }
};

/** Make every idempotency row of the table older than the default TTL. */
const ageRows = (harness, table, days = 8) => harness.exec(`UPDATE ${table} SET created_at = created_at - ${days * DAY_MS}`);

scenario("board: rows older than the TTL are removed by a later write, once per interval, and younger rows stay", {}, async (h) => {
  await h.board.apply(h.workspace, 0, "k1", "human", "writer", task("K1"));
  await h.board.apply(h.workspace, 1, "k2", "human", "writer", task("K2"));
  assert.equal(await h.count(TABLES.board), 2);
  await ageRows(h, TABLES.board);
  await h.board.apply(h.workspace, 2, "k3", "human", "writer", task("K3"));
  assert.equal(await h.count(TABLES.board), 3, "the first purge ran before the rows were aged; within the interval no second purge runs");
  h.clock.now += IDEMPOTENCY_PURGE_INTERVAL_MS + 1;
  await h.board.apply(h.workspace, 3, "k4", "human", "writer", task("K4"));
  assert.equal(await h.count(TABLES.board), 2, "k1 and k2 are gone; k3 and k4 are younger than the TTL");
  assert.equal((await h.board.get(h.workspace)).revision, 4);
});

scenario("state, fleet and board each purge their own expired rows, and state also drops the legacy fingerprint", {}, async (h) => {
  await h.state.apply(h.workspace, 0, "s1", stateTask("T1"), ROOT, undefined, undefined, "lead");
  await h.fleet.apply(h.workspace, 0, "f1", "lead", "lead", feature("F1"));
  await h.board.apply(h.workspace, 0, "b1", "human", "writer", task("K1"));
  for (const table of Object.values(TABLES)) await ageRows(h, table);
  await h.exec(`INSERT INTO state_request_fingerprints (workspace, idempotency_key, digest) VALUES ('${h.workspace}', 's-old', 'd')`);
  await h.exec(`INSERT INTO state_idempotency (workspace, idempotency_key, response, created_at) VALUES ('${h.workspace}', 's-old', '{}', 1)`);
  h.clock.now += IDEMPOTENCY_PURGE_INTERVAL_MS + 1;
  await h.state.apply(h.workspace, 1, "s2", stateTask("T2"), ROOT, undefined, undefined, "lead");
  await h.fleet.apply(h.workspace, 1, "f2", "lead", "lead", feature("F2"));
  await h.board.apply(h.workspace, 1, "b2", "human", "writer", task("K2"));
  for (const table of Object.values(TABLES)) assert.equal(await h.count(table), 1, table);
  assert.equal(await h.count("state_request_fingerprints"), 0);
});

scenario("a key that was cleaned up is applied as a new request, still guarded by the revision", {}, async (h) => {
  const first = await h.board.apply(h.workspace, 0, "old-key", "human", "writer", task("K1"));
  assert.equal(first.revision, 1);
  await ageRows(h, TABLES.board);
  h.clock.now += IDEMPOTENCY_PURGE_INTERVAL_MS + 1;
  await h.board.apply(h.workspace, 1, "other", "human", "writer", task("K2"));
  assert.equal(await h.count(TABLES.board), 1, "old-key was removed");
  await assert.rejects(() => h.board.apply(h.workspace, 0, "old-key", "human", "writer", task("K1")), CoordinationConflict);
  assert.equal((await h.board.get(h.workspace)).revision, 2, "the replay of a removed key did not apply twice");
  const again = await h.board.apply(h.workspace, 2, "old-key", "human", "writer", task("K9"));
  assert.equal(again.revision, 3);
});

scenario("MCP_IDEMPOTENCY_TTL_DAYS=0 keeps every row", { idempotencyTtlDays: 0 }, async (h) => {
  await h.board.apply(h.workspace, 0, "k1", "human", "writer", task("K1"));
  await ageRows(h, TABLES.board, 400);
  h.clock.now += IDEMPOTENCY_PURGE_INTERVAL_MS + 1;
  await h.board.apply(h.workspace, 1, "k2", "human", "writer", task("K2"));
  assert.equal(await h.count(TABLES.board), 2);
});

scenario("a shorter TTL removes younger rows", { idempotencyTtlDays: 1 }, async (h) => {
  await h.board.apply(h.workspace, 0, "k1", "human", "writer", task("K1"));
  await ageRows(h, TABLES.board, 2);
  h.clock.now += IDEMPOTENCY_PURGE_INTERVAL_MS + 1;
  await h.board.apply(h.workspace, 1, "k2", "human", "writer", task("K2"));
  assert.equal(await h.count(TABLES.board), 1);
});

scenario("reads never purge", {}, async (h) => {
  await h.board.apply(h.workspace, 0, "k1", "human", "writer", task("K1"));
  await ageRows(h, TABLES.board);
  h.clock.now += IDEMPOTENCY_PURGE_INTERVAL_MS + 1;
  await h.board.get(h.workspace);
  await h.board.eventsSince(h.workspace, 0);
  await h.fleet.get(h.workspace);
  await h.state.get(h.workspace);
  assert.equal(await h.count(TABLES.board), 1);
});

scenario("a purge that rolls back with its write is retried by the next write", {}, async (h) => {
  await h.board.apply(h.workspace, 0, "k1", "human", "writer", task("K1"));
  await ageRows(h, TABLES.board);
  h.clock.now += IDEMPOTENCY_PURGE_INTERVAL_MS + 1;
  await assert.rejects(() => h.board.apply(h.workspace, 0, "bad", "human", "writer", task("K2")), CoordinationConflict);
  assert.equal(await h.count(TABLES.board), 1, "the failed write rolled its purge back");
  await h.board.apply(h.workspace, 1, "k3", "human", "writer", task("K3"));
  assert.equal(await h.count(TABLES.board), 1, "k1 was purged by the next write; k3 is the only row left");
});

scenario("purgeIdempotent removes at most the batch size, oldest first, and reports the count", {}, async (h) => {
  for (let index = 0; index < 5; index += 1) await h.board.apply(h.workspace, index, `k${index}`, "human", "writer", task(`K${index}`));
  await ageRows(h, TABLES.board);
  const cutoff = Math.floor(retentionCutoff(Date.now(), 7));
  assert.equal(await h.board.withTransaction((tx) => tx.purgeIdempotent(cutoff, 2)), 2);
  assert.equal(await h.count(TABLES.board), 3);
  assert.equal(await h.board.withTransaction((tx) => tx.purgeIdempotent(cutoff, 10)), 3);
  assert.equal(await h.count(TABLES.board), 0);
});

test("MCP_IDEMPOTENCY_TTL_DAYS defaults to 7, accepts 0 and rejects anything but an integer in range", () => {
  const base = { MCP_STATE_DATABASE: "sqlite" };
  assert.equal(loadConfig(base).idempotencyTtlDays, 7);
  assert.equal(loadConfig({ ...base, MCP_IDEMPOTENCY_TTL_DAYS: "0" }).idempotencyTtlDays, 0);
  assert.equal(loadConfig({ ...base, MCP_IDEMPOTENCY_TTL_DAYS: "30" }).idempotencyTtlDays, 30);
  assert.equal(loadConfig({ ...base, MCP_IDEMPOTENCY_TTL_DAYS: "" }).idempotencyTtlDays, 7);
  for (const bad of ["abc", "-1", "1.5", "7d", " 7", "3651", "1e2"]) {
    assert.throws(() => loadConfig({ ...base, MCP_IDEMPOTENCY_TTL_DAYS: bad }), /MCP_IDEMPOTENCY_TTL_DAYS must be an integer between 0 and 3650/, bad);
  }
});
