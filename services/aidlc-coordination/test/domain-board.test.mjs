import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { CoordinationConflict, applyBoardCommand, boardEventDigest, boardResponse, emptyBoard, isBoardPreconditionValid } from "../src/domain/board.mjs";
import { PostgresCoordinationRepository, SqliteCoordinationRepository } from "../src/coordination.mjs";
import { migrated } from "./migrated.mjs";

const NOW = Date.parse("2026-02-03T04:05:06.000Z");
const upsert = { type: "upsert_task", task: { id: "K1", title: "Coordinate", status: "ready", assignees: ["agent-a"] } };

test("applyBoardCommand upserts a task without touching its input and stamps injected time", () => {
  const board = emptyBoard();
  const result = applyBoardCommand(board, upsert, "human-a", "writer", NOW);
  assert.deepEqual(board, emptyBoard());
  assert.equal(result.taskId, "K1");
  assert.equal(result.type, "task");
  assert.equal(result.at, "2026-02-03T04:05:06.000Z");
  const task = result.board.tasks.K1;
  assert.equal(task.revision, 1);
  assert.equal(task.createdAt, result.at);
  assert.equal(task.priority, "normal");
  assert.deepEqual(task.assignees, ["agent-a"]);
  assert.deepEqual(boardResponse("w", 1, result.board, result.at), { workspace: "w", revision: 1, board: { tasks: [task] }, updatedAt: result.at });
  assert.equal(boardEventDigest(result.type, result.taskId, 1), "task:K1:1");
});

test("applyBoardCommand rejects a stale task revision with the supplied snapshot and non-writers", () => {
  const first = applyBoardCommand(emptyBoard(), upsert, "human-a", "writer", NOW);
  const current = { workspace: "w", revision: 1, board: first.board, updatedAt: first.at };
  const stale = { type: "upsert_task", task: { ...upsert.task, revision: 9 } };
  assert.throws(
    () => applyBoardCommand(first.board, stale, "human-a", "writer", NOW, current),
    (error) => error instanceof CoordinationConflict && error.current === current,
  );
  assert.throws(() => applyBoardCommand(first.board, upsert, "agent-a", "commenter", NOW, current), /board write is not permitted or invalid/);
  assert.throws(() => applyBoardCommand(first.board, { type: "unknown" }, "human-a", "writer", NOW), /unsupported coordination command/);
});

test("applyBoardCommand appends comments, flags mentions, refuses credentials and manages claims by injected time", () => {
  const base = applyBoardCommand(emptyBoard(), upsert, "human-a", "writer", NOW).board;
  const comment = { type: "add_comment", taskId: "K1", authorType: "agent", intent: "status", mentions: ["human-a"], body: "Starting." };
  const commented = applyBoardCommand(base, comment, "agent-a", "commenter", NOW);
  assert.equal(commented.type, "mention");
  assert.equal(commented.board.comments.K1[0].id, 1);
  assert.equal(applyBoardCommand(commented.board, { ...comment, mentions: [] }, "agent-a", "commenter", NOW).type, "comment");
  assert.throws(() => applyBoardCommand(base, { ...comment, body: "Bearer abc" }, "agent-a", "commenter", NOW), /must not contain credentials/);
  const claim = { type: "claim", taskId: "K1", leaseMs: 60000 };
  const claimed = applyBoardCommand(base, claim, "agent-a", "writer", NOW);
  assert.equal(claimed.board.tasks.K1.claim.expiresAt, "2026-02-03T04:06:06.000Z");
  assert.throws(() => applyBoardCommand(claimed.board, claim, "agent-b", "writer", NOW + 1000), /held by another actor/);
  const afterExpiry = applyBoardCommand(claimed.board, claim, "agent-b", "writer", NOW + 61000);
  assert.equal(afterExpiry.board.tasks.K1.claim.actor, "agent-b");
  assert.equal(afterExpiry.board.tasks.K1.revision, 3);
});

test("isBoardPreconditionValid checks key, actor and role", () => {
  assert.equal(isBoardPreconditionValid(0, "k", "a", "writer"), true);
  assert.equal(isBoardPreconditionValid(0, " ", "a", "writer"), false);
  assert.equal(isBoardPreconditionValid(0, "k", "a", "root"), false);
  assert.equal(isBoardPreconditionValid(1.5, "k", "a", "writer"), false);
  assert.equal(isBoardPreconditionValid(-1, "k", "a", "writer"), false);
  assert.equal(isBoardPreconditionValid("1", "k", "a", "writer"), false);
});

const SEQUENCE = [
  (rev) => ["board-1", "human-a", "writer", upsert, rev],
  (rev) => [
    "comment-1",
    "agent-a",
    "commenter",
    { type: "add_comment", taskId: "K1", authorType: "agent", intent: "status", mentions: ["human-a"], body: "Hi." },
    rev,
  ],
  (rev) => ["claim-1", "agent-a", "writer", { type: "claim", taskId: "K1", leaseMs: 60000 }, rev],
];
const normalise = (value) => JSON.parse(JSON.stringify(value, (key, item) => (["createdAt", "updatedAt", "expiresAt"].includes(key) ? "<time>" : item)));

const runSequence = async (repository, workspace) => {
  const outputs = [];
  let revision = 0;
  for (const step of SEQUENCE) {
    const [key, actor, role, command] = step(revision);
    const response = await repository.apply(workspace, revision, key, actor, role, command);
    revision = response.revision;
    outputs.push(response);
  }
  outputs.push(await repository.thread(workspace, "K1"));
  outputs.push(await repository.eventsSince(workspace, 0));
  return outputs;
};

test("the SQLite adapter returns exactly what the pure board function computes", async () => {
  const repository = await migrated(new SqliteCoordinationRepository(":memory:"));
  try {
    const outputs = await runSequence(repository, "team");
    let board = emptyBoard();
    SEQUENCE.forEach((step, index) => {
      const [, actor, role, command] = step(index);
      board = applyBoardCommand(board, command, actor, role, Date.now()).board;
      assert.deepEqual(normalise(outputs[index].board), normalise({ tasks: Object.values(board.tasks) }));
    });
    assert.deepEqual(normalise(outputs[3].comments), normalise(board.comments.K1));
    assert.deepEqual(
      outputs[4].map((event) => event.digest),
      ["task:K1:1", "mention:K1:2", "claim:K1:3"],
    );
  } finally {
    repository.close();
  }
});

test("the PostgreSQL adapter matches the SQLite adapter for the same command sequence", { skip: !process.env.TEST_POSTGRES_URL }, async () => {
  const sqlite = await migrated(new SqliteCoordinationRepository(":memory:"));
  const postgres = await migrated(new PostgresCoordinationRepository(process.env.TEST_POSTGRES_URL));
  const workspace = `test-${randomUUID()}`;
  try {
    const fromSqlite = await runSequence(sqlite, workspace);
    const fromPostgres = await runSequence(postgres, workspace);
    assert.deepEqual(normalise(fromPostgres.slice(0, 3)), normalise(fromSqlite.slice(0, 3)));
    assert.deepEqual(normalise(fromPostgres[3]), normalise(fromSqlite[3]));
    assert.deepEqual(
      fromPostgres[4].map(({ type, taskId, digest, revision }) => ({ type, taskId, digest, revision })),
      fromSqlite[4].map(({ type, taskId, digest, revision }) => ({ type, taskId, digest, revision })),
    );
    await assert.rejects(() => postgres.apply(workspace, 0, "stale", "human-a", "writer", upsert), CoordinationConflict);
  } finally {
    sqlite.close();
    await postgres.close();
  }
});
