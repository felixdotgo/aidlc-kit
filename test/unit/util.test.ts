import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = () => import(resolve("dist/assets/aidlc/scripts/lib/util.mjs"));

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

test("sha256 matches known vectors for strings and Buffers", async () => {
  const { sha256 } = await load();
  assert.equal(sha256(""), EMPTY_SHA256);
  assert.equal(sha256("abc"), ABC_SHA256);
  assert.equal(sha256(Buffer.from("abc")), ABC_SHA256);
});

test("digestJson hashes JSON.stringify without canonicalising key order", async () => {
  const { digestJson, sha256 } = await load();
  assert.equal(digestJson({ a: 1 }), sha256('{"a":1}'));
  assert.equal(digestJson([1, "x"]), sha256('[1,"x"]'));
  assert.notEqual(digestJson({ a: 1, b: 2 }), digestJson({ b: 2, a: 1 }));
});

test("sleep resolves after the delay and early (never rejecting) when a signal aborts", async () => {
  const { sleep } = await load();
  const started = Date.now();
  await sleep(20);
  assert.ok(Date.now() - started >= 15);
  const controller = new AbortController();
  const pending = sleep(60_000, undefined, controller.signal);
  controller.abort(new Error("stop"));
  await pending;
  const already = new AbortController();
  already.abort();
  const before = Date.now();
  await sleep(60_000, already.signal);
  assert.ok(Date.now() - before < 1000);
});
