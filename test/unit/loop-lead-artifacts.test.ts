import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";

test("artifact journal recovers both pre-rename and post-rename crashes without overwriting unrelated changes", async () => {
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createHash } = await import("node:crypto");
  const { recoverLeadArtifact, leadArtifactDigest } = await import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-lead-artifacts.mjs"));
  const root = mkdtempSync(join(tmpdir(), "lead-journal-"));
  const id = "a";
  const dir = join(root, ".agents/data/tasks", id);
  const target = join(dir, "intent.md");
  const journal = join(dir, ".lead-artifact-journal.json");
  const tempName = ".lead-artifact-00000000-0000-0000-0000-000000000000.tmp";
  const temp = join(dir, tempName);
  const hash = (x: string) => createHash("sha256").update(x).digest("hex");
  const task = { artifacts: { intent: `.agents/data/tasks/${id}/intent.md` } };
  const assertOwned = async () => {};
  const writeJournal = () => writeFileSync(journal, JSON.stringify({ version: 1, name: "intent", before: hash("before"), after: hash("after"), temp: tempName }));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(target, "before");
    assert.equal(leadArtifactDigest({ root, taskId: id, task, name: "intent" }), hash("before"));
    // Crash before the rename: the intent was journaled, the target still holds the original.
    writeFileSync(temp, "after");
    writeJournal();
    await recoverLeadArtifact({ root, taskId: id, task, assertOwned });
    assert.equal(readFileSync(target, "utf8"), "before");
    assert.equal(existsSync(journal), false);
    assert.equal(existsSync(temp), false);
    // Crash after the rename: the target already holds the new content.
    writeFileSync(target, "after");
    writeJournal();
    await recoverLeadArtifact({ root, taskId: id, task, assertOwned });
    assert.equal(readFileSync(target, "utf8"), "after");
    assert.equal(existsSync(journal), false);
    // An unrelated change to the target is never overwritten.
    writeFileSync(target, "unrelated");
    writeJournal();
    await assert.rejects(recoverLeadArtifact({ root, taskId: id, task, assertOwned }), /conflicts/);
    assert.equal(readFileSync(target, "utf8"), "unrelated");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("trusted gate command refuses piped approval outside a host terminal", async () => {
  const { spawnSync } = await import("node:child_process");
  const script = resolve("dist/assets/.agents/aidlc/scripts/loop-gate.mjs");
  const result = spawnSync(process.execPath, [script, "task-a"], { input: "approve\n", encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires the trusted host terminal/);
});

test("local approval receipt binds checkpoint, gate, exact approved state and host review identity", async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { writeLocalGateReceipt, verifyLocalGateReceipt } = await import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-gate-receipt.mjs"));
  const root = mkdtempSync(join(tmpdir(), "gate-receipt-")), reviewHash = "c".repeat(64);
  try {
    mkdirSync(join(root, ".agents/data/loop"), { recursive: true });
    const checkpoint = { taskId: "a", gate: "G0_confirm", evidenceCount: 0, taskHash: "old" };
    const task = { id: "a", phase: "plan", evidence: [{ kind: "approval", gate: "G0_confirm", result: "pass", source: `Trusted host terminal: approve (${reviewHash})` }] };
    const input = { root, checkpoint, snapshot: { task } };
    assert.equal(await verifyLocalGateReceipt(input), false);
    writeLocalGateReceipt(root, checkpoint, task, reviewHash);
    assert.equal(await verifyLocalGateReceipt(input), true);
    assert.equal(await verifyLocalGateReceipt({ ...input, checkpoint: { ...checkpoint, taskHash: "different" } }), false);
    assert.equal(await verifyLocalGateReceipt({ ...input, snapshot: { task: { ...task, phase: "build" } } }), false);
    assert.equal(await verifyLocalGateReceipt({ ...input, snapshot: { task: { ...task, evidence: [{ ...task.evidence[0], source: "forged" }] } } }), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
