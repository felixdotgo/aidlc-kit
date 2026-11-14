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
