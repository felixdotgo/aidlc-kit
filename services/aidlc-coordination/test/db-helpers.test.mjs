import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { sqliteNowMs } from "../src/store/db-helpers.mjs";

const CLOCK_TOLERANCE_MS = 1000;

test("sqliteNowMs returns whole epoch milliseconds within a second of the process clock", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const before = Date.now();
    const now = sqliteNowMs(db);
    const after = Date.now();
    assert.ok(Number.isInteger(now));
    assert.ok(now >= before - CLOCK_TOLERANCE_MS && now <= after + CLOCK_TOLERANCE_MS);
  } finally {
    db.close();
  }
});
