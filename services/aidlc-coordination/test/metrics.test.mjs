import assert from "node:assert/strict";
import test from "node:test";
import { LATENCY_BUCKETS_SECONDS, METRICS_CONTENT_TYPE, createMetrics, escapeLabelValue, outcomeOfCode } from "../src/metrics.mjs";
import { loadConfig } from "../src/config.mjs";
import { FLEET_TOKENS, SINGLE_TOKEN, startApp } from "./app-harness.mjs";

const SAMPLE_PATTERN = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})? (\S+)$/;
const LABEL_PATTERN = /([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/y;
const FAMILY_TYPES = ["counter", "histogram"];
const MINUTE_MS = 60000;

const unescape = (value) => value.replace(/\\(.)/g, (_, char) => (char === "n" ? "\n" : char));

/** Parse the label block of a sample; throws on anything that is not `name="value"` pairs separated by commas. */
const parseLabels = (text = "") => {
  const labels = {};
  LABEL_PATTERN.lastIndex = 0;
  while (LABEL_PATTERN.lastIndex < text.length) {
    const match = LABEL_PATTERN.exec(text);
    assert.ok(match, `invalid label block: ${text}`);
    labels[match[1]] = unescape(match[2]);
    if (LABEL_PATTERN.lastIndex < text.length) {
      assert.equal(text[LABEL_PATTERN.lastIndex], ",", `labels are comma separated: ${text}`);
      LABEL_PATTERN.lastIndex += 1;
    }
  }
  return labels;
};

/** A small parser and validator of the text exposition format: every sample belongs to a typed family and has a numeric value. */
const parseExposition = (text) => {
  assert.ok(text.endsWith("\n"), "the exposition ends with a line feed");
  const families = new Map();
  const samples = [];
  for (const line of text.slice(0, -1).split("\n")) {
    assert.notEqual(line, "", "no blank lines");
    const meta = /^# (HELP|TYPE) (\S+) (.+)$/.exec(line);
    if (meta) {
      const family = families.get(meta[2]) ?? {};
      if (meta[1] === "TYPE") {
        assert.ok(FAMILY_TYPES.includes(meta[3]), `known type: ${meta[3]}`);
        family.type = meta[3];
      } else family.help = meta[3];
      families.set(meta[2], family);
      continue;
    }
    const match = SAMPLE_PATTERN.exec(line);
    assert.ok(match, `a sample line: ${line}`);
    const value = Number(match[3]);
    assert.ok(Number.isFinite(value), `a numeric value: ${line}`);
    samples.push({ name: match[1], labels: parseLabels(match[2]), value });
  }
  for (const sample of samples) {
    const base = sample.name.replace(/_(bucket|sum|count)$/, "");
    const family = families.get(sample.name) ?? families.get(base);
    assert.ok(family?.type, `sample ${sample.name} has a declared type`);
    if (families.has(sample.name)) assert.equal(family.type, "counter");
    else assert.equal(family.type, "histogram");
  }
  for (const [name, family] of families) assert.ok(family.type && family.help, `${name} has HELP and TYPE`);
  return { families, samples };
};

const valueOf = (samples, name, labels) =>
  samples.find((sample) => sample.name === name && Object.entries(labels).every(([key, value]) => sample.labels[key] === value))?.value;

const bucketCounts = (samples, labels) =>
  samples
    .filter((sample) => sample.name === "aidlc_tool_call_duration_seconds_bucket" && Object.entries(labels).every(([k, v]) => sample.labels[k] === v))
    .map((sample) => [sample.labels.le, sample.value]);

const scrape = (app, token) => fetch(new URL("/metrics", app.url), token ? { headers: { authorization: `Bearer ${token}` } } : {});

test("label values escape backslash, double quote and line feed", () => {
  assert.equal(escapeLabelValue('a\\b"c\nd'), 'a\\\\b\\"c\\nd');
  const metrics = createMetrics();
  metrics.recordToolCall({ tool: "state_get", role: 'we"ird\\\nrole', outcome: "ok", seconds: 0 });
  const { samples } = parseExposition(metrics.render());
  const sample = samples.find((entry) => entry.name === "aidlc_tool_calls_total");
  assert.equal(sample.labels.role, 'we"ird\\\nrole', "the escaped value parses back to the original");
});

test("a tool name that is not a tool of the service is reported as unknown", () => {
  const metrics = createMetrics();
  metrics.recordToolCall({ tool: "workspace-secret/../x", role: "lead", outcome: "rate_limited" });
  metrics.recordToolCall({ tool: undefined, role: "lead", outcome: "rate_limited" });
  const { samples } = parseExposition(metrics.render());
  assert.equal(valueOf(samples, "aidlc_tool_calls_total", { tool: "unknown", outcome: "rate_limited", role: "lead" }), 2);
  assert.ok(!metrics.render().includes("secret"));
});

test("the rate-limit code is reported under its own outcome name and other codes unchanged", () => {
  assert.equal(outcomeOfCode("RATE_LIMITED"), "rate_limited");
  assert.equal(outcomeOfCode("STATE_ERROR"), "STATE_ERROR");
});

test("histogram buckets are cumulative, inclusive of their bound, and end with +Inf, sum and count", () => {
  const metrics = createMetrics();
  for (const seconds of [0.001, 0.005, 0.3, 20]) metrics.recordToolCall({ tool: "state_get", role: "single", outcome: "ok", seconds });
  const { samples } = parseExposition(metrics.render());
  const labels = { tool: "state_get", outcome: "ok", role: "single" };
  const buckets = bucketCounts(samples, labels);
  assert.deepEqual(buckets.map(([le]) => le), [...LATENCY_BUCKETS_SECONDS.map(String), "+Inf"]);
  assert.deepEqual(Object.fromEntries(buckets), {
    0.005: 2, 0.01: 2, 0.025: 2, 0.05: 2, 0.1: 2, 0.25: 2, 0.5: 3, 1: 3, 2.5: 3, 5: 3, 10: 3, 15: 3, "+Inf": 4,
  });
  assert.equal(valueOf(samples, "aidlc_tool_call_duration_seconds_count", labels), 4);
  assert.equal(valueOf(samples, "aidlc_tool_call_duration_seconds_sum", labels), 20.306);
});

test("after a known sequence of calls the counters, histograms and HTTP classes match (including a failure and a rate-limited call)", async () => {
  let time = 1000000;
  const app = await startApp({ config: { rateLimitPerMinute: 5, now: () => time } });
  try {
    for (let index = 0; index < 2; index += 1) assert.equal((await app.call(SINGLE_TOKEN, "state_get", { workspace: "secret-workspace" })).isError, false);
    const missing = await app.call(SINGLE_TOKEN, "task_get", { workspace: "secret-workspace", taskId: "secret-task", clientProjectRoot: "/p" });
    assert.equal(missing.value.code, "STATE_ERROR");
    assert.equal((await app.call(SINGLE_TOKEN, "service_info", {})).isError, false);
    assert.equal((await app.call(SINGLE_TOKEN, "state_get", { workspace: "secret-workspace" })).isError, false);
    const limited = await app.call(SINGLE_TOKEN, "state_get", { workspace: "secret-workspace" });
    assert.equal(limited.value.code, "RATE_LIMITED");
    assert.equal((await app.rpc("wrong-token", "tools/list", {})).httpStatus, 401);
    assert.equal((await scrape(app)).status, 401, "the scrape needs credentials");
    time += MINUTE_MS;

    const response = await scrape(app, SINGLE_TOKEN);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), METRICS_CONTENT_TYPE);
    const text = await response.text();
    const { samples, families } = parseExposition(text);
    assert.deepEqual([...families.keys()].sort(), ["aidlc_http_requests_total", "aidlc_tool_call_duration_seconds", "aidlc_tool_calls_total"]);

    const calls = (tool, outcome) => valueOf(samples, "aidlc_tool_calls_total", { tool, outcome, role: "single" });
    assert.equal(calls("state_get", "ok"), 3);
    assert.equal(calls("state_get", "rate_limited"), 1);
    assert.equal(calls("task_get", "STATE_ERROR"), 1);
    assert.equal(calls("service_info", "ok"), 1);
    assert.equal(samples.filter((sample) => sample.name === "aidlc_tool_calls_total").length, 4);

    for (const [tool, outcome, count] of [["state_get", "ok", 3], ["task_get", "STATE_ERROR", 1], ["service_info", "ok", 1], ["state_get", "rate_limited", 1]]) {
      const labels = { tool, outcome, role: "single" };
      const buckets = bucketCounts(samples, labels);
      assert.equal(buckets.at(-1)[0], "+Inf");
      assert.equal(buckets.at(-1)[1], count, `${tool}/${outcome}: the +Inf bucket is the count`);
      assert.equal(valueOf(samples, "aidlc_tool_call_duration_seconds_count", labels), count);
      assert.ok(buckets.every(([, value], index) => index === 0 || value >= buckets[index - 1][1]), "buckets never decrease");
      assert.ok(valueOf(samples, "aidlc_tool_call_duration_seconds_sum", labels) >= 0);
    }
    assert.equal(valueOf(samples, "aidlc_http_requests_total", { class: "2xx" }), 6);
    assert.equal(valueOf(samples, "aidlc_http_requests_total", { class: "4xx" }), 2, "the wrong token and the unauthenticated scrape");
    for (const secret of ["secret-workspace", "secret-task", SINGLE_TOKEN, "wrong-token"]) assert.ok(!text.includes(secret), `${secret} is not exposed`);
  } finally {
    await app.stop();
  }
});

test("fleet mode labels calls with the credential's role, never its name or token", async () => {
  const app = await startApp({ fleetMode: true });
  try {
    const denied = await app.call(FLEET_TOKENS.w1, "feature_apply", { workspace: "w", expectedRevision: 0, idempotencyKey: "k", feature: {} });
    assert.equal(denied.value.code, "STATE_ERROR");
    assert.equal((await app.call(FLEET_TOKENS.lead, "fleet_get", { workspace: "w" })).isError, false);
    const text = await (await scrape(app, FLEET_TOKENS.reviewer)).text();
    const { samples } = parseExposition(text);
    assert.equal(valueOf(samples, "aidlc_tool_calls_total", { tool: "feature_apply", outcome: "STATE_ERROR", role: "worker" }), 1);
    assert.equal(valueOf(samples, "aidlc_tool_calls_total", { tool: "fleet_get", outcome: "ok", role: "lead" }), 1);
    for (const token of Object.values(FLEET_TOKENS)) assert.ok(!text.includes(token), "no token is exposed");
    assert.ok(!text.includes('"w1"') && !text.includes('"qa"'), "credential names that are not roles are not exposed");
  } finally {
    await app.stop();
  }
});

test("a missing or wrong credential gets 401 on /metrics in single-token and fleet mode", async () => {
  for (const [fleetMode, token] of [[false, SINGLE_TOKEN], [true, FLEET_TOKENS.lead]]) {
    const app = await startApp({ fleetMode });
    try {
      assert.equal((await scrape(app)).status, 401);
      assert.equal((await scrape(app, "wrong-token")).status, 401);
      assert.equal((await scrape(app, token)).status, 200);
    } finally {
      await app.stop();
    }
  }
});

test("/metrics is not charged to the rate limit and stays reachable when a principal is limited", async () => {
  const app = await startApp({ config: { rateLimitPerMinute: 1 } });
  try {
    assert.equal((await app.call(SINGLE_TOKEN, "state_get", { workspace: "w" })).isError, false);
    assert.equal((await app.call(SINGLE_TOKEN, "state_get", { workspace: "w" })).value.code, "RATE_LIMITED");
    for (let index = 0; index < 5; index += 1) assert.equal((await scrape(app, SINGLE_TOKEN)).status, 200);
  } finally {
    await app.stop();
  }
});

test("with metricsPublic set /metrics needs no credential", async () => {
  const app = await startApp({ fleetMode: true, config: { metricsPublic: true } });
  try {
    assert.equal((await scrape(app)).status, 200);
    assert.equal((await fetch(new URL("/mcp", app.url), { method: "POST" })).status, 401, "/mcp stays protected");
  } finally {
    await app.stop();
  }
});

test("MCP_METRICS_PUBLIC is off by default and validated strictly", () => {
  assert.equal(loadConfig({}).metricsPublic, false);
  assert.equal(loadConfig({ MCP_METRICS_PUBLIC: "0" }).metricsPublic, false);
  assert.equal(loadConfig({ MCP_METRICS_PUBLIC: "1" }).metricsPublic, true);
  for (const bad of ["true", "yes", "2", " 1", "01"]) {
    assert.throws(() => loadConfig({ MCP_METRICS_PUBLIC: bad }), (error) => error.problems?.length === 1 && error.problems[0] === "MCP_METRICS_PUBLIC must be 0 or 1", bad);
  }
});
