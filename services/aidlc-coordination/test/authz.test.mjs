import assert from "node:assert/strict";
import test from "node:test";
import { FLEET_TOKENS, LEASE_MS, OWNER, PROJECT_ROOT, ROW_TABLES, SINGLE_TOKEN, count, pre, startApp, upsert } from "./app-harness.mjs";

const NOT_ALLOWED = (workspace) => `Workspace ${workspace} is not allowed for this credential`;
const UNRESTRICTED_EVENT = "workspace_access_unrestricted";
const ALLOWLIST = Object.freeze({ lead: ["w1", "w2"], w1: ["w1"], reviewer: ["w1"], qa: ["w2"] });

// ---- A: workspace allowlist over HTTP ---------------------------------------------------------------------------------

test("single-token mode: the allowlist of the single principal allows and denies workspaces with the role-denial shape", async () => {
  const app = await startApp({ config: { workspaceAllowlist: { single: ["w1"] }, providers: { githubToken: "dummy-github-token" } } });
  try {
    const allowed = await app.call(SINGLE_TOKEN, "state_get", { workspace: "w1" });
    assert.equal(allowed.isError, false);
    assert.equal(allowed.value.workspace, "w1");
    const denied = await app.call(SINGLE_TOKEN, "state_get", { workspace: "other" });
    assert.equal(denied.isError, true);
    assert.deepEqual(denied.value, { code: "STATE_ERROR", message: NOT_ALLOWED("other") });
    assert.equal(count(app.db, "state_workspaces", "other"), 0, "a denied call never reaches the repository");
    for (const [name, args] of [
      ["board_get", { workspace: "other" }],
      ["coordination_events_since", { workspace: "other", cursor: 0 }],
      ["state_events_since", { workspace: "other", cursor: 0 }],
      ["workspace_wait", { workspace: "other", scope: "state", sinceRevision: 0, waitMs: 100 }],
      ["state_apply", { ...pre("other", 0, "k1"), clientProjectRoot: PROJECT_ROOT, command: upsert("T1") }],
    ]) {
      const result = await app.call(SINGLE_TOKEN, name, args);
      assert.deepEqual([result.isError, result.value?.message], [true, NOT_ALLOWED("other")], name);
    }
    const noWorkspace = await app.call(SINGLE_TOKEN, "work_item_request", { provider: "github-issues", reference: "o/r/1", operation: "comment", payload: {} });
    assert.equal(noWorkspace.isError, false, "tools without a workspace argument are not subject to the allowlist");
  } finally {
    await app.stop();
  }
});

test("fleet mode: every role is limited to its own workspaces, and the check runs before any repository access", async () => {
  const app = await startApp({ fleetMode: true, config: { workspaceAllowlist: ALLOWLIST } });
  try {
    const cases = [
      ["lead", FLEET_TOKENS.lead, "w1", "w3", "fleet_get"],
      ["worker w1", FLEET_TOKENS.w1, "w1", "w2", "fleet_get"],
      ["reviewer", FLEET_TOKENS.reviewer, "w1", "w2", "gate_inbox_get"],
      ["named reviewer qa", FLEET_TOKENS.qa, "w2", "w1", "gate_inbox_get"],
    ];
    for (const [label, token, allowed, denied, tool] of cases) {
      const ok = await app.call(token, tool, { workspace: allowed });
      assert.equal(ok.isError, false, `${label} on ${allowed}`);
      const refused = await app.call(token, tool, { workspace: denied });
      assert.deepEqual([refused.isError, refused.value], [true, { code: "STATE_ERROR", message: NOT_ALLOWED(denied) }], `${label} on ${denied}`);
    }
    const leadDenied = await app.call(FLEET_TOKENS.lead, "run_claim", { ...pre("w3", 0, "c1"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER });
    assert.equal(leadDenied.value.message, NOT_ALLOWED("w3"));
    for (const table of ROW_TABLES) assert.equal(count(app.db, table, "w3"), 0, `${table} untouched by a denied call`);
    const roleStillFirst = await app.call(FLEET_TOKENS.w1, "run_claim", { ...pre("w2", 0, "c2"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER });
    assert.equal(roleStillFirst.value.message, "credential role is not authorized for this operation");
  } finally {
    await app.stop();
  }
});

test("without an allowlist nothing is checked and exactly one warning is logged at start-up", async () => {
  const entries = [];
  const app = await startApp({ fleetMode: true, config: { log: (entry) => entries.push(entry) } });
  try {
    assert.equal((await app.call(FLEET_TOKENS.lead, "fleet_get", { workspace: "anything-goes" })).isError, false);
    assert.equal((await app.call(FLEET_TOKENS.w1, "fleet_get", { workspace: "another" })).isError, false);
    const warnings = entries.filter((entry) => entry.event === UNRESTRICTED_EVENT);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].level, "warn");
    assert.match(warnings[0].message, /unrestricted/);
  } finally {
    await app.stop();
  }
});

test("with an allowlist no unrestricted-access warning is logged", async () => {
  const entries = [];
  const app = await startApp({ config: { workspaceAllowlist: { single: ["w1"] }, log: (entry) => entries.push(entry) } });
  try {
    await app.call(SINGLE_TOKEN, "state_get", { workspace: "w1" });
    assert.equal(entries.filter((entry) => entry.event === UNRESTRICTED_EVENT).length, 0);
  } finally {
    await app.stop();
  }
});

// ---- F: named reviewers over HTTP ---------------------------------------------------------------------------------------

test("a named reviewer authenticates as a reviewer and its name is its principal", async () => {
  const entries = [];
  const app = await startApp({ fleetMode: true, config: { log: (entry) => entries.push(entry) } });
  try {
    const inbox = await app.call(FLEET_TOKENS.qa, "gate_inbox_get", { workspace: "w" });
    assert.equal(inbox.isError, false);
    const lead = await app.call(FLEET_TOKENS.qa, "run_claim", { ...pre("w", 0, "c1"), taskId: "T1", leaseMs: LEASE_MS, ownerToken: OWNER });
    assert.equal(lead.value.message, "credential role is not authorized for this operation");
    const access = entries.find((entry) => entry.event === "http_request" && entry.principal === "qa");
    assert.ok(access, "the access log names the principal");
  } finally {
    await app.stop();
  }
});

// ---- G: access log -------------------------------------------------------------------------------------------------------

test("the access log is a structured entry with level, event, tool, principal, request id, status and duration, and no secrets", async () => {
  const entries = [];
  const app = await startApp({ fleetMode: true, config: { log: (entry) => entries.push(entry) } });
  try {
    await app.call(FLEET_TOKENS.lead, "fleet_get", { workspace: "w" }, { "x-request-id": "req-log" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const entry = entries.find((item) => item.event === "http_request" && item.requestId === "req-log");
    assert.ok(entry, JSON.stringify(entries));
    assert.deepEqual([entry.level, entry.method, entry.path, entry.status, entry.principal, entry.tool], ["info", "POST", "/mcp", 200, "lead", "fleet_get"]);
    assert.equal(typeof entry.ms, "number");
    const serialised = JSON.stringify(entries);
    for (const token of Object.values(FLEET_TOKENS)) assert.ok(!serialised.includes(token), "no token is logged");
  } finally {
    await app.stop();
  }
});
