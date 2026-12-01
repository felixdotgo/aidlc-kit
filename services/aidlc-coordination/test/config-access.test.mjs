import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, loadConfig } from "../src/config.mjs";

const LEAD = "l".repeat(32);
const REVIEWER = "r".repeat(32);
const WORKER = "w".repeat(32);
const QA = "q".repeat(32);
const fleetEnv = (extra = {}) => ({
  MCP_FLEET_ENABLED: "1",
  MCP_FLEET_LEAD_TOKEN: LEAD,
  MCP_FLEET_REVIEWER_TOKEN: REVIEWER,
  MCP_FLEET_WORKER_TOKENS: JSON.stringify({ w1: WORKER }),
  ...extra,
});
const problemsOf = (env) => {
  try {
    loadConfig(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  assert.fail("expected loadConfig to throw");
};

const ALLOWLIST_PROBLEM = "MCP_WORKSPACE_ALLOWLIST must be a JSON object mapping credential names to arrays of workspace ids";
const REVIEWERS_PROBLEM = "MCP_FLEET_REVIEWER_TOKENS must be a JSON object mapping reviewer names to bearer tokens";
const CREDENTIALS_PROBLEM = "fleet mode requires distinct lead, reviewer, and worker bearer credentials of at least 24 characters";

test("the workspace allowlist is absent by default and parsed per principal when set", () => {
  assert.equal(loadConfig({}).workspaceAllowlist, null);
  assert.equal(loadConfig(fleetEnv()).workspaceAllowlist, null);
  const single = loadConfig({ MCP_WORKSPACE_ALLOWLIST: JSON.stringify({ single: ["w1", "w2"] }) });
  assert.deepEqual(single.workspaceAllowlist, { single: ["w1", "w2"] });
  assert.ok(Object.isFrozen(single.workspaceAllowlist) && Object.isFrozen(single.workspaceAllowlist.single));
  const allowlist = { lead: ["a"], reviewer: [], w1: ["a", "b"] };
  assert.deepEqual(loadConfig(fleetEnv({ MCP_WORKSPACE_ALLOWLIST: JSON.stringify(allowlist) })).workspaceAllowlist, allowlist);
});

test("a malformed workspace allowlist fails start-up with a clear message that never echoes the value", () => {
  for (const value of ["not json", "[]", "null", '"text"', '{"single":"w1"}', '{"single":[1]}']) {
    assert.deepEqual(problemsOf({ MCP_WORKSPACE_ALLOWLIST: value }), [ALLOWLIST_PROBLEM], value);
  }
  for (const id of ["bad id", "a/b", "-x", ""]) {
    assert.deepEqual(problemsOf({ MCP_WORKSPACE_ALLOWLIST: JSON.stringify({ single: [id] }) }), [
      "MCP_WORKSPACE_ALLOWLIST lists an invalid workspace id for single",
    ]);
  }
});

test("the allowlist must name known principals and every principal of the mode", () => {
  assert.deepEqual(problemsOf({ MCP_WORKSPACE_ALLOWLIST: '{"lead":["w"]}' }), ["MCP_WORKSPACE_ALLOWLIST names an unknown credential: lead"]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_WORKSPACE_ALLOWLIST: '{"lead":["w"],"reviewer":["w"],"w1":["w"],"ghost":["w"]}' })), [
    "MCP_WORKSPACE_ALLOWLIST names an unknown credential: ghost",
  ]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_WORKSPACE_ALLOWLIST: '{"lead":["w"],"reviewer":["w"]}' })), [
    "MCP_WORKSPACE_ALLOWLIST has no entry for the credential: w1",
  ]);
  assert.deepEqual(problemsOf({ MCP_WORKSPACE_ALLOWLIST: "{}" }), ["MCP_WORKSPACE_ALLOWLIST has no entry for the credential: single"]);
});

test("named reviewers are additional to the single reviewer token and become principals", () => {
  const env = fleetEnv({ MCP_FLEET_REVIEWER_TOKENS: JSON.stringify({ qa: QA }) });
  const config = loadConfig(env);
  assert.deepEqual(
    config.fleetCredentials.map(({ id, role }) => [id, role]),
    [["lead", "lead"], ["reviewer", "reviewer"], ["qa", "reviewer"], ["w1", "worker"]],
  );
  const onlyNamed = { ...env };
  delete onlyNamed.MCP_FLEET_REVIEWER_TOKEN;
  assert.deepEqual(loadConfig(onlyNamed).fleetCredentials.map(({ id }) => id), ["lead", "qa", "w1"]);
  const allowlist = JSON.stringify({ lead: ["a"], reviewer: ["a"], qa: ["b"], w1: ["a"] });
  assert.deepEqual(loadConfig({ ...env, MCP_WORKSPACE_ALLOWLIST: allowlist }).workspaceAllowlist.qa, ["b"]);
});

test("named reviewer settings are validated strictly", () => {
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_REVIEWER_TOKENS: "nope" })), [REVIEWERS_PROBLEM]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_REVIEWER_TOKENS: JSON.stringify({ "bad name": QA }) })), [
    "MCP_FLEET_REVIEWER_TOKENS names must be valid ids",
  ]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_REVIEWER_TOKENS: JSON.stringify({ qa: "short" }) })), [CREDENTIALS_PROBLEM]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_REVIEWER_TOKENS: JSON.stringify({ qa: WORKER }) })), [CREDENTIALS_PROBLEM]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_REVIEWER_TOKENS: JSON.stringify({ w1: QA }) })), ["fleet credential names must be unique: w1"]);
  const noReviewer = fleetEnv();
  delete noReviewer.MCP_FLEET_REVIEWER_TOKEN;
  assert.deepEqual(problemsOf(noReviewer), [CREDENTIALS_PROBLEM]);
});
