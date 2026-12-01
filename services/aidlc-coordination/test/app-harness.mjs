/** Test helper: one in-process app over migrated SQLite repositories on a free port, speaking raw JSON-RPC to /mcp. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server.mjs";
import { SqliteStateRepository } from "../src/repository.mjs";
import { SqliteCoordinationRepository } from "../src/coordination.mjs";
import { SqliteFleetRepository } from "../src/fleet.mjs";
import { createChangeNotifier } from "../src/change-notifier.mjs";
import { migrated } from "./migrated.mjs";

export const HOST = "127.0.0.1";
export const SINGLE_TOKEN = "single-token-0123456789abcdef";
export const FLEET_TOKENS = Object.freeze({
  lead: "lead-token-0123456789abcdef",
  reviewer: "reviewer-token-0123456789ab",
  w1: "worker-one-token-0123456789a",
  qa: "reviewer-qa-token-0123456789a",
});
const FLEET_ROLES = Object.freeze({ lead: "lead", reviewer: "reviewer", w1: "worker", qa: "reviewer" });
const MCP_PROTOCOL_VERSION = "2025-06-18";

const fleetCredentials = () => Object.entries(FLEET_TOKENS).map(([id, token]) => ({ id, role: FLEET_ROLES[id], token }));

const parseEnvelope = async (response) => {
  const body = await response.text();
  if (!body) return { httpStatus: response.status };
  const data = response.headers.get("content-type")?.includes("text/event-stream")
    ? body.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice("data:".length).trim()).join("")
    : body;
  return { httpStatus: response.status, message: JSON.parse(data) };
};

/** Start an app; `config` extends the default single-token or fleet configuration (for example `workspaceAllowlist` and `log`). */
export const startApp = async ({ fleetMode = false, config = {} } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), "aidlc-app-"));
  const database = join(directory, "service.db");
  const repository = await migrated(new SqliteStateRepository(database));
  const coordination = await migrated(new SqliteCoordinationRepository(database));
  const fleet = fleetMode ? await migrated(new SqliteFleetRepository(database)) : null;
  const notifier = createChangeNotifier();
  const base = fleetMode
    ? { host: HOST, fleetEnabled: true, fleetCredentials: fleetCredentials(), version: "9.9.9" }
    : { host: HOST, fleetEnabled: false, token: SINGLE_TOKEN, version: "9.9.9" };
  const listener = createApp({ ...base, ...config }, { repository, coordination, fleet, notifier }).listen(0, HOST);
  await new Promise((resolve) => listener.once("listening", resolve));
  const url = `http://${HOST}:${listener.address().port}/mcp`;
  let nextId = 1;
  const rpc = async (token, method, params, headers = {}) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "mcp-protocol-version": MCP_PROTOCOL_VERSION,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    });
    return parseEnvelope(response);
  };
  /** Call one tool; returns { isError, text, value } where `value` is the parsed text when it is JSON. */
  const call = async (token, name, args, headers) => {
    const result = (await rpc(token, "tools/call", { name, arguments: args }, headers)).message?.result;
    const text = result?.content?.map((part) => part.text).join("\n");
    let value;
    try {
      value = JSON.parse(text);
    } catch {}
    return { isError: result?.isError === true, text, value };
  };
  const stop = async () => {
    notifier.close();
    listener.closeAllConnections?.();
    await new Promise((resolve) => listener.close(resolve));
    for (const repo of [repository, coordination, fleet]) await repo?.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return { rpc, call, stop, repository, coordination, fleet, db: repository.db, url };
};

export const PROJECT_ROOT = "/project";
export const OWNER = "owner-token-0123456789abcdef0123";
export const LEASE_MS = 60000;

export const task = (id) => ({
  id,
  title: `Task ${id}`,
  type: "infra",
  phase: "clarify",
  gate: "G0_confirm",
  status: "active",
  language: "en",
  risk: "normal",
  areas: ["root"],
  branch: "-",
  artifacts: { intent: `.agents/data/tasks/${id}/intent.md`, design: `.agents/data/tasks/${id}/design.md`, workplan: `.agents/data/tasks/${id}/workplan.md` },
  decisions: [],
  tasks: [],
  evidence: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});
export const upsert = (id) => ({ type: "upsertTask", taskId: id, task: task(id) });
export const pre = (workspace, expectedRevision, idempotencyKey) => ({ workspace, expectedRevision, idempotencyKey });
export const count = (db, table, workspace) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace = ?`).get(workspace).n;
export const ROW_TABLES = ["state_workspaces", "coordination_workspaces", "fleet_workspaces"];
