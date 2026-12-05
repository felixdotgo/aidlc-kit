import { randomUUID } from "node:crypto";
import { ENV, MCP_HTTP_TIMEOUT_MS, SERVICE_ERROR_CODE } from "./constants/index.mjs";

const SSE_CONTENT_TYPE = "text/event-stream";
const SSE_DATA_PREFIX = "data:";
const SSE_DONE = "[DONE]";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const ACCEPT_HEADER = `application/json, ${SSE_CONTENT_TYPE}`;
const MCP_TIMEOUT_MIN_MS = 1000;
const MCP_TIMEOUT_MAX_MS = 600000;

/** Environment variable that allows the fleet token over plain http to a non-loopback host (trusted networks only). */
export const ALLOW_INSECURE_HTTP_ENV = "AIDLC_FLEET_ALLOW_INSECURE_HTTP";
const ALLOW_INSECURE_HTTP_VALUE = "1";
const HTTP_PROTOCOL = "http:";
/** Host names that reach this machine only; `URL` writes the IPv4-mapped loopback address as `[::ffff:7f00:1]`. */
const LOOPBACK_HOST_NAMES = Object.freeze(["localhost", "localhost.", "[::1]", "0.0.0.0", "[::ffff:7f00:1]"]);
const LOOPBACK_IPV4_PATTERN = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** Largest response body read from the service: far above a full state document (a few KB per task), far below memory risk. */
export const MCP_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Marker set on errors raised by the network layer (connection failure, timeout, aborted body); never on HTTP or tool errors. */
export const TRANSPORT_ERROR_FLAG = "transport";
export const isTransportError = (error) => error?.[TRANSPORT_ERROR_FLAG] === true;
const markTransport = (error) => {
  if (error && typeof error === "object") error[TRANSPORT_ERROR_FLAG] = true;
  return error;
};

/** Retry policy of a refused or momentarily unavailable service: waits are capped, retries are few, and the caller's timeout bounds all. */
export const RETRY_DEFAULT_WAIT_MS = 1000;
export const RETRY_MAX_WAIT_MS = 5000;
export const RETRY_MAX_RETRIES = 3;
const HTTP_TOO_MANY_REQUESTS = 429;
const MS_PER_SECOND = 1000;
const FIRST_ATTEMPT_RETRIES = 0;
const EXHAUSTED_BUDGET_MS = 0;
const RETRY_AFTER_MS_PATTERN = /retry after (\d+) ms/i;
const RETRY_AFTER_SECONDS_PATTERN = /^\d+$/;
/** Tool error codes that mean "the request was not applied, send it again": a rate-limit refusal, and a rolled-back transaction. */
const RETRYABLE_TOOL_CODES = Object.freeze([SERVICE_ERROR_CODE.RATE_LIMITED, SERVICE_ERROR_CODE.UNAVAILABLE]);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isLoopbackHost = (hostname) => LOOPBACK_HOST_NAMES.includes(hostname) || LOOPBACK_IPV4_PATTERN.test(hostname);

/**
 * The single guard that runs right before a request carries the bearer token: https is required unless the host is
 * loopback or `AIDLC_FLEET_ALLOW_INSECURE_HTTP=1`; URLs with embedded credentials are refused. An unparsable URL is left to fetch.
 */
export const assertTokenTransportAllowed = (url, env = process.env) => {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.username || parsed.password) throw new Error("Refusing a fleet URL with embedded credentials; pass the token via AIDLC_FLEET_TOKEN");
  if (parsed.protocol !== HTTP_PROTOCOL || isLoopbackHost(parsed.hostname) || env[ALLOW_INSECURE_HTTP_ENV] === ALLOW_INSECURE_HTTP_VALUE) return;
  throw new Error(`Refusing to send the fleet token over plain http to ${parsed.hostname}; use an https URL, or set ${ALLOW_INSECURE_HTTP_ENV}=1 for a trusted network`);
};

/**
 * The HTTP timeout of MCP calls from `AIDLC_MCP_TIMEOUT_MS` (integer 1000-600000), or the default when unset.
 * Call it once where a client is created and pass the result as `timeoutMs`; an invalid value throws a clear error.
 */
export function resolveMcpTimeoutMs(env = process.env) {
  const raw = env[ENV.AIDLC_MCP_TIMEOUT_MS];
  if (raw === undefined || String(raw).trim() === "") return MCP_HTTP_TIMEOUT_MS;
  const value = Number(raw);
  if (!/^\d+$/.test(String(raw).trim()) || !Number.isSafeInteger(value) || value < MCP_TIMEOUT_MIN_MS || value > MCP_TIMEOUT_MAX_MS) {
    throw new Error(`${ENV.AIDLC_MCP_TIMEOUT_MS} must be an integer from ${MCP_TIMEOUT_MIN_MS} to ${MCP_TIMEOUT_MAX_MS}`);
  }
  return value;
}

/** Message texts and matching rules of the fleet command line client (the default profile). */
export const FLEET_PROFILE = Object.freeze({
  http: (status, body) => `MCP HTTP ${status}: ${body.slice(0, 500)}`,
  unavailable: undefined,
  invalidJson: undefined,
  tooLarge: (limit) => `MCP response is larger than the ${limit} byte limit`,
  noMatch: "MCP response did not contain a matching result",
  rpc: (error) => `MCP ${error.code}: ${error.message}`,
  noText: "MCP tool returned no JSON text",
  invalidToolJson: "MCP tool returned invalid JSON text",
  toolFailed: "MCP tool failed",
  sseNeedsOutcome: true,
  strictPlainId: false,
  validateInput: true
});

/** Message texts and matching rules of the remote state client. */
export const REMOTE_PROFILE = Object.freeze({
  http: (status, body) => `Remote coordination HTTP ${status}: ${body.slice(0, 300)}`,
  unavailable: (error) => `Remote coordination unavailable: ${error.message}`,
  invalidJson: "Remote coordination returned invalid JSON",
  tooLarge: (limit) => `Remote coordination response is larger than the ${limit} byte limit`,
  noMatch: "Remote coordination returned no matching result",
  rpc: (error) => `Remote coordination RPC ${error.code}: ${error.message}`,
  noText: "Remote coordination returned no JSON text",
  invalidToolJson: "Remote coordination returned invalid tool JSON",
  toolFailed: "Remote coordination rejected operation",
  sseNeedsOutcome: false,
  strictPlainId: true,
  validateInput: false
});

const sseEvents = (body) => body.split(/\r?\n\r?\n/).flatMap((block) => {
  const data = block.split(/\r?\n/).filter((line) => line.startsWith(SSE_DATA_PREFIX)).map((line) => line.slice(SSE_DATA_PREFIX.length).trim()).join("\n");
  if (!data || data === SSE_DONE) return [];
  try {
    return [JSON.parse(data)];
  } catch {
    return [];
  }
});

const parseMessage = (body, contentType, id, profile) => {
  if (contentType.includes(SSE_CONTENT_TYPE)) {
    return sseEvents(body).find((event) => event.id === id && (!profile.sseNeedsOutcome || event.result || event.error));
  }
  const parsed = JSON.parse(body);
  return Array.isArray(parsed) ? parsed.find((item) => item.id === id) : parsed;
};

const sendRequest = async ({ url, token, name, args, timeoutMs, fetchImpl, id, profile }) => {
  const request = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: ACCEPT_HEADER,
      "Content-Type": "application/json",
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    signal: AbortSignal.timeout(timeoutMs)
  };
  try {
    return await fetchImpl(url, request);
  } catch (error) {
    if (!profile.unavailable) throw markTransport(error);
    throw markTransport(new Error(profile.unavailable(error)));
  }
};

/** Read the body as text, failing as soon as it exceeds `limit` bytes (by content-length, then while streaming). */
const readBoundedText = async (response, profile, limit = MCP_MAX_RESPONSE_BYTES) => {
  const oversize = new Error(profile.tooLarge(limit));
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {});
    throw oversize;
  }
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      received += chunk.value.byteLength;
      if (received > limit) {
        await reader.cancel().catch(() => {});
        throw oversize;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    throw error === oversize ? error : markTransport(error);
  }
  return text + decoder.decode();
};

const readMessage = async (response, id, profile) => {
  const body = await readBoundedText(response, profile);
  if (!response.ok) {
    const error = new Error(profile.http(response.status, body));
    error.httpStatus = response.status;
    error.retryAfterHeader = response.headers.get("retry-after") ?? undefined;
    error.responseBody = body.slice(0, 500);
    throw error;
  }
  let message;
  try {
    message = parseMessage(body, response.headers.get("content-type") ?? "", id, profile);
  } catch (error) {
    if (!profile.invalidJson) throw error;
    throw new Error(profile.invalidJson);
  }
  if (!message || (profile.strictPlainId && message.id !== id)) throw new Error(profile.noMatch);
  return message;
};

const readToolValue = (message, profile) => {
  if (message.error) throw new Error(profile.rpc(message.error));
  const tool = message.result;
  if (!Array.isArray(tool?.content) || tool.content[0]?.type !== "text") throw new Error(profile.noText);
  let value;
  try {
    value = JSON.parse(tool.content[0].text);
  } catch {
    throw new Error(profile.invalidToolJson);
  }
  if (!tool.isError) return value;
  const error = new Error(value.message ?? value.code ?? profile.toolFailed);
  error.code = value.code;
  error.current = value.current;
  throw error;
};

/** The milliseconds to wait before repeating a request the service refused, or undefined when the failure is not a retryable refusal. */
const retryWaitMs = (error) => {
  const refused = error?.httpStatus === HTTP_TOO_MANY_REQUESTS || RETRYABLE_TOOL_CODES.includes(error?.code);
  if (!refused) return undefined;
  const hinted = RETRY_AFTER_MS_PATTERN.exec(`${error.message} ${error.responseBody ?? ""}`)?.[1];
  const header = RETRY_AFTER_SECONDS_PATTERN.test(error.retryAfterHeader ?? "") ? Number(error.retryAfterHeader) * MS_PER_SECOND : undefined;
  const wait = hinted === undefined ? header ?? RETRY_DEFAULT_WAIT_MS : Number(hinted);
  return Math.min(RETRY_MAX_WAIT_MS, wait);
};

/** The budget still unspent at this moment, counted from the first attempt (the first attempt gets all of `timeoutMs`). */
const timeLeftMs = (timeoutMs, startedAt, now) => timeoutMs - (now() - startedAt);

/**
 * Call one MCP tool over HTTP (JSON or text/event-stream response) and return its parsed JSON result.
 * Tool errors are thrown with `code` and `current` copied from the tool payload.
 * `profile` selects the error message texts and matching rules (FLEET_PROFILE by default).
 * A request the service refused without applying it (tool error `RATE_LIMITED` or `UNAVAILABLE`, or HTTP 429) is sent again after
 * the service's hint (`retry after <n> ms`, else `Retry-After`, else 1000 ms; at most 5000 ms) up to 3 times, with identical arguments
 * (so the idempotency key is unchanged), and never past `timeoutMs` counted from the first attempt; the last refusal is then thrown as is.
 * `sleep` and `now` are injectable for tests.
 */
export const callTool = async ({
  url,
  token,
  name,
  args = {},
  timeoutMs = MCP_HTTP_TIMEOUT_MS,
  fetchImpl = fetch,
  profile = FLEET_PROFILE,
  sleep = defaultSleep,
  now = Date.now
}) => {
  const invalid = typeof url !== "string" || !/^https?:\/\//.test(url) || typeof token !== "string" || !token || typeof name !== "string" || !name;
  if (profile.validateInput && invalid) throw new Error("MCP URL, token, and tool name are required");
  assertTokenTransportAllowed(url);
  const startedAt = now();
  let refusal;
  for (let retries = 0; ; retries += 1) {
    const attemptTimeoutMs = timeLeftMs(timeoutMs, startedAt, now);
    // The wait itself may have overshot; an attempt is never started with an exhausted budget.
    if (retries > FIRST_ATTEMPT_RETRIES && attemptTimeoutMs <= EXHAUSTED_BUDGET_MS) throw refusal;
    const id = randomUUID();
    try {
      const response = await sendRequest({ url, token, name, args, timeoutMs: attemptTimeoutMs, fetchImpl, id, profile });
      const message = await readMessage(response, id, profile);
      return readToolValue(message, profile);
    } catch (error) {
      const waitMs = retries < RETRY_MAX_RETRIES ? retryWaitMs(error) : undefined;
      if (waitMs === undefined || waitMs >= timeLeftMs(timeoutMs, startedAt, now)) throw error;
      refusal = error;
      await sleep(waitMs);
    }
  }
};
