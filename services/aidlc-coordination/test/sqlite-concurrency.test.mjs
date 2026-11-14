import assert from "node:assert/strict";
import test from "node:test";
import { CoordinationConflict, SqliteCoordinationRepository } from "../src/coordination.mjs";
import { SqliteFleetRepository } from "../src/fleet.mjs";
import { RevisionConflict, SqliteStateRepository } from "../src/repository.mjs";
import { createSqliteTransactionRunner } from "../src/store/sqlite-transaction.mjs";
import Database from "better-sqlite3";
import { migrated } from "./migrated.mjs";

const ROOT = "/workspace/project";
const WORKERS = 8;
const STEPS = 5;
const CONTENDERS = 30;
const task = (id) => ({
  id,
  title: `Task ${id}`,
  type: "infra",
  phase: "clarify",
  gate: "G0_confirm",
  status: "active",
  language: "en",
  risk: "normal",
  areas: ["root"],
  branch: "-",
  artifacts: {
    intent: `.agents/data/tasks/${id}/intent.md`,
    design: `.agents/data/tasks/${id}/design.md`,
    workplan: `.agents/data/tasks/${id}/workplan.md`,
  },
  decisions: [],
  tasks: [],
  evidence: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Optimistic writer: read the revision, apply, retry on a revision conflict; returns the committed revisions it produced. */
const writer = async (read, write, conflictType, label) => {
  const revisions = [];
  for (let step = 0; step < STEPS; step += 1) {
    for (;;) {
      const revision = await read();
      try {
        revisions.push(await write(revision, `${label}-${step}`));
        break;
      } catch (error) {
        if (!(error instanceof conflictType)) throw error;
      }
    }
  }
  return revisions;
};

test("concurrent state mutations on one SQLite repository lose no update and never nest transactions", async () => {
  const repo = await migrated(new SqliteStateRepository(":memory:"));
  try {
    const results = await Promise.all(
      Array.from({ length: WORKERS }, (_, index) =>
        writer(
          async () => (await repo.get("w")).revision,
          async (revision, label) => (await repo.apply("w", revision, label, { type: "upsertTask", taskId: label, task: task(label) }, ROOT)).revision,
          RevisionConflict,
          `w${index}`,
        ),
      ),
    );
    const total = WORKERS * STEPS;
    const committed = results.flat().sort((a, b) => a - b);
    assert.deepEqual(committed, Array.from({ length: total }, (_, index) => index + 1));
    const view = await repo.get("w");
    assert.equal(view.revision, total);
    assert.equal(Object.keys(view.state.tasks).length, total);
    const events = await repo.eventsSince("w", 0);
    assert.equal(events.length, total);
    assert.deepEqual(events.map((event) => event.revision), committed);
  } finally {
    repo.close();
  }
});

test("contenders for one revision: exactly one wins, the rest see a clean conflict, replays stay intact", async () => {
  const repo = await migrated(new SqliteStateRepository(":memory:"));
  try {
    const outcomes = await Promise.allSettled(
      Array.from({ length: CONTENDERS }, (_, index) => {
        const id = `T${index}`;
        return repo.apply("w", 0, `key-${index}`, { type: "upsertTask", taskId: id, task: task(id) }, ROOT);
      }),
    );
    const wins = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const losses = outcomes.filter((outcome) => outcome.status === "rejected");
    assert.equal(wins.length, 1);
    assert.equal(losses.length, CONTENDERS - 1);
    assert.ok(losses.every((outcome) => outcome.reason instanceof RevisionConflict), losses.map((outcome) => outcome.reason.message).join("; "));
    const winnerIndex = outcomes.findIndex((outcome) => outcome.status === "fulfilled");
    const replays = await Promise.all(
      Array.from({ length: 10 }, () => repo.apply("w", 0, `key-${winnerIndex}`, { type: "upsertTask", taskId: "ignored", task: task("ignored") }, ROOT)),
    );
    assert.ok(replays.every((replay) => JSON.stringify(replay) === JSON.stringify(wins[0].value)));
    assert.equal((await repo.get("w")).revision, 1);
  } finally {
    repo.close();
  }
});

test("concurrent board mutations and reads on one SQLite repository stay serialisable", async () => {
  const repo = await migrated(new SqliteCoordinationRepository(":memory:"));
  try {
    const reads = Array.from({ length: 20 }, () => repo.get("b"));
    const results = await Promise.all(
      Array.from({ length: WORKERS }, (_, index) =>
        writer(
          async () => (await repo.get("b")).revision,
          async (revision, label) =>
            (await repo.apply("b", revision, label, "human", "writer", { type: "upsert_task", task: { id: label, title: label, status: "ready" } })).revision,
          CoordinationConflict,
          `b${index}`,
        ),
      ),
    );
    const total = WORKERS * STEPS;
    assert.deepEqual(results.flat().sort((a, b) => a - b), Array.from({ length: total }, (_, index) => index + 1));
    for (const read of await Promise.all(reads)) assert.ok(read.revision >= 0 && read.revision <= total);
    const view = await repo.get("b");
    assert.equal(view.board.tasks.length, total);
    const feed = await repo.eventsSince("b", 0);
    assert.deepEqual(feed.map((event) => event.revision), Array.from({ length: total }, (_, index) => index + 1));
    assert.equal(view.cursor, feed.at(-1).cursor);
  } finally {
    repo.close();
  }
});

test("fleet mutations racing on one SQLite repository: one lead claim wins", async () => {
  const repo = await migrated(new SqliteFleetRepository(":memory:"));
  try {
    const outcomes = await Promise.allSettled(
      Array.from({ length: CONTENDERS }, (_, index) => {
        const claim = { type: "run_claim", taskId: "T1", leaseMs: 60000 };
        return repo.apply("f", 0, `claim-${index}`, `lead-${index}`, "lead", claim);
      }),
    );
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    assert.ok(outcomes.filter((outcome) => outcome.status === "rejected").every((outcome) => /fleet revision conflict/.test(outcome.reason.message)));
    assert.equal((await repo.get("f")).revision, 1);
  } finally {
    repo.close();
  }
});

test("a transaction held open across an await excludes every other request on the connection", async () => {
  const repo = await migrated(new SqliteStateRepository(":memory:"));
  try {
    const order = [];
    const slow = repo.withTransaction(async (tx) => {
      order.push("slow:start");
      await tx.ensureWorkspace("w", { state: { tasks: {} }, index: {}, updatedAt: "t" });
      await delay(60);
      order.push("slow:end");
    });
    const quick = repo.get("w").then(() => order.push("quick:done"));
    await Promise.all([slow, quick]);
    assert.deepEqual(order, ["slow:start", "slow:end", "quick:done"]);
  } finally {
    repo.close();
  }
});

test("the runner rolls back a failed transaction and keeps serving the queue", async () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE t (v INTEGER)");
  const run = createSqliteTransactionRunner(db, (connection) => connection);
  try {
    const failing = run(async (connection) => {
      connection.prepare("INSERT INTO t VALUES (1)").run();
      await delay(5);
      throw new Error("boom");
    });
    const next = run(async (connection) => connection.prepare("SELECT COUNT(*) AS n FROM t").get().n);
    await assert.rejects(failing, /boom/);
    assert.equal(await next, 0);
    assert.equal(await run(async (connection) => connection.inTransaction), true);
    assert.equal(db.inTransaction, false);
  } finally {
    db.close();
  }
});
