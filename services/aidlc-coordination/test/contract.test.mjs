import assert from "node:assert/strict";
import test from "node:test";
import { MCP_TOOLS } from "../src/constants/index.mjs";
import { CONTRACT_VERSION } from "../src/tools/service-info.mjs";
import { CONTRACT_PATH, CONTRACT_UPDATE_COMMAND, buildContract, contractText, readCommittedContract } from "../scripts/generate-contract.mjs";

test("contract/tools.json is up to date with the tools the code registers", async () => {
  const committed = readCommittedContract();
  assert.notEqual(committed, undefined, `${CONTRACT_PATH} is missing: run ${CONTRACT_UPDATE_COMMAND} to create it`);
  const generated = contractText(await buildContract());
  assert.ok(
    committed === generated,
    `contract/tools.json is stale: a tool, its description, its roles or its input schema changed. Run ${CONTRACT_UPDATE_COMMAND} to update it, ` +
      "and bump CONTRACT_VERSION (src/tools/service-info.mjs) when the change removes a tool or breaks an existing client.",
  );
});

test("the contract names every tool constant once, carries the contract version and describes each role", async () => {
  const contract = await buildContract();
  assert.equal(contract.contractVersion, CONTRACT_VERSION);
  assert.ok(Number.isInteger(contract.contractVersion) && contract.contractVersion >= 1);
  assert.deepEqual(contract.tools.map((tool) => tool.name).sort(), [...MCP_TOOLS].sort());
  for (const tool of contract.tools) {
    assert.equal(typeof tool.description, "string", tool.name);
    assert.equal(tool.inputSchema.type, "object", tool.name);
    assert.deepEqual(Object.keys(tool.availability), ["single", "lead", "worker", "reviewer"], tool.name);
  }
  const byName = Object.fromEntries(contract.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.service_info.availability, { single: true, lead: true, worker: true, reviewer: true });
  assert.deepEqual(byName.gate_approve.availability, { single: false, lead: false, worker: false, reviewer: true });
  assert.deepEqual(byName.job_claim.availability, { single: false, lead: false, worker: true, reviewer: false });
  assert.equal(byName.state_get.availability.single, true);
});
