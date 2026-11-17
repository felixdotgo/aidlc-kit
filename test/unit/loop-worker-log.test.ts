import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-worker-log.mjs"));
function fixture(t: any) {
  const root = mkdtempSync(join(tmpdir(), "aidlc-worker-log-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const workersDir = (root: string) => join(root, ".agents/data/tasks/task-a/runtime/workers");
const readIndex = (root: string) => JSON.parse(readFileSync(join(workersDir(root), "index.json"), "utf8"));
const fakeChild = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
const ids = { taskId: "task-a", assignmentId: "assignment-1", itemId: "T1", workerId: "worker-a", agent: "codex", mode: "local" as const };

test("worker log records index entries and tees stdout and stderr verbatim", async (t) => {
  const root = fixture(t), { openWorkerLog } = await load();
  const log = openWorkerLog({ root, ...ids });
  log.turnStart("aidlc-worker-one", 1);
  const [entry] = readIndex(root);
  assert.equal(entry.name, "aidlc-worker-one"); assert.equal(entry.assignmentId, "assignment-1"); assert.equal(entry.itemId, "T1");
  assert.equal(entry.workerId, "worker-a"); assert.equal(entry.agent, "codex"); assert.equal(entry.mode, "local"); assert.equal(entry.host, hostname());
  assert.equal(entry.turn, 1); assert.match(entry.startedAt, /^\d{4}-/); assert.equal(entry.log, "assignment-1.log");
  assert.equal("endedAt" in entry, false); assert.equal("exitCode" in entry, false);
  const child = fakeChild();
  assert.equal(log.tee(child), child);
  child.stdout.write('{"type":"thread.started"}\n');
  child.stderr.write("warning: raw stderr\n");
  child.stdout.write(Buffer.from([0xe2, 0x9c, 0x93, 0x0a]));
  log.turnEnd(0);
  log.turnStart("aidlc-worker-two", 2);
  log.turnEnd(null);
  log.close();
  const text = readFileSync(join(workersDir(root), "assignment-1.log"), "utf8");
  assert.match(text, /^--- turn 1 container aidlc-worker-one \d{4}-\d{2}-\d{2}T[^ ]+ ---\n\{"type":"thread.started"\}\nwarning: raw stderr\n✓\n--- end turn 1 container aidlc-worker-one exit 0 [^ ]+ ---\n--- turn 2 container aidlc-worker-two [^ ]+ ---\n--- end turn 2 container aidlc-worker-two exit signal [^ ]+ ---\n$/);
  const entries = readIndex(root);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].exitCode, 0); assert.match(entries[0].endedAt, /^\d{4}-/);
  assert.equal(entries[1].name, "aidlc-worker-two"); assert.equal(entries[1].turn, 2); assert.equal(entries[1].exitCode, null);
  // Entries of further assignments of the same task share the index.
  const second = openWorkerLog({ root, ...ids, assignmentId: "assignment-2", mode: "fleet" });
  second.turnStart("aidlc-worker-three", 1); second.close();
  const all = readIndex(root);
  assert.equal(all.length, 3); assert.equal(all[2].mode, "fleet"); assert.equal(all[2].log, "assignment-2.log");
  assert.equal(all[2].exitCode, null, "close() ends a dangling turn");
});

test("worker log rotates at the size cap and tolerates a corrupt index", async (t) => {
  const root = fixture(t), { openWorkerLog, readWorkerIndex } = await load();
  mkdirSync(workersDir(root), { recursive: true });
  const indexPath = join(workersDir(root), "index.json");
  writeFileSync(indexPath, "{not json");
  assert.deepEqual(readWorkerIndex(root, "task-a"), []);
  const log = openWorkerLog({ root, ...ids, maxBytes: 400 });
  log.turnStart("aidlc-worker-one", 1);
  assert.equal(readIndex(root).length, 1, "corrupt index is replaced");
  const child = fakeChild(); log.tee(child);
  child.stdout.write("a".repeat(150) + "\n");
  child.stdout.write("b".repeat(150) + "\n");
  log.close();
  const current = readFileSync(join(workersDir(root), "assignment-1.log"), "utf8"), rotated = readFileSync(join(workersDir(root), "assignment-1.log.1"), "utf8");
  // Header (~64 B) + two 151 B chunks fit in 400 B; the trailer would exceed it,
  // so the file rotates to `.1` (one generation) and the trailer starts a fresh file.
  assert.match(rotated, /^--- turn 1 container aidlc-worker-one [^ ]+ ---\na{150}\nb{150}\n$/);
  assert.match(current, /^--- end turn 1 container aidlc-worker-one exit signal [^ ]+ ---\n$/);
  assert.ok(Buffer.byteLength(rotated) <= 400);
  // A further rotation overwrites the single kept generation.
  const again = openWorkerLog({ root, ...ids, maxBytes: 400 });
  again.turnStart("aidlc-worker-two", 2);
  const next = fakeChild(); again.tee(next); next.stdout.write("c".repeat(300) + "\n"); again.close();
  assert.match(readFileSync(join(workersDir(root), "assignment-1.log.1"), "utf8"), /^--- end turn 1 [^\n]+\n--- turn 2 container aidlc-worker-two [^ ]+ ---\n$/);
  assert.match(readFileSync(join(workersDir(root), "assignment-1.log"), "utf8"), /^c{300}\n--- end turn 2 /);
  // Index keeps at most 500 entries, dropping the oldest.
  const busy = openWorkerLog({ root, ...ids, assignmentId: "assignment-9" });
  for (let i = 0; i < 505; i++) busy.turnStart(`aidlc-worker-${i}`, i + 1);
  busy.close();
  const entries = readIndex(root);
  assert.equal(entries.length, 500); assert.equal(entries[0].name, "aidlc-worker-5"); assert.equal(entries[499].name, "aidlc-worker-504");
});
test("worker log rejects invalid ids, bad modes, and symlinked paths; write errors surface once", async (t) => {
  const root = fixture(t), { openWorkerLog } = await load();
  assert.throws(() => openWorkerLog({ root, ...ids, taskId: "../escape" }), /Invalid task id/);
  assert.throws(() => openWorkerLog({ root, ...ids, assignmentId: "a/b" }), /Invalid assignment id/);
  assert.throws(() => openWorkerLog({ root, ...ids, itemId: "" }), /Invalid item id/);
  assert.throws(() => openWorkerLog({ root, ...ids, workerId: "w x" }), /Invalid worker id/);
  assert.throws(() => openWorkerLog({ root, ...ids, mode: "remote" }), /mode/);
  assert.throws(() => openWorkerLog({ root: "", ...ids }), /root/);
  // A planted symlink anywhere on the path is refused; the failure is reported once and never thrown.
  mkdirSync(join(root, ".agents/data/tasks/task-a"), { recursive: true });
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(root, ".agents/data/tasks/task-a/runtime"));
  const errors: Error[] = [];
  const log = openWorkerLog({ root, ...ids, indexLockWaitMs: 300, onError: (error: Error) => errors.push(error) });
  log.turnStart("aidlc-worker-one", 1);
  const child = fakeChild(); log.tee(child); child.stdout.write("x\n"); child.stderr.write("y\n");
  log.turnEnd(0); log.close();
  assert.equal(errors.length, 1); assert.match(errors[0]!.message, /symlink/);
  assert.equal(existsSync(join(root, "elsewhere", "workers")), false);
  // Invalid container names or turns are reported, not thrown.
  const bad: Error[] = [];
  const other = openWorkerLog({ root, ...ids, taskId: "task-b", onError: (error: Error) => bad.push(error) });
  other.turnStart("bad name", 1); other.turnStart("aidlc-worker-one", -1); other.close();
  assert.equal(bad.length, 1);
  assert.equal(existsSync(join(root, ".agents/data/tasks/task-b/runtime/workers/index.json")), false);
});

const modeOf = (path: string) => statSync(path).mode & 0o777;

test("worker log and index are created private (0600) and a wider existing log is tightened", async (t) => {
  const root = fixture(t), { openWorkerLog } = await load();
  mkdirSync(workersDir(root), { recursive: true });
  writeFileSync(join(workersDir(root), "assignment-1.log"), "old\n", { mode: 0o644 });
  chmodSync(join(workersDir(root), "assignment-1.log"), 0o644);
  writeFileSync(join(workersDir(root), "index.json"), "[]", { mode: 0o644 });
  chmodSync(join(workersDir(root), "index.json"), 0o644);
  const log = openWorkerLog({ root, ...ids });
  log.turnStart("aidlc-worker-one", 1);
  log.close();
  assert.equal(modeOf(join(workersDir(root), "assignment-1.log")), 0o600, "existing wide log is tightened on open");
  assert.equal(modeOf(join(workersDir(root), "index.json")), 0o600, "index is rewritten private");
  const fresh = openWorkerLog({ root, ...ids, assignmentId: "assignment-2" });
  fresh.turnStart("aidlc-worker-two", 1);
  fresh.close();
  assert.equal(modeOf(join(workersDir(root), "assignment-2.log")), 0o600);
});

test("worker log redacts secret values, also when split across chunks, and flushes the held tail", async (t) => {
  const root = fixture(t), { openWorkerLog } = await load();
  const secret = "zz-plain-secret-4711";
  const log = openWorkerLog({ root, ...ids, secrets: [secret] });
  log.turnStart("aidlc-worker-one", 1);
  const child = fakeChild();
  log.tee(child);
  child.stdout.write(`key is ${secret.slice(0, 9)}`);
  child.stdout.write(`${secret.slice(9)} done\n`);
  child.stderr.write(`also ${secret}\nAPI_KEY=abc123\n`);
  child.stdout.write(`dangling ${secret.slice(0, 6)}`);
  log.turnEnd(0);
  log.close();
  const text = readFileSync(join(workersDir(root), "assignment-1.log"), "utf8");
  assert.ok(!text.includes(secret) && !text.includes(secret.slice(0, 9) + secret.slice(9)));
  assert.ok(text.includes("key is [REDACTED] done\n"), text);
  assert.ok(text.includes("also [REDACTED]\nAPI_KEY=[REDACTED]\n"), text);
  assert.ok(text.includes(`dangling ${secret.slice(0, 6)}--- end turn 1`), "a partial secret is written, never lost, when the turn ends");
});

test("worker index updates release the lock file and a held lock skips the update, reporting once without throwing", async (t) => {
  const root = fixture(t), { openWorkerLog } = await load();
  const holder = await import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-holder.mjs"));
  const errors: Error[] = [];
  const log = openWorkerLog({ root, ...ids, indexLockWaitMs: 300, onError: (error: Error) => errors.push(error) });
  log.turnStart("aidlc-worker-one", 1);
  assert.equal(existsSync(join(workersDir(root), "index.lock")), false, "released after the update");
  assert.equal(readIndex(root).length, 1);
  // Another process holds the lock (this one is live, so it is not reclaimed); the wait is shortened by faking a busy holder.
  const dir = workersDir(root);
  writeFileSync(join(dir, "index.lock"), JSON.stringify({ schemaVersion: 2, kind: "lock", scope: `workers:task-a`, pid: process.ppid, host: hostname(), command: "x", purpose: "test", activity: "waiting", token: "other", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30000).toISOString() }));
  const started = Date.now();
  assert.doesNotThrow(() => log.turnStart("aidlc-worker-two", 2));
  assert.ok(Date.now() - started >= 250, "waits for the holder");
  assert.doesNotThrow(() => log.turnEnd(0));
  log.close();
  assert.equal(errors.length, 1); assert.match(errors[0]!.message, /worker index lock/);
  assert.equal(readIndex(root).length, 1, "skipped updates leave the index untouched");
  assert.match(readFileSync(join(dir, "assignment-1.log"), "utf8"), /--- turn 2 container aidlc-worker-two/);
  assert.ok(holder.acquireHolder);
});

test("two processes appending to the same task index lose no entries", async (t) => {
  const root = fixture(t);
  const module = resolve("dist/assets/.agents/aidlc/scripts/lib/loop-worker-log.mjs");
  const run = (assignmentId: string) => new Promise<number | null>((done) => {
    const code = `
      const { openWorkerLog } = await import(${JSON.stringify(module)});
      const log = openWorkerLog({ root: ${JSON.stringify(root)}, taskId: "task-a", assignmentId: ${JSON.stringify(assignmentId)}, itemId: "T1", workerId: "worker-a", agent: "codex", mode: "local", onError: (e) => { console.error(e.message); process.exitCode = 1; } });
      for (let i = 1; i <= 25; i++) log.turnStart("aidlc-" + ${JSON.stringify(assignmentId)} + "-" + i, i);
      log.close();
    `;
    spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "inherit" }).on("close", done);
  });
  const codes = await Promise.all([run("assignment-1"), run("assignment-2")]);
  assert.deepEqual(codes, [0, 0]);
  assert.equal(readIndex(root).length, 50);
});
