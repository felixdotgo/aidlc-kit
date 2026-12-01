/**
 * The HTTP layer of the coordination service: access log, health checks, bearer authentication, request parsing and the lifecycle
 * of the per-request MCP transport. Which tools exist is not decided here: the caller injects `buildServer`.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { createChangeNotifier } from "./change-notifier.mjs";
import { SINGLE_TOKEN_PRINCIPAL, allowedWorkspacesOf } from "./access.mjs";
import { WAIT_SCOPE } from "./constants/index.mjs";
import { LOG_LEVEL_ERROR, writeStderrLine } from "./stderr-log.mjs";

const LOG_EVENT_NOT_READY = "not_ready";
const LOG_EVENT_REQUEST = "http_request";
const LOG_EVENT_UNRESTRICTED = "workspace_access_unrestricted";
const LOG_LEVEL_INFO = "info";
const LOG_LEVEL_WARN = "warn";
const UNRESTRICTED_MESSAGE = "workspace access is unrestricted: every credential may use every workspace (set MCP_WORKSPACE_ALLOWLIST to limit it)";
const TOOL_CALL_METHOD = "tools/call";
const TOOL_NAME_MAX_CHARS = 128;
const REQUEST_ID_HEADER = "x-request-id";
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const BEARER_PREFIX = "Bearer ";

const equalToken = (left, right) => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

const ignoreCloseError = () => {};

/** The request id a client sent, when it has the accepted shape. */
const requestIdOf = (req) => {
  const header = req.headers[REQUEST_ID_HEADER];
  return typeof header === "string" && REQUEST_ID_PATTERN.test(header) ? header : undefined;
};

/** The names of the tools a JSON-RPC body calls (the parsed body only: no arguments, no re-reading of the stream), comma separated. */
const toolNamesOf = (body) => {
  const messages = Array.isArray(body) ? body : [body];
  const names = messages
    .filter((message) => message?.method === TOOL_CALL_METHOD && typeof message.params?.name === "string")
    .map((message) => message.params.name.slice(0, TOOL_NAME_MAX_CHARS));
  return names.length > 0 ? names.join(",") : undefined;
};

/** One structured access-log entry per finished request, through the injected `log`. */
const accessLog = (log) => (req, res, next) => {
  const started = Date.now();
  req.requestId = requestIdOf(req) ?? randomUUID();
  res.on("finish", () => {
    const entry = { ts: new Date().toISOString(), level: LOG_LEVEL_INFO, event: LOG_EVENT_REQUEST, method: req.method, path: req.path, status: res.statusCode };
    const tool = toolNamesOf(req.body);
    if (tool) entry.tool = tool;
    if (req.principalId) entry.principal = req.principalId;
    entry.requestId = req.requestId;
    entry.ms = Date.now() - started;
    log(entry);
  });
  next();
};

/**
 * Build the express app: access log, public health check, bearer authentication and the MCP endpoint.
 * `config` is { host, fleetEnabled, token, fleetCredentials, providers, version, log }; repositories are injected, and so may be
 * the change `notifier` (main.mjs passes one so that shutdown can release pending waits). The state and fleet repositories
 * report their committed writes to it. `buildServer(repository, coordination, fleet, principal, options)` makes the MCP server of
 * one request. Nothing is opened or listened on. /healthz is liveness (no database); /readyz pings every configured repository.
 */
export const createHttpApp = (config, { repository, coordination, fleet, notifier = createChangeNotifier() }, buildServer) => {
  const { host, fleetEnabled, token, fleetCredentials = [], providers, version, workspaceAllowlist = null } = config;
  const log = config.log ?? writeStderrLine;
  if (!workspaceAllowlist) log({ ts: new Date().toISOString(), level: LOG_LEVEL_WARN, event: LOG_EVENT_UNRESTRICTED, message: UNRESTRICTED_MESSAGE });
  repository.onCommit = (id) => notifier.notify(WAIT_SCOPE.STATE, id);
  if (fleet) fleet.onCommit = (id) => notifier.notify(WAIT_SCOPE.FLEET, id);
  const principalFor = (authorization) => fleetCredentials.find((entry) => equalToken(authorization, `${BEARER_PREFIX}${entry.token}`));
  const app = createMcpExpressApp({ host });
  app.use(accessLog(log));
  app.get("/healthz", (req, res) => res.status(200).json({ ok: true }));
  app.get("/readyz", async (req, res) => {
    try {
      for (const repo of [repository, coordination, fleet]) await repo?.ping?.();
      res.status(200).json({ ready: true });
    } catch (error) {
      writeStderrLine({ ts: new Date().toISOString(), level: LOG_LEVEL_ERROR, event: LOG_EVENT_NOT_READY, name: error?.name, code: error?.code });
      res.status(503).json({ ready: false });
    }
  });
  app.use((req, res, next) => {
    if (fleetEnabled) {
      const principal = principalFor(req.headers.authorization ?? "");
      if (!principal) return res.status(401).json({ error: "unauthorized" });
      req.fleetPrincipal = { id: principal.id, role: principal.role };
      req.principalId = principal.id;
      return next();
    }
    if (!token || equalToken(req.headers.authorization ?? "", `${BEARER_PREFIX}${token}`)) {
      req.principalId = SINGLE_TOKEN_PRINCIPAL;
      return next();
    }
    res.status(401).json({ error: "unauthorized" });
  });
  app.post("/mcp", async (req, res) => {
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // A client that disconnects ends its pending workspace_wait instead of holding it until waitMs.
    const disconnected = new AbortController();
    const allowedWorkspaces = allowedWorkspacesOf(workspaceAllowlist, req.principalId);
    const access = { principal: req.principalId, allowedWorkspaces };
    const options = { providers, version, requestId: req.requestId, access, log, notifier, signal: disconnected.signal };
    const server = buildServer(repository, coordination, fleet, req.fleetPrincipal ?? null, options);
    // The server and its transport belong to this request alone: release both once the response has ended or the client is gone.
    res.once("close", () => {
      disconnected.abort();
      server.close().catch(ignoreCloseError);
      transport.close().catch(ignoreCloseError);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  return app;
};
