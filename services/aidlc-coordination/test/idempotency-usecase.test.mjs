import assert from "node:assert/strict";
import test from "node:test";
import { applyBoard } from "../src/usecases/board.mjs";

/** A board transaction double that records the order of the calls that matter. */
const recordingTx = () => {
  const calls = [];
  const board = { revision: 0, board: { tasks: {}, comments: {} }, updatedAt: "2026-01-01T00:00:00.000Z" };
  const target = {
    ensureBoard: async () => {},
    lockBoard: async () => board,
    getIdempotent: async () => undefined,
    now: async () => 0,
    saveBoard: async () => {},
    appendEvent: async () => {},
    putIdempotent: async () => {},
  };
  const tx = new Proxy(target, {
    get:
      (source, name) =>
      async (...args) => {
        calls.push(name);
        return source[name](...args);
      },
  });
  return { tx, calls };
};

test("the idempotency lookup of a board command runs after the write lock is taken", async () => {
  const { tx, calls } = recordingTx();
  await applyBoard(tx, {
    workspace: "w",
    expectedRevision: 0,
    idempotencyKey: "k",
    actor: "human",
    role: "writer",
    command: { type: "upsert_task", task: { id: "K1", title: "K1", status: "ready", assignees: [] } },
  });
  assert.ok(calls.indexOf("lockBoard") >= 0 && calls.indexOf("getIdempotent") > calls.indexOf("lockBoard"), calls.join(","));
});
