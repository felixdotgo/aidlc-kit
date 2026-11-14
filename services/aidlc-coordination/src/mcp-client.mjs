import { randomUUID } from "node:crypto";
import { ENV, MCP_HTTP_TIMEOUT_MS } from "./constants/index.mjs";

const SSE_CONTENT_TYPE = "text/event-stream";
const SSE_DATA_PREFIX = "data:";
const SSE_DONE = "[DONE]";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const ACCEPT_HEADER = `application/json, ${SSE_CONTENT_TYPE}`;
const MCP_TIMEOUT_MIN_MS = 1000;
const MCP_TIMEOUT_MAX_MS = 600000;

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
  if (!profile.unavailable) return fetchImpl(url, request);
  try {
    return await fetchImpl(url, request);
  } catch (error) {
    throw new Error(profile.unavailable(error));
  }
};

const readMessage = async (response, id, profile) => {
  const body = await response.text();
  if (!response.ok) throw new Error(profile.http(response.status, body));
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

/**
 * Call one MCP tool over HTTP (JSON or text/event-stream response) and return its parsed JSON result.
 * Tool errors are thrown with `code` and `current` copied from the tool payload.
 * `profile` selects the error message texts and matching rules (FLEET_PROFILE by default).
 */
export const callTool = async ({
  url,
  token,
  name,
  args = {},
  timeoutMs = MCP_HTTP_TIMEOUT_MS,
  fetchImpl = fetch,
  profile = FLEET_PROFILE
}) => {
  const invalid = typeof url !== "string" || !/^https?:\/\//.test(url) || typeof token !== "string" || !token || typeof name !== "string" || !name;
  if (profile.validateInput && invalid) throw new Error("MCP URL, token, and tool name are required");
  const id = randomUUID();
  const response = await sendRequest({ url, token, name, args, timeoutMs, fetchImpl, id, profile });
  const message = await readMessage(response, id, profile);
  return readToolValue(message, profile);
};
