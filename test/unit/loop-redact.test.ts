import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-redact.mjs"));
const SECRET = "zz-plain-secret-4711";

/** Feed `chunks` through a stream redactor and return everything it wrote, flushed. */
const run = (redactor: any, chunks: Buffer[]) => Buffer.concat([...chunks.map((chunk) => redactor.push(chunk)), redactor.flush()]);

test("redactPatterns keeps whitespace while redact folds it to one line", async () => {
  const { redactPatterns, redact } = await load();
  assert.equal(redactPatterns("a\n  API_KEY=abc123\nb"), "a\n  API_KEY=[REDACTED]\nb");
  assert.equal(redact("a\n  API_KEY=abc123\nb"), "a API_KEY=[REDACTED] b");
});

test("secretValues keeps long-enough distinct values of the named keys only", async () => {
  const { secretValues } = await load();
  assert.deepEqual(secretValues(["A", "B", "C", "D"], { A: "long-value", B: "abc", C: "long-value", D: 5 }), ["long-value"]);
  assert.deepEqual(secretValues(undefined, {}), []);
});

test("redactSecretText replaces every occurrence, longest value first", async () => {
  const { redactSecretText } = await load();
  assert.equal(redactSecretText(`x ${SECRET} y ${SECRET}\nz`, [SECRET]), "x [REDACTED] y [REDACTED]\nz");
  assert.equal(redactSecretText("abcd-extra and abcd", ["abcd", "abcd-extra"]), "[REDACTED] and [REDACTED]");
});

test("a stream redactor finds a secret split at every possible chunk boundary", async () => {
  const { createStreamRedactor } = await load();
  const input = Buffer.from(`before ${SECRET} after\n${SECRET}`);
  for (let cut = 1; cut < input.length; cut++) {
    const output = run(createStreamRedactor({ secrets: [SECRET] }), [input.subarray(0, cut), input.subarray(cut)]).toString();
    assert.equal(output, "before [REDACTED] after\n[REDACTED]", `split at ${cut}`);
  }
  const bytes = [...input].map((byte) => Buffer.from([byte]));
  assert.equal(run(createStreamRedactor({ secrets: [SECRET] }), bytes).toString(), "before [REDACTED] after\n[REDACTED]", "one byte per chunk");
});

test("a stream redactor holds back only a possible secret prefix and flushes it at the end", async () => {
  const { createStreamRedactor } = await load();
  const redactor = createStreamRedactor({ secrets: [SECRET] });
  assert.equal(redactor.push("plain line\n").toString(), "plain line\n", "ordinary output is written without delay");
  assert.equal(redactor.push(`tail ${SECRET.slice(0, 5)}`).toString(), "tail ", "a possible secret start is held");
  assert.equal(redactor.flush().toString(), SECRET.slice(0, 5), "the held tail is written on flush");
  assert.equal(redactor.flush().length, 0);
});

test("a stream redactor passes arbitrary bytes through unchanged and handles several secrets", async () => {
  const { createStreamRedactor } = await load();
  const binary = Buffer.from([0xe2, 0x9c, 0x93, 0x00, 0xff, 0x0a]);
  assert.deepEqual(run(createStreamRedactor({ secrets: [SECRET] }), [binary]), binary);
  const output = run(createStreamRedactor({ secrets: ["first-secret", "second-secret"] }), [Buffer.from("a first-sec"), Buffer.from("ret b second-secret c")]);
  assert.equal(output.toString(), "a [REDACTED] b [REDACTED] c");
  assert.equal(run(createStreamRedactor({ secrets: [] }), [Buffer.from("API_KEY=abc\n")]).toString(), "API_KEY=[REDACTED]\n");
});
