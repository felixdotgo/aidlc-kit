import assert from "node:assert/strict";
import test from "node:test";
import { createHttpApp } from "../src/http-app.mjs";
import { buildServer } from "../src/server.mjs";
import { createChangeNotifier } from "../src/change-notifier.mjs";

const HOST = "127.0.0.1";
const TOKEN = "single-token-0123456789abcdef";
const SETTLE_MS = 50;
const MAX_SETTLE_ATTEMPTS = 40;

const repository = { get: async (workspace) => ({ workspace, revision: 0, state: { tasks: {} } }) };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("the per-request server and transport are closed once the response has ended", async () => {
  const servers = [];
  const spyingBuildServer = (...args) => {
    const server = buildServer(...args);
    servers.push(server);
    return server;
  };
  const notifier = createChangeNotifier();
  const app = createHttpApp({ host: HOST, fleetEnabled: false, token: TOKEN }, { repository, coordination: null, fleet: null, notifier }, spyingBuildServer);
  const listener = app.listen(0, HOST);
  await new Promise((resolve) => listener.once("listening", resolve));
  try {
    const response = await fetch(`http://${HOST}:${listener.address().port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(servers.length, 1);
    for (let attempt = 0; attempt < MAX_SETTLE_ATTEMPTS && servers[0].server.transport !== undefined; attempt += 1) await delay(SETTLE_MS);
    assert.equal(servers[0].server.transport, undefined, "the transport was closed and detached from the server");
  } finally {
    notifier.close();
    listener.closeAllConnections?.();
    await new Promise((resolve) => listener.close(resolve));
  }
});
