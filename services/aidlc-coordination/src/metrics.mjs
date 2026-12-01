/**
 * In-process metrics of the service: tool-call counters and latency histograms per tool, outcome and role, and HTTP request counts
 * by status class. Nothing is stored outside the process and no dependency is used; `render` writes the Prometheus text exposition
 * (format 0.0.4) by hand. Labels are bounded on purpose: the tool name (a known tool, otherwise "unknown"), the outcome (`ok`, an
 * error code or `rate_limited`), the role and the status class. No workspace, task, principal, token or request text ever becomes a label.
 */
import { MCP_TOOLS, SERVICE_ERROR_CODE } from "./constants/index.mjs";

/** Content type of the exposition body. */
export const METRICS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** Outcome label of a successful tool call, and of a call refused by the rate limit. */
export const OUTCOME_OK = "ok";
export const OUTCOME_RATE_LIMITED = "rate_limited";
/** Tool label of a name that is not a tool of this service. */
export const UNKNOWN_TOOL = "unknown";
/** Role label of a call made with the single shared token, which has no role. */
export const ROLE_SINGLE = "single";

/** Upper bounds, in seconds, of the latency histogram buckets (the +Inf bucket is implicit). */
export const LATENCY_BUCKETS_SECONDS = Object.freeze([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15]);

const METRIC = Object.freeze({
  TOOL_CALLS: "aidlc_tool_calls_total",
  TOOL_DURATION: "aidlc_tool_call_duration_seconds",
  HTTP_REQUESTS: "aidlc_http_requests_total",
});
const HTTP_CLASS_DIVISOR = 100;
const KNOWN_TOOLS = new Set(MCP_TOOLS);
const KEY_SEPARATOR = "\u0000";
const INFINITY_LABEL = "+Inf";

/** A label value in the exposition format: backslash, double quote and line feed are escaped. */
export const escapeLabelValue = (value) => String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

const labelText = (labels) => `{${Object.entries(labels).map(([name, value]) => `${name}="${escapeLabelValue(value)}"`).join(",")}}`;

/** The metric outcome of a failure code: the error code on the wire, the rate-limit code under its own name. */
export const outcomeOfCode = (code) => (code === SERVICE_ERROR_CODE.RATE_LIMITED ? OUTCOME_RATE_LIMITED : code);

/** The HTTP status class label of a status code, such as `2xx`. */
const statusClass = (status) => `${Math.floor(status / HTTP_CLASS_DIVISOR)}xx`;

const numberText = (value) => (Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(12))));

/** Create an empty metrics registry. */
export const createMetrics = () => {
  const toolCalls = new Map();
  const httpRequests = new Map();

  /** Count one finished tool call: `seconds` is its duration; `tool` outside the known tools is reported as "unknown". */
  const recordToolCall = ({ tool, role, outcome, seconds = 0 }) => {
    const labels = { tool: KNOWN_TOOLS.has(tool) ? tool : UNKNOWN_TOOL, outcome, role };
    const key = Object.values(labels).join(KEY_SEPARATOR);
    const entry = toolCalls.get(key) ?? { labels, count: 0, sum: 0, buckets: new Array(LATENCY_BUCKETS_SECONDS.length).fill(0) };
    entry.count += 1;
    entry.sum += seconds;
    LATENCY_BUCKETS_SECONDS.forEach((bound, index) => {
      if (seconds <= bound) entry.buckets[index] += 1;
    });
    toolCalls.set(key, entry);
  };

  /** Count one finished HTTP request by the class of its status. */
  const recordHttpRequest = (status) => {
    const label = statusClass(status);
    httpRequests.set(label, (httpRequests.get(label) ?? 0) + 1);
  };

  const byKey = ([a], [b]) => a.localeCompare(b);
  const sorted = (map) => [...map.entries()].sort(byKey).map(([, value]) => value);

  const renderToolCalls = () => {
    const entries = sorted(toolCalls);
    const lines = [`# HELP ${METRIC.TOOL_CALLS} Tool calls by tool, outcome and role.`, `# TYPE ${METRIC.TOOL_CALLS} counter`];
    for (const { labels, count } of entries) lines.push(`${METRIC.TOOL_CALLS}${labelText(labels)} ${count}`);
    lines.push(`# HELP ${METRIC.TOOL_DURATION} Tool call latency in seconds by tool, outcome and role.`, `# TYPE ${METRIC.TOOL_DURATION} histogram`);
    for (const { labels, count, sum, buckets } of entries) {
      LATENCY_BUCKETS_SECONDS.forEach((bound, index) => {
        lines.push(`${METRIC.TOOL_DURATION}_bucket${labelText({ ...labels, le: numberText(bound) })} ${buckets[index]}`);
      });
      lines.push(`${METRIC.TOOL_DURATION}_bucket${labelText({ ...labels, le: INFINITY_LABEL })} ${count}`);
      lines.push(`${METRIC.TOOL_DURATION}_sum${labelText(labels)} ${numberText(sum)}`);
      lines.push(`${METRIC.TOOL_DURATION}_count${labelText(labels)} ${count}`);
    }
    return lines;
  };

  const renderHttp = () => {
    const lines = [`# HELP ${METRIC.HTTP_REQUESTS} HTTP requests by status class.`, `# TYPE ${METRIC.HTTP_REQUESTS} counter`];
    for (const [label, count] of [...httpRequests.entries()].sort(byKey)) {
      lines.push(`${METRIC.HTTP_REQUESTS}${labelText({ class: label })} ${count}`);
    }
    return lines;
  };

  /** The exposition text of every metric. */
  const render = () => `${[...renderToolCalls(), ...renderHttp()].join("\n")}\n`;

  return { recordToolCall, recordHttpRequest, render };
};
