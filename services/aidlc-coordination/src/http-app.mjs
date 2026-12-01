/**
 * The HTTP layer of the coordination service: access log, health checks, host check, bearer authentication, request limits,
 * request parsing and the lifecycle of the per-request MCP transport. Which tools exist is not decided here: the caller injects
 * `buildServer`.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { createChangeNotifier } from "./change-notifier.mjs";
import { SINGLE_TOKEN_PRINCIPAL, allowedWorkspacesOf } from "./access.mjs";
import { MIN_FLEET_TOKEN_LENGTH, WAIT_SCOPE } from "./constants/index.mjs";
import { RateLimitedError } from "./errors.mjs";
import { METRICS_CONTENT_TYPE, OUTCOME_RATE_LIMITED, ROLE_SINGLE, createMetrics } from "./metrics.mjs";
import { DEFAULT_MAX_CONCURRENT_WAITS, DEFAULT_RATE_LIMIT_PER_MINUTE, createConcurrencyGate, createRateLimiter } from "./rate-limit.mjs";
import { LOG_LEVEL_ERROR, writeStderrLine } from "./stderr-log.mjs";
import { HEARTBEAT_TOOL_ROLES } from "./tools/fleet.mjs";
import { failure, internalErrorMessage } from "./tools/support.mjs";

const LOG_EVENT_NOT_READY = "not_ready";
const LOG_EVENT_REQUEST = "http_request";
const LOG_EVENT_REQUEST_FAILED = "http_request_failed";
const LOG_EVENT_RATE_LIMITED = "rate_limited";
const LOG_EVENT_SHORT_TOKEN = "single_token_short";
const LOG_EVENT_UNRESTRICTED = "workspace_access_unrestricted";
const LOG_LEVEL_INFO = "info";
const LOG_LEVEL_WARN = "warn";
const UNRESTRICTED_MESSAGE = "workspace access is unrestricted: every credential may use every workspace (set MCP_WORKSPACE_ALLOWLIST to limit it)";
const SHORT_TOKEN_MESSAGE = `the shared token is shorter than ${MIN_FLEET_TOKEN_LENGTH} characters; use a longer one (fleet tokens need that length)`;
const TOOL_CALL_METHOD = "tools/call";
const TOOL_NAME_MAX_CHARS = 128;
const REQUEST_ID_HEADER = "x-request-id";
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const BEARER_PREFIX = "Bearer ";
const MCP_PATH = "/mcp";
const METRICS_PATH = "/metrics";
const CONTENT_TYPE_HEADER = "Content-Type";
const LOG_STACK_MAX_CHARS = 4000;
const RETRY_AFTER_HEADER = "Retry-After";
const ALLOW_HEADER = "Allow";
const MS_PER_SECOND = 1000;
const HOST_PORT_SEPARATOR = ":";
const IPV6_END = "]";
/** How long /readyz waits for the repositories to answer a ping before it answers 503. */
export const DEFAULT_READY_TIMEOUT_MS = 2000;
const IPV6_START = "[";

/** Largest JSON request body the app parses (the default of the JSON body parser, now named). */
export const JSON_BODY_LIMIT = "100kb";

const HTTP_STATUS = Object.freeze({
  OK: 200,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  METHOD_NOT_ALLOWED: 405,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  TOO_MANY_REQUESTS: 429,
  INTERNAL: 500,
  CLIENT_ERROR_MIN: 400,
  SERVER_ERROR_MIN: 500,
});
const JSON_RPC_ERROR = Object.freeze({ PARSE: -32700, INVALID_REQUEST: -32600, INTERNAL: -32603, SERVER: -32000 });
const BODY_PARSER_ERROR_TYPE = Object.freeze({
  PARSE_FAILED: "entity.parse.failed",
  TOO_LARGE: "entity.too.large",
  ENCODING_UNSUPPORTED: "encoding.unsupported",
  CHARSET_UNSUPPORTED: "charset.unsupported",
});
/** Lease renewals draw from their own bucket, this many times the size of the request bucket, so a refused renewal never ends a lease. */
const HEARTBEAT_BUCKET_FACTOR = 10;

const equalToken = (left, right) => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Whether `authorization` equals the bearer header of any token; every token is compared, whatever the outcome. */
const matchesAnyToken = (authorization, tokens) => {
  let matched = false;
  for (const token of tokens) matched = equalToken(authorization, `${BEARER_PREFIX}${token}`) || matched;
  return matched;
};

const ignoreCloseError = () => {};

/** The JSON-RPC error body of a request that failed before it reached a tool. */
const rpcError = (code, message, id = null) => ({ jsonrpc: "2.0", error: { code, message }, id });

/** The host name of a `host[:port]` value (an IPv6 address keeps its brackets), in lower case. */
export const hostnameOf = (value) => {
  const lower = value.toLowerCase();
  if (lower.startsWith(IPV6_START)) return lower.slice(0, lower.indexOf(IPV6_END) + 1);
  return lower.split(HOST_PORT_SEPARATOR)[0];
};

/** Whether a `Host` value is malformed: a bracketed IPv6 address without its closing bracket. */
const hasUnclosedBracket = (value) => value.startsWith(IPV6_START) && !value.includes(IPV6_END);

const hasPort = (value) => (value.startsWith(IPV6_START) ? value.includes(`${IPV6_END}${HOST_PORT_SEPARATOR}`) : value.includes(HOST_PORT_SEPARATOR));

/** Whether the `Host` header value is one of the allowed `host[:port]` entries (an entry without a port allows any port). */
const hostAllowed = (hostHeader, allowedHosts) => {
  if (typeof hostHeader !== "string" || hostHeader === "") return false;
  const lower = hostHeader.toLowerCase();
  if (hasUnclosedBracket(lower)) return false;
  return allowedHosts.some((entry) => (hasPort(entry) ? entry === lower : entry === hostnameOf(lower)));
};

/** The request id a client sent, when it has the accepted shape. */
const requestIdOf = (req) => {
  const header = req.headers[REQUEST_ID_HEADER];
  return typeof header === "string" && REQUEST_ID_PATTERN.test(header) ? header : undefined;
};

/** The tool calls of a parsed JSON-RPC body (one message or a batch). */
const toolCallsOf = (body) => (Array.isArray(body) ? body : [body]).filter((message) => message?.method === TOOL_CALL_METHOD);

/** The names of the tools a JSON-RPC body calls (the parsed body only: no arguments, no re-reading of the stream), comma separated. */
const toolNamesOf = (body) => {
  const names = toolCallsOf(body)
    .filter((message) => typeof message.params?.name === "string")
    .map((message) => message.params.name.slice(0, TOOL_NAME_MAX_CHARS));
  return names.length > 0 ? names.join(",") : undefined;
};

/** The only message of a body that is exactly one tool call carrying an id, otherwise undefined. */
const singleToolCallOf = (body) => {
  const calls = toolCallsOf(body);
  return !Array.isArray(body) && calls.length === 1 && calls[0].id !== undefined ? calls[0] : undefined;
};

/** How many tokens a body costs: one per JSON-RPC message, so a batch cannot hide many calls behind one request. */
const requestCost = (body) => (Array.isArray(body) ? Math.max(1, body.length) : 1);

/**
 * Whether a body is a lease renewal the caller may make: exactly one `tools/call` (never a batch) of a heartbeat tool that is
 * registered for the caller's mode and role. An unknown tool, a fleet tool in single-token mode and a tool of another role are charged.
 */
const isHeartbeatCall = (body, fleetPrincipal) => {
  if (Array.isArray(body) || !fleetPrincipal) return false;
  const name = body?.method === TOOL_CALL_METHOD ? body.params?.name : undefined;
  return typeof name === "string" && Object.hasOwn(HEARTBEAT_TOOL_ROLES, name) && HEARTBEAT_TOOL_ROLES[name] === fleetPrincipal.role;
};

/** The status, JSON-RPC code and message of a failure raised before a tool ran, when its text is safe to show; else undefined. */
const preToolFailure = (error) => {
  switch (error?.type) {
    case BODY_PARSER_ERROR_TYPE.PARSE_FAILED:
      return { status: HTTP_STATUS.BAD_REQUEST, code: JSON_RPC_ERROR.PARSE, message: "Parse error: the request body is not valid JSON" };
    case BODY_PARSER_ERROR_TYPE.TOO_LARGE:
      return { status: HTTP_STATUS.PAYLOAD_TOO_LARGE, code: JSON_RPC_ERROR.INVALID_REQUEST, message: `Request body is larger than ${JSON_BODY_LIMIT}` };
    case BODY_PARSER_ERROR_TYPE.ENCODING_UNSUPPORTED:
    case BODY_PARSER_ERROR_TYPE.CHARSET_UNSUPPORTED:
      return { status: HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, code: JSON_RPC_ERROR.INVALID_REQUEST, message: "Unsupported request encoding" };
    default:
      break;
  }
  const status = error?.status ?? error?.statusCode;
  const isClientError = Number.isInteger(status) && status >= HTTP_STATUS.CLIENT_ERROR_MIN && status < HTTP_STATUS.SERVER_ERROR_MIN;
  return isClientError ? { status, code: JSON_RPC_ERROR.INVALID_REQUEST, message: "Invalid request" } : undefined;
};

/** One structured access-log entry per finished request, through the injected `log`. */
const accessLog = (log, metrics) => (req, res, next) => {
  const started = Date.now();
  req.requestId = requestIdOf(req) ?? randomUUID();
  res.on("finish", () => {
    metrics.recordHttpRequest(res.statusCode);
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

/** Refuse a request whose `Host` header is not one of the allowed `host[:port]` values. */
const hostCheck = (allowedHosts) => (req, res, next) => {
  if (hostAllowed(req.headers.host, allowedHosts)) return next();
  return res.status(HTTP_STATUS.FORBIDDEN).json(rpcError(JSON_RPC_ERROR.SERVER, "Invalid Host header"));
};

/**
 * The answer to a request over the rate limit. A single tool call gets a JSON-RPC result carrying the tool error
 * `RATE_LIMITED` (HTTP 200, so the client surfaces its `code`); anything else gets HTTP 429 with a JSON-RPC error. Both carry `Retry-After`.
 */
const rateLimitedResponse = (req, res, retryAfterMs) => {
  res.set(RETRY_AFTER_HEADER, String(Math.ceil(retryAfterMs / MS_PER_SECOND)));
  const call = singleToolCallOf(req.body);
  if (call) return res.status(HTTP_STATUS.OK).json({ jsonrpc: "2.0", id: call.id, result: failure(new RateLimitedError(retryAfterMs), req.requestId) });
  return res.status(HTTP_STATUS.TOO_MANY_REQUESTS).json(rpcError(JSON_RPC_ERROR.SERVER, new RateLimitedError(retryAfterMs).message));
};

/** Charge a request to the authenticated principal (one token per JSON-RPC message; lease renewals to their own larger bucket); /healthz and /readyz are registered before it and never reach it. */
const rateLimit = (limiter, heartbeatLimiter, log, metrics) => (req, res, next) => {
  const verdict = isHeartbeatCall(req.body, req.fleetPrincipal) ? heartbeatLimiter.take(req.principalId) : limiter.take(req.principalId, requestCost(req.body));
  if (verdict.allowed) return next();
  const role = req.fleetPrincipal?.role ?? ROLE_SINGLE;
  for (const message of toolCallsOf(req.body)) metrics.recordToolCall({ tool: message.params?.name, role, outcome: OUTCOME_RATE_LIMITED });
  log({
    ts: new Date().toISOString(),
    level: LOG_LEVEL_WARN,
    event: LOG_EVENT_RATE_LIMITED,
    principal: req.principalId,
    retryAfterMs: verdict.retryAfterMs,
    requestId: req.requestId,
  });
  return rateLimitedResponse(req, res, verdict.retryAfterMs);
};

/**
 * The last middleware of /mcp: a failure before a tool ran (malformed JSON, an oversized body, an unexpected throw) becomes a
 * JSON-RPC error with a fitting status instead of an HTML page. Only failures of known shape show text; any other failure is
 * logged in full and answered with the request id.
 */
const mcpErrorHandler = (log) => (error, req, res, next) => {
  if (res.headersSent) return next(error);
  req.requestId ??= requestIdOf(req) ?? randomUUID();
  const known = preToolFailure(error);
  const status = known?.status ?? HTTP_STATUS.INTERNAL;
  const path = `${req.baseUrl}${req.path}`;
  const entry = { ts: new Date().toISOString(), level: LOG_LEVEL_ERROR, event: LOG_EVENT_REQUEST_FAILED, method: req.method, path, status };
  if (req.principalId) entry.principal = req.principalId;
  entry.requestId = req.requestId;
  if (!known) {
    entry.errorName = error?.name;
    entry.message = String(error?.message);
    if (typeof error?.stack === "string") entry.stack = error.stack.slice(0, LOG_STACK_MAX_CHARS);
  }
  log(entry);
  const body = known
    ? rpcError(known.code, known.message)
    : rpcError(JSON_RPC_ERROR.INTERNAL, internalErrorMessage(req.requestId));
  return res.status(status).json(body);
};

/**
 * Build the express app: access log, public health check, host check, bearer authentication, request limits and the MCP endpoint.
 * `config` is { host, fleetEnabled, token, tokens, fleetCredentials, providers, version, log, workspaceAllowlist, allowedHosts,
 * rateLimitPerMinute, maxConcurrentWaits, metricsPublic, metrics, now }; `tokens` (default `[token]`) are the accepted shared tokens and a
 * fleet credential may carry `tokens` too; `allowedHosts` limits the `Host` header (unset: the SDK's localhost check only); the two limits default to
 * 600 requests a minute and 16 concurrent waits per principal (0 disables each) and `now` is the limiter's clock. Repositories are
 * injected, and so may be the change `notifier` (main.mjs passes one so that shutdown can release pending waits). The state and
 * fleet repositories report their committed writes to it. `buildServer(repository, coordination, fleet, principal, options)` makes
 * the MCP server of one request. Nothing is opened or listened on. /healthz is liveness (no database); /readyz pings every
 * configured repository. /metrics (Prometheus text) needs the same bearer authentication as /mcp unless `metricsPublic` is set; it is never
 * rate limited, and `metrics` (default: a new registry) is the registry it renders.
 */
export const createHttpApp = (config, { repository, coordination, fleet, notifier = createChangeNotifier() }, buildServer) => {
  const { host, fleetEnabled, token, fleetCredentials = [], providers, version, workspaceAllowlist = null, allowedHosts = null } = config;
  const { metricsPublic = false } = config;
  const { rateLimitPerMinute = DEFAULT_RATE_LIMIT_PER_MINUTE, maxConcurrentWaits = DEFAULT_MAX_CONCURRENT_WAITS, now = Date.now } = config;
  const { readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS } = config;
  const tokens = config.tokens ?? (token ? [token] : []);
  const log = config.log ?? writeStderrLine;
  const metrics = config.metrics ?? createMetrics();
  const limiter = createRateLimiter({ perMinute: rateLimitPerMinute, now });
  const heartbeatLimiter = createRateLimiter({ perMinute: rateLimitPerMinute * HEARTBEAT_BUCKET_FACTOR, now });
  const waitGate = createConcurrencyGate({ max: maxConcurrentWaits });
  if (!workspaceAllowlist) log({ ts: new Date().toISOString(), level: LOG_LEVEL_WARN, event: LOG_EVENT_UNRESTRICTED, message: UNRESTRICTED_MESSAGE });
  if (!fleetEnabled && tokens.some((value) => value.length < MIN_FLEET_TOKEN_LENGTH)) {
    log({ ts: new Date().toISOString(), level: LOG_LEVEL_WARN, event: LOG_EVENT_SHORT_TOKEN, message: SHORT_TOKEN_MESSAGE });
  }
  repository.onCommit = (id) => notifier.notify(WAIT_SCOPE.STATE, id);
  if (fleet) fleet.onCommit = (id) => notifier.notify(WAIT_SCOPE.FLEET, id);
  const principalFor = (authorization) => {
    let found;
    for (const entry of fleetCredentials) {
      if (matchesAnyToken(authorization, entry.tokens ?? [entry.token])) found ??= entry;
    }
    return found;
  };
  const hostEntries = allowedHosts?.map((entry) => entry.toLowerCase()) ?? null;
  const app = createMcpExpressApp({ host, jsonLimit: JSON_BODY_LIMIT, ...(hostEntries ? { allowedHosts: hostEntries.map(hostnameOf) } : {}) });
  app.use(accessLog(log, metrics));
  if (hostEntries) app.use(hostCheck(hostEntries));
  app.get("/healthz", (req, res) => res.status(HTTP_STATUS.OK).json({ ok: true }));
  app.get("/readyz", async (req, res) => {
    let timer;
    try {
      const timedOut = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("readiness check timed out")), readyTimeoutMs);
      });
      const pings = Promise.all([repository, coordination, fleet].map((repo) => repo?.ping?.()));
      pings.catch(ignoreCloseError); // a ping still pending after the timeout must not become an unhandled rejection
      await Promise.race([pings, timedOut]);
      res.status(HTTP_STATUS.OK).json({ ready: true });
    } catch (error) {
      writeStderrLine({ ts: new Date().toISOString(), level: LOG_LEVEL_ERROR, event: LOG_EVENT_NOT_READY, name: error?.name, code: error?.code });
      res.status(503).json({ ready: false });
    } finally {
      clearTimeout(timer);
    }
  });
  const serveMetrics = (req, res) => {
    res.statusCode = HTTP_STATUS.OK;
    res.setHeader(CONTENT_TYPE_HEADER, METRICS_CONTENT_TYPE);
    res.end(metrics.render());
  };
  if (metricsPublic) app.get(METRICS_PATH, serveMetrics);
  app.use((req, res, next) => {
    if (fleetEnabled) {
      const principal = principalFor(req.headers.authorization ?? "");
      if (!principal) return res.status(HTTP_STATUS.UNAUTHORIZED).json({ error: "unauthorized" });
      req.fleetPrincipal = { id: principal.id, role: principal.role };
      req.principalId = principal.id;
      return next();
    }
    if (tokens.length === 0 || matchesAnyToken(req.headers.authorization ?? "", tokens)) {
      req.principalId = SINGLE_TOKEN_PRINCIPAL;
      return next();
    }
    return res.status(HTTP_STATUS.UNAUTHORIZED).json({ error: "unauthorized" });
  });
  if (!metricsPublic) app.get(METRICS_PATH, serveMetrics);
  app.post(MCP_PATH, rateLimit(limiter, heartbeatLimiter, log, metrics), async (req, res) => {
    const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // A client that disconnects ends its pending workspace_wait instead of holding it until waitMs.
    const disconnected = new AbortController();
    const allowedWorkspaces = allowedWorkspacesOf(workspaceAllowlist, req.principalId);
    const access = { principal: req.principalId, allowedWorkspaces, waitGate };
    const limits = { rateLimitPerMinute, maxConcurrentWaits };
    const options = { providers, version, requestId: req.requestId, access, log, notifier, signal: disconnected.signal, limits, metrics };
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
  app.all(MCP_PATH, (req, res) => {
    res.set(ALLOW_HEADER, "POST");
    res.status(HTTP_STATUS.METHOD_NOT_ALLOWED).json(rpcError(JSON_RPC_ERROR.SERVER, "Method not allowed"));
  });
  app.use(MCP_PATH, mcpErrorHandler(log));
  return app;
};
