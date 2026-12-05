import assert from "node:assert/strict";
import test from "node:test";

type Json = Record<string, unknown>;
type CallTool = (options: Json) => Promise<Json>;
type Module = { callTool: CallTool; REMOTE_PROFILE: unknown };

const loadModule = async (): Promise<Module> => (await import(`${process.cwd()}/assets/aidlc/scripts/lib/mcp-client.mjs`)) as Module;

const toolResult = (id: unknown, value: unknown, isError = false): Json => ({
  jsonrpc: "2.0",
  id,
  result: { isError, content: [{ type: "text", text: JSON.stringify(value) }] }
});

const jsonFetch = (build: (id: unknown) => Json, seen: Json[] = []) => async (url: string, options: { body: string; headers: Json }) => {
  const body = JSON.parse(options.body) as { id: unknown };
  seen.push({ url, headers: options.headers, body });
  return new Response(JSON.stringify(build(body.id)), { status: 200, headers: { "content-type": "application/json" } });
};

test("mcp client returns a plain JSON tool result and sends the auth header", async () => {
  const { callTool } = await loadModule();
  const seen: Json[] = [];
  const value = await callTool({
    url: "http://localhost/mcp",
    token: "secret",
    name: "state_get",
    args: { workspace: "w" },
    fetchImpl: jsonFetch((id) => toolResult(id, { revision: 3 }), seen)
  });
  assert.deepEqual(value, { revision: 3 });
  const headers = seen[0]?.headers as Json;
  assert.equal(headers.Authorization, "Bearer secret");
  assert.equal(headers["MCP-Protocol-Version"], "2025-06-18");
  const body = seen[0]?.body as { method: string; params: Json };
  assert.equal(body.method, "tools/call");
  assert.deepEqual(body.params, { name: "state_get", arguments: { workspace: "w" } });
});

test("mcp client reads a text/event-stream tool result", async () => {
  const { callTool } = await loadModule();
  const fetchImpl = async (_url: string, options: { body: string }) => {
    const { id } = JSON.parse(options.body) as { id: unknown };
    const stream = `data: ${JSON.stringify({ jsonrpc: "2.0", id: "other", result: {} })}\n\ndata: ${JSON.stringify(toolResult(id, { ok: 1 }))}\n\n`;
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  assert.deepEqual(await callTool({ url: "http://localhost/mcp", token: "t", name: "x", fetchImpl }), { ok: 1 });
});

test("mcp client turns a tool error into a thrown error with code and current", async () => {
  const { callTool } = await loadModule();
  const fetchImpl = jsonFetch((id) => toolResult(id, { code: "DENIED", message: "role denied", current: 7 }, true));
  await assert.rejects(
    () => callTool({ url: "http://localhost/mcp", token: "t", name: "x", fetchImpl }),
    (error: Error & { code?: string; current?: number }) => error.message === "role denied" && error.code === "DENIED" && error.current === 7
  );
});

test("mcp client reports HTTP errors per profile", async () => {
  const { callTool, REMOTE_PROFILE } = await loadModule();
  const fetchImpl = async () => new Response("boom", { status: 500 });
  await assert.rejects(() => callTool({ url: "http://localhost/mcp", token: "t", name: "x", fetchImpl }), /^Error: MCP HTTP 500: boom$/);
  await assert.rejects(
    () => callTool({ url: "http://localhost/mcp", token: "t", name: "x", fetchImpl, profile: REMOTE_PROFILE }),
    /^Error: Remote coordination HTTP 500: boom$/
  );
});

test("mcp client surfaces a timeout abort and validates fleet input", async () => {
  const { callTool, REMOTE_PROFILE } = await loadModule();
  const fetchImpl = (_url: string, options: { signal: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
  await assert.rejects(() => callTool({ url: "http://localhost/mcp", token: "t", name: "x", timeoutMs: 20, fetchImpl }), /aborted/);
  await assert.rejects(
    () => callTool({ url: "http://localhost/mcp", token: "t", name: "x", timeoutMs: 20, fetchImpl, profile: REMOTE_PROFILE }),
    /Remote coordination unavailable: aborted/
  );
  await assert.rejects(() => callTool({ url: "ftp://x", token: "t", name: "x", fetchImpl }), /MCP URL, token, and tool name are required/);
});

test("resolveMcpTimeoutMs reads AIDLC_MCP_TIMEOUT_MS with today's default and a clear error", async () => {
  const { resolveMcpTimeoutMs } = (await loadModule()) as unknown as { resolveMcpTimeoutMs: (env?: Record<string, string>) => number };
  assert.equal(resolveMcpTimeoutMs({}), 20000);
  assert.equal(resolveMcpTimeoutMs({ AIDLC_MCP_TIMEOUT_MS: "" }), 20000);
  assert.equal(resolveMcpTimeoutMs({ AIDLC_MCP_TIMEOUT_MS: "1000" }), 1000);
  assert.equal(resolveMcpTimeoutMs({ AIDLC_MCP_TIMEOUT_MS: "600000" }), 600000);
  for (const bad of ["999", "600001", "abc", "1.5", "-5", "1e4"]) {
    assert.throws(() => resolveMcpTimeoutMs({ AIDLC_MCP_TIMEOUT_MS: bad }), /AIDLC_MCP_TIMEOUT_MS must be an integer from 1000 to 600000/, bad);
  }
});

const RATE_LIMITED_CODE = "RATE_LIMITED";
const UNAVAILABLE_CODE = "UNAVAILABLE";
const SCHEDULING_SLACK_MS = 50;

/** A fetch that spends `durationMs` of the injected clock, then refuses with a tool error carrying `code` and an optional retry hint. */
const refusingFetch =
  (clock: { advance: (ms: number) => void }, durationMs: number, code: string, hintMs: number | undefined, attempts: number[]) =>
  async (_url: string, options: { body: string }) => {
    const { id } = JSON.parse(options.body) as { id: unknown };
    attempts.push(durationMs);
    clock.advance(durationMs);
    const message = hintMs === undefined ? "refused" : `refused, retry after ${hintMs} ms`;
    return new Response(JSON.stringify(toolResult(id, { code, message }, true)), { status: 200, headers: { "content-type": "application/json" } });
  };

const fakeClock = () => {
  let time = 1_000_000;
  return { now: () => time, advance: (ms: number) => (time += ms) };
};

const refusedCall = async (timeoutMs: number, durationMs: number, code: string, hintMs?: number) => {
  const { callTool } = await loadModule();
  const clock = fakeClock();
  const startedAt = clock.now();
  const attempts: number[] = [];
  const sleep = async (ms: number) => {
    clock.advance(ms);
  };
  const error = await callTool({
    url: "http://localhost/mcp",
    token: "t",
    name: "state_get",
    timeoutMs,
    sleep,
    now: clock.now,
    fetchImpl: refusingFetch(clock, durationMs, code, hintMs, attempts)
  }).then(
    () => assert.fail("expected a rejection"),
    (caught) => caught as Error & { code?: string }
  );
  return { error, attempts, elapsed: clock.now() - startedAt };
};

test("mcp client: a refused attempt that used up the budget ends with the refusal, not a RangeError (rate limited)", async () => {
  const { error } = await refusedCall(1000, 300, RATE_LIMITED_CODE, 800);
  assert.equal(error.code, RATE_LIMITED_CODE);
  assert.match(error.message, /retry after 800 ms/);
  assert.equal(error instanceof RangeError, false);
});

test("mcp client: two attempts of 9.6 s inside a 20 s budget end with the UNAVAILABLE refusal, not a RangeError", async () => {
  const { error, attempts } = await refusedCall(20_000, 9600, UNAVAILABLE_CODE);
  assert.equal(error.code, UNAVAILABLE_CODE);
  assert.equal(error instanceof RangeError, false);
  assert.ok(attempts.length >= 2);
});

test("mcp client: whatever the attempt durations, hints and budget, the refusal is thrown and the budget is respected", async () => {
  const durations = [0, 1, 99, 300, 999, 1000, 4000, 9600, 25_000];
  const hints = [undefined, 0, 1, 500, 800, 1000, 4999, 5000, 60_000];
  const budgets = [1, 100, 1000, 1001, 5000, 20_000];
  const codes = [RATE_LIMITED_CODE, UNAVAILABLE_CODE];
  for (const durationMs of durations) {
    for (const hintMs of hints) {
      for (const timeoutMs of budgets) {
        for (const code of codes) {
          const { error, elapsed } = await refusedCall(timeoutMs, durationMs, code, hintMs);
          const label = JSON.stringify({ durationMs, hintMs, timeoutMs, code });
          assert.equal(error.code, code, label);
          assert.equal(error instanceof RangeError, false, label);
          assert.ok(elapsed <= timeoutMs + durationMs + SCHEDULING_SLACK_MS, `${label} elapsed ${elapsed}`);
        }
      }
    }
  }
});

test("mcp client: a wait that overshoots the budget ends with the refusal and never starts an attempt", async () => {
  const { callTool } = await loadModule();
  const clock = fakeClock();
  const attempts: number[] = [];
  const error = await callTool({
    url: "http://localhost/mcp",
    token: "t",
    name: "state_get",
    timeoutMs: 2000,
    now: clock.now,
    sleep: async (ms: number) => {
      clock.advance(ms + 5000);
    },
    fetchImpl: refusingFetch(clock, 10, RATE_LIMITED_CODE, 100, attempts)
  }).then(
    () => assert.fail("expected a rejection"),
    (caught) => caught as Error & { code?: string }
  );
  assert.equal(error.code, RATE_LIMITED_CODE);
  assert.equal(attempts.length, 1);
});

test("mcp client: the first attempt gets the whole timeout", async () => {
  const { callTool } = await loadModule();
  const seen: number[] = [];
  const realTimeout = AbortSignal.timeout;
  AbortSignal.timeout = ((ms: number) => {
    seen.push(ms);
    return realTimeout.call(AbortSignal, ms);
  }) as typeof AbortSignal.timeout;
  try {
    await callTool({ url: "http://localhost/mcp", token: "t", name: "x", timeoutMs: 1234, fetchImpl: jsonFetch((id) => toolResult(id, {})) });
  } finally {
    AbortSignal.timeout = realTimeout;
  }
  assert.deepEqual(seen, [1234]);
});
