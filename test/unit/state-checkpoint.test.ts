import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { TASK_STATUS, type TaskState } from "../../src/model.js";
import { loadState, saveState, statePath } from "../../src/state.js";
import { migrateState } from "../../assets/aidlc/scripts/lib/core/migrate.mjs";

const ENV_NAME = "AIDLC_STATE_CHECKPOINT";
const DB_REL = ".agents/data/state/aidlc.db";
const STATE_SCRIPT = resolve("assets/aidlc/scripts/state.mjs");
const MISMATCH = /committed checkpoint \.agents\/data\/state\/aidlc-state\.json changed outside the local state database/;

const task = (id: string, status: TaskState["status"] = TASK_STATUS.ACTIVE): TaskState => {
  const now = new Date().toISOString();
  return { id, title: id, type: "infra", phase: "clarify", gate: "G0_confirm", status, language: "vi", risk: "normal", areas: ["root"], branch: "—", artifacts: { intent: `.agents/data/tasks/${id}/intent.md` }, decisions: [], tasks: [], evidence: [], createdAt: now, updatedAt: now } as TaskState;
};
const projectWith = (ids: string[]) => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-checkpoint-"));
  mkdirSync(join(root, ".agents/data/state"), { recursive: true });
  const tasks = Object.fromEntries(ids.map((id) => [id, task(id)]));
  writeFileSync(statePath(root), `${JSON.stringify({ schemaVersion: 4, tasks, archive: {} }, null, 2)}\n`);
  return root;
};
const editCheckpoint = (root: string, id: string) => {
  const parsed = JSON.parse(readFileSync(statePath(root), "utf8"));
  parsed.tasks[id] = task(id);
  writeFileSync(statePath(root), `${JSON.stringify(parsed, null, 2)}\n`);
};
const withEnv = <T>(value: string | undefined, run: () => T): T => {
  const previous = process.env[ENV_NAME];
  if (value === undefined) delete process.env[ENV_NAME];
  else process.env[ENV_NAME] = value;
  try { return run(); } finally { if (previous === undefined) delete process.env[ENV_NAME]; else process.env[ENV_NAME] = previous; }
};
const dropMeta = (root: string, key: string) => {
  const db = new DatabaseSync(join(root, DB_REL));
  db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  db.close();
};
const metaValue = (root: string, key: string) => {
  const db = new DatabaseSync(join(root, DB_REL), { readOnly: true });
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
  db.close();
  return row?.value;
};
const cleanup = (root: string) => rmSync(root, { recursive: true, force: true });

test("an external checkpoint edit fails loadState and saveState with the recovery message and leaves the database untouched", () => {
  const root = projectWith(["alpha"]);
  try {
    loadState(root);
    editCheckpoint(root, "beta");
    const before = readFileSync(statePath(root), "utf8");
    assert.throws(() => loadState(root), MISMATCH);
    assert.throws(() => loadState(root), /delete the local database files \.agents\/data\/state\/aidlc\.db/);
    assert.throws(() => loadState(root), /AIDLC_STATE_CHECKPOINT=local/);
    assert.throws(() => saveState(root, { schemaVersion: 4, tasks: {}, archive: {} } as never), MISMATCH);
    assert.equal(readFileSync(statePath(root), "utf8"), before);
    const db = new DatabaseSync(join(root, DB_REL), { readOnly: true });
    const row = db.prepare("SELECT state FROM state_workspaces WHERE workspace = 'local'").get() as { state: string };
    db.close();
    assert.deepEqual(Object.keys(JSON.parse(row.state).tasks), ["alpha"]);
  } finally { cleanup(root); }
});

test("deleting the database re-imports the changed checkpoint", () => {
  const root = projectWith(["alpha"]);
  try {
    loadState(root);
    editCheckpoint(root, "beta");
    assert.throws(() => loadState(root), MISMATCH);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(join(root, DB_REL + suffix), { force: true });
    // the process keeps a cached connection per path; a fresh child process shows the documented recovery.
    const run = spawnSync(process.execPath, [STATE_SCRIPT, "task", "list", "--root", root], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /beta/);
  } finally { cleanup(root); }
});

test("the CLI exits 1 with the message on a changed checkpoint, and AIDLC_STATE_CHECKPOINT=local proceeds and re-syncs", () => {
  const root = projectWith(["alpha"]);
  try {
    const first = spawnSync(process.execPath, [STATE_SCRIPT, "task", "list", "--root", root], { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    editCheckpoint(root, "beta");
    const blocked = spawnSync(process.execPath, [STATE_SCRIPT, "task", "list", "--root", root], { encoding: "utf8" });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr + blocked.stdout, MISMATCH);
    const env = { ...process.env, [ENV_NAME]: "local" };
    const kept = spawnSync(process.execPath, [STATE_SCRIPT, "task", "list", "--root", root], { encoding: "utf8", env });
    assert.equal(kept.status, 0, kept.stderr);
    assert.doesNotMatch(kept.stdout, /beta/);
    assert.equal(kept.stderr, "");
    const save = spawnSync(process.execPath, [STATE_SCRIPT, "task", "create", "gamma", "--title", "Gamma", "--root", root], { encoding: "utf8", env });
    assert.equal(save.status, 0, save.stderr);
    const after = spawnSync(process.execPath, [STATE_SCRIPT, "task", "list", "--root", root], { encoding: "utf8" });
    assert.equal(after.status, 0, after.stderr);
    assert.match(after.stdout, /gamma/);
  } finally { cleanup(root); }
});

test("override local in-process: the next save re-syncs the checkpoint and the digest", () => {
  const root = projectWith(["alpha"]);
  try {
    loadState(root);
    editCheckpoint(root, "beta");
    withEnv("local", () => {
      const state = loadState(root);
      assert.deepEqual(Object.keys(state.tasks), ["alpha"]);
      saveState(root, state);
    });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(statePath(root), "utf8")).tasks), ["alpha"]);
    assert.deepEqual(Object.keys(withEnv(undefined, () => loadState(root)).tasks), ["alpha"]);
  } finally { cleanup(root); }
});

test("a database without a recorded digest (legacy) is adopted silently and the next save records it", () => {
  const root = projectWith(["alpha"]);
  try {
    loadState(root);
    dropMeta(root, "checkpoint_digest");
    editCheckpoint(root, "beta");
    const state = loadState(root);
    assert.deepEqual(Object.keys(state.tasks), ["alpha"]);
    saveState(root, state);
    assert.ok(metaValue(root, "checkpoint_digest"));
    assert.deepEqual(Object.keys(loadState(root).tasks), ["alpha"]);
  } finally { cleanup(root); }
});

test("load, mutate, save, load repeats without raising, including archive of a terminal task and migrate", () => {
  const root = projectWith(["alpha", "omega"]);
  try {
    for (let round = 0; round < 3; round += 1) {
      const state = loadState(root);
      state.tasks["alpha"]!.title = `round ${round}`;
      saveState(root, state);
    }
    const state = loadState(root);
    const omega = state.tasks["omega"]!;
    omega.status = TASK_STATUS.CLOSED;
    omega.closure = { reason: "done", source: "test", recordedAt: new Date().toISOString() } as never;
    const archived = saveState(root, state);
    assert.deepEqual(archived, ["omega"]);
    assert.ok(loadState(root).archive?.["omega"]);
    migrateState(root);
    assert.ok(loadState(root).archive?.["omega"]);
    assert.equal(metaValue(root, "checkpoint_pending_digest"), "");
  } finally { cleanup(root); }
});

test("an absent checkpoint, or a pristine empty one recreated by init, never raises while the database has state", () => {
  const root = projectWith(["alpha"]);
  try {
    loadState(root);
    rmSync(statePath(root));
    assert.deepEqual(Object.keys(loadState(root).tasks), ["alpha"]);
    writeFileSync(statePath(root), `${JSON.stringify({ schemaVersion: 4, tasks: {}, archive: {} }, null, 2)}\n`);
    assert.deepEqual(Object.keys(loadState(root).tasks), ["alpha"]);
    saveState(root, loadState(root));
    assert.ok(existsSync(statePath(root)));
    assert.deepEqual(Object.keys(loadState(root).tasks), ["alpha"]);
  } finally { cleanup(root); }
});

test("a reader between the state commit and the checkpoint write, or after a crashed save, does not raise", () => {
  const root = projectWith(["alpha"]);
  try {
    loadState(root);
    const oldBytes = readFileSync(statePath(root), "utf8");
    const newBytes = `${JSON.stringify({ schemaVersion: 4, tasks: { alpha: task("alpha"), beta: task("beta") }, archive: {} }, null, 2)}\n`;
    const db = new DatabaseSync(join(root, DB_REL));
    const pending = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
    db.prepare("INSERT INTO meta (key, value) VALUES ('checkpoint_pending_digest', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(pending(newBytes));
    db.close();
    // window 1: pending recorded, file still old; window 2: file already new, digest not yet promoted.
    assert.deepEqual(Object.keys(loadState(root).tasks), ["alpha"]);
    writeFileSync(statePath(root), newBytes);
    assert.deepEqual(Object.keys(loadState(root).tasks), ["alpha"]);
    // a third, unrelated content is still detected
    writeFileSync(statePath(root), oldBytes.replace("alpha", "alpha2"));
    assert.throws(() => loadState(root), MISMATCH);
  } finally { cleanup(root); }
});


const cli = (root: string, args: string[]) => spawnSync(process.execPath, [STATE_SCRIPT, ...args, "--root", root], { encoding: "utf8" });
const VALID_CHECKPOINT = () => `${JSON.stringify({ schemaVersion: 4, tasks: { alpha: task("alpha") }, archive: {} }, null, 2)}\n`;
const UNPARSEABLE_PROJECTIONS: Array<[string, (valid: string) => string]> = [
  ["an empty file", () => ""],
  ["a whitespace-only file", () => "  \n\t\n"],
  ["truncated JSON", (valid) => valid.slice(0, Math.floor(valid.length / 2))],
  ["non-JSON garbage", () => "<<<<<<< HEAD\nnot json at all\n"]
];

for (const [label, damage] of UNPARSEABLE_PROJECTIONS) {
  test(`${label} as the checkpoint is not an external change: commands run and the next save restores the projection`, () => {
    const root = projectWith(["alpha"]);
    try {
      assert.equal(cli(root, ["task", "list"]).status, 0);
      writeFileSync(statePath(root), damage(readFileSync(statePath(root), "utf8")));
      const read = cli(root, ["task", "list"]);
      assert.equal(read.status, 0, read.stderr);
      assert.match(read.stdout, /alpha/);
      const write = cli(root, ["task", "create", "gamma", "--title", "Gamma", "--base-commit", "abcdef1"]);
      assert.equal(write.status, 0, write.stderr);
      const restored = JSON.parse(readFileSync(statePath(root), "utf8"));
      assert.deepEqual(Object.keys(restored.tasks).sort(), ["alpha", "gamma"]);
    } finally { cleanup(root); }
  });
}

test("a parseable but different checkpoint is still blocked, including an empty-object projection", () => {
  const root = projectWith(["alpha"]);
  try {
    loadState(root);
    for (const different of ["{}\n", "null\n", "[]\n", `${JSON.stringify({ schemaVersion: 4, tasks: {}, archive: {}, extra: 1 })}\n`]) {
      writeFileSync(statePath(root), different);
      assert.throws(() => loadState(root), MISMATCH, different);
    }
    writeFileSync(statePath(root), VALID_CHECKPOINT());
  } finally { cleanup(root); }
});

test("a dangling symlink at the state file path is refused and left in place (the pre-refactor code replaced it silently)", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-checkpoint-"));
  try {
    mkdirSync(join(root, ".agents/data/state"), { recursive: true });
    symlinkSync(join(root, "elsewhere.json"), statePath(root));
    const result = cli(root, ["task", "create", "t1", "--title", "T", "--base-commit", "abcdef1"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /State path crosses a symlink: \.agents\/data\/state\/aidlc-state\.json/);
    assert.equal(lstatSync(statePath(root)).isSymbolicLink(), true);
    assert.equal(existsSync(join(root, "elsewhere.json")), false);
  } finally { cleanup(root); }
});
