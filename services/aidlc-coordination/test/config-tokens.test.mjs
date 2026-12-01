import assert from "node:assert/strict";
import test from "node:test";
import { ConfigError, loadConfig } from "../src/config.mjs";

const LEAD = "lead-token-0123456789abcdef";
const LEAD_NEXT = "lead-token-next-0123456789a";
const REVIEWER = "reviewer-token-0123456789ab";
const WORKER = "worker-one-token-0123456789a";
const WORKER_NEXT = "worker-one-token-next-012345";
const CREDENTIALS_MESSAGE = "fleet mode requires distinct lead, reviewer, and worker bearer credentials of at least 24 characters";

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
    return [];
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
};

test("a single shared token of any length keeps working and is the first of its token list", () => {
  const config = loadConfig({ MCP_STATE_AUTH_TOKEN: "t" });
  assert.equal(config.token, "t");
  assert.deepEqual([...config.tokens], ["t"]);
  assert.deepEqual([...loadConfig({}).tokens], []);
  assert.equal(loadConfig({}).token, undefined);
});

test("the shared token may be a JSON array of tokens; text that is not such an array stays one token", () => {
  const config = loadConfig({ MCP_STATE_AUTH_TOKEN: JSON.stringify(["old-token", "new-token"]) });
  assert.deepEqual([...config.tokens], ["old-token", "new-token"]);
  assert.equal(config.token, "old-token");
  for (const text of ["[not json", "[]", '[1,2]', '[""]', "[a,b]"]) assert.deepEqual([...loadConfig({ MCP_STATE_AUTH_TOKEN: text }).tokens], [text], text);
});

test("each fleet role accepts a list of tokens that all map to the same principal", () => {
  const config = loadConfig(
    fleetEnv({
      MCP_FLEET_LEAD_TOKEN: JSON.stringify([LEAD, LEAD_NEXT]),
      MCP_FLEET_WORKER_TOKENS: JSON.stringify({ w1: [WORKER, WORKER_NEXT] }),
    }),
  );
  const byId = Object.fromEntries(config.fleetCredentials.map((entry) => [entry.id, entry]));
  assert.deepEqual([...byId.lead.tokens], [LEAD, LEAD_NEXT]);
  assert.deepEqual([...byId.w1.tokens], [WORKER, WORKER_NEXT]);
  assert.equal(byId.lead.token, LEAD);
  assert.deepEqual([...byId.reviewer.tokens], [REVIEWER]);
  assert.ok(Object.isFrozen(byId.lead.tokens));
});

test("every token of a list follows the length and distinctness rules of fleet tokens", () => {
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_LEAD_TOKEN: JSON.stringify([LEAD, "short"]) })), [CREDENTIALS_MESSAGE]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_LEAD_TOKEN: JSON.stringify([LEAD, REVIEWER]) })), [CREDENTIALS_MESSAGE]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_WORKER_TOKENS: JSON.stringify({ w1: [] }) })), [CREDENTIALS_MESSAGE]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_WORKER_TOKENS: JSON.stringify({ w1: [WORKER, LEAD] }) })), [CREDENTIALS_MESSAGE]);
  assert.deepEqual(problemsOf(fleetEnv({ MCP_FLEET_WORKER_TOKENS: JSON.stringify({ w1: 5 }) })), [CREDENTIALS_MESSAGE]);
  assert.deepEqual(problemsOf(fleetEnv()), []);
});
