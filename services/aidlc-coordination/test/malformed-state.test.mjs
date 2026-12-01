import assert from "node:assert/strict";
import test from "node:test";
import { PROJECT_ROOT, SINGLE_TOKEN, pre, startApp, task } from "./app-harness.mjs";

// What the service answered before the typed-error work: the validator's own text under STATE_ERROR, never INTERNAL.
const MALFORMED = [
  ["a null decision", { ...task("T1"), decisions: [null] }, "Cannot read properties of null (reading 'id')"],
  ["a null task item", { ...task("T1"), tasks: [null] }, "Cannot read properties of null (reading 'id')"],
  ["a null evidence entry", { ...task("T1"), evidence: [null] }, "Cannot read properties of null (reading 'kind')"],
  ["a non-string artifact path", { ...task("T1"), artifacts: { intent: 5, design: "d", workplan: "w" } }, 'The "path" argument must be of type string. Received type number (5)'],
  ["a missing task", null, "upsertTask requires taskId and task"],
];

test("state_apply with malformed task content shows the validator's message under STATE_ERROR, as before", async () => {
  const app = await startApp();
  try {
    let key = 0;
    for (const [label, content, message] of MALFORMED) {
      const outcome = await app.call(SINGLE_TOKEN, "state_apply", {
        ...pre("w", 0, `malformed-${key++}`),
        clientProjectRoot: PROJECT_ROOT,
        command: { type: "upsertTask", taskId: "T1", task: content },
      });
      assert.equal(outcome.isError, true, label);
      assert.deepEqual(outcome.value, { code: "STATE_ERROR", message }, label);
    }
  } finally {
    await app.stop();
  }
});
