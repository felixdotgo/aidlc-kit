import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteCoordinationRepository } from "../src/coordination.mjs";
import { SqliteFleetRepository } from "../src/fleet.mjs";
import { SqliteStateRepository } from "../src/repository.mjs";
import { openSqliteDatabase } from "../src/store/db-helpers.mjs";
import { migrated } from "./migrated.mjs";

const READ_DEADLINE_MS = 1500;
const WORKSPACE = "w";
const withinDeadline = (promise) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("read blocked behind the write lock")), READ_DEADLINE_MS))]);

/** Open a database file, seed `seed(repo)` while nothing else is connected, then hold a write lock from another connection. */
const withWriterHoldingLock = async (create, seed, check) => {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-read-"));
  const file = join(dir, "state.db");
  const repo = await migrated(create(file));
  const writer = openSqliteDatabase(file);
  try {
    await seed(repo);
    writer.exec("BEGIN IMMEDIATE");
    await check(repo);
  } finally {
    try {
      writer.exec("ROLLBACK");
    } catch {}
    writer.close();
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

test("state reads complete while another connection holds the SQLite write lock", async () => {
  await withWriterHoldingLock(
    (file) => new SqliteStateRepository(file),
    (repo) => repo.get(WORKSPACE),
    async (repo) => {
      assert.equal((await withinDeadline(repo.get(WORKSPACE))).revision, 0);
      assert.deepEqual(await withinDeadline(repo.eventsSince(WORKSPACE, 0)), []);
      assert.deepEqual(await withinDeadline(repo.gateInbox(WORKSPACE)), []);
      assert.equal(await withinDeadline(repo.gateCheckpoint(WORKSPACE, "T1")), null);
    },
  );
});

test("board reads complete while another connection holds the SQLite write lock", async () => {
  await withWriterHoldingLock(
    (file) => new SqliteCoordinationRepository(file),
    (repo) => repo.get(WORKSPACE),
    async (repo) => {
      assert.equal((await withinDeadline(repo.get(WORKSPACE))).revision, 0);
      assert.deepEqual(await withinDeadline(repo.eventsSince(WORKSPACE, 0)), []);
      await assert.rejects(withinDeadline(repo.thread(WORKSPACE, "nope")), /not found/i);
    },
  );
});

test("fleet reads complete while another connection holds the SQLite write lock", async () => {
  await withWriterHoldingLock(
    (file) => new SqliteFleetRepository(file),
    (repo) => repo.get(WORKSPACE),
    async (repo) => {
      assert.equal((await withinDeadline(repo.get(WORKSPACE))).revision, 0);
      assert.equal(await withinDeadline(repo.getGitOperation({ workspace: WORKSPACE, operationId: "op1" })), null);
    },
  );
});

test("a read of a workspace that does not exist yet creates no row and returns the empty workspace", async () => {
  const repo = await migrated(new SqliteStateRepository(":memory:"));
  try {
    const first = await repo.get("fresh");
    assert.deepEqual([first.workspace, first.revision, first.state.tasks], ["fresh", 0, {}]);
    assert.equal(repo.db.prepare("SELECT COUNT(*) AS n FROM state_workspaces WHERE workspace = ?").get("fresh").n, 0);
    assert.deepEqual(await repo.eventsSince("fresh", 0), []);
    assert.deepEqual(await repo.gateInbox("fresh"), []);
    assert.equal(await repo.gateCheckpoint("fresh", "T1"), null);
    assert.equal(repo.db.prepare("SELECT COUNT(*) AS n FROM state_workspaces").get().n, 0);
    assert.equal(repo.db.inTransaction, false);
  } finally {
    repo.close();
  }
});
