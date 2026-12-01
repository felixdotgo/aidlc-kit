/**
 * Generates contract/tools.json, the machine-readable contract of the service's MCP tools, from the code: each tool's name,
 * description, the roles that may call it and the input JSON schema exactly as `tools/list` publishes it. The tools are listed over
 * HTTP by an app built on empty repositories (listing never touches a repository), once for the single-token mode and once for each
 * fleet role. `node scripts/generate-contract.mjs` writes the file; `--check` only compares it and exits 1 when it is stale.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LOOP_ROLE } from "../src/constants/index.mjs";
import { createApp } from "../src/server.mjs";
import { createToolContext } from "../src/tools/context.mjs";
import { registerBoardTools } from "../src/tools/board.mjs";
import { registerFleetTools } from "../src/tools/fleet.mjs";
import { registerGateTools } from "../src/tools/gates.mjs";
import { CONTRACT_VERSION, registerServiceInfoTool } from "../src/tools/service-info.mjs";
import { registerStateTools } from "../src/tools/state.mjs";

export const CONTRACT_PATH = fileURLToPath(new URL("../contract/tools.json", import.meta.url));
/** The command that regenerates the file, quoted in the stale-contract message. */
export const CONTRACT_UPDATE_COMMAND = "npm run contract (in services/aidlc-coordination)";

const HOST = "127.0.0.1";
const MCP_PROTOCOL_VERSION = "2025-06-18";
const JSON_INDENT = 2;
const ROLES = Object.freeze(Object.values(LOOP_ROLE));
const CHECK_FLAG = "--check";
const STALE_EXIT_CODE = 1;
const REGISTRARS = [registerServiceInfoTool, registerStateTools, registerBoardTools, registerFleetTools, registerGateTools];

/** The roles each tool declares, by registering every tool module on a context that only records the calls (no server, no handler runs). */
const declaredRoles = () => {
  const declared = new Map();
  const context = createToolContext({ server: { registerTool: () => {} }, log: () => {}, access: {} });
  const recording = { ...context, tool: (name, meta, roles) => declared.set(name, roles) };
  for (const register of REGISTRARS) register(recording);
  return declared;
};

/** Start the app on a free port over empty repositories, run `use(rpc)` against it and close it again. */
const withApp = async (config, use) => {
  const repositories = { repository: {}, coordination: {}, fleet: config.fleetEnabled ? {} : null };
  const listener = createApp({ host: HOST, log: () => {}, ...config }, repositories).listen(0, HOST);
  await new Promise((resolve) => listener.once("listening", resolve));
  const url = `http://${HOST}:${listener.address().port}/mcp`;
  const listTools = async (token) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, "mcp-protocol-version": MCP_PROTOCOL_VERSION },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const body = await response.text();
    const data = body.startsWith("event:") ? body.split("\n").find((line) => line.startsWith("data:")).slice("data:".length) : body;
    return JSON.parse(data).result.tools;
  };
  try {
    return await use(listTools);
  } finally {
    listener.closeAllConnections?.();
    await new Promise((resolve) => listener.close(resolve));
  }
};

const SINGLE_TOKEN = "contract-single-token-0123456789";
const fleetToken = (role) => `contract-${role}-token-0123456789abcdef`;

/** Build the contract object in memory. */
export const buildContract = async () => {
  const declared = declaredRoles();
  const single = await withApp({ fleetEnabled: false, token: SINGLE_TOKEN }, (listTools) => listTools(SINGLE_TOKEN));
  const credentials = ROLES.map((role) => ({ id: role, role, token: fleetToken(role) }));
  const fleet = {};
  await withApp({ fleetEnabled: true, fleetCredentials: credentials }, async (listTools) => {
    for (const role of ROLES) fleet[role] = await listTools(fleetToken(role));
  });
  const reference = fleet[LOOP_ROLE.LEAD];
  const listedBy = (name, tools) => tools.some((tool) => tool.name === name);
  for (const [label, tools] of [["single-token mode", single], ...ROLES.map((role) => [`the ${role} role`, fleet[role]])]) {
    for (const tool of tools) {
      const expected = reference.find((entry) => entry.name === tool.name);
      if (JSON.stringify(expected) !== JSON.stringify(tool)) throw new Error(`${tool.name} is published differently in ${label}; the contract assumes one schema`);
    }
  }
  const names = reference.map((tool) => tool.name);
  if (names.length !== declared.size || names.some((name) => !declared.has(name))) throw new Error("the registered tools and the published tool list differ");
  return {
    contractVersion: CONTRACT_VERSION,
    tools: reference.map((tool) => ({
      name: tool.name,
      description: tool.description,
      roles: declared.get(tool.name) ?? null,
      availability: {
        single: listedBy(tool.name, single),
        ...Object.fromEntries(ROLES.map((role) => [role, !declared.get(tool.name) || declared.get(tool.name).includes(role)])),
      },
      inputSchema: tool.inputSchema,
    })),
  };
};

/** The file text of a contract. */
export const contractText = (contract) => `${JSON.stringify(contract, null, JSON_INDENT)}\n`;

/** The committed contract file, or undefined when it does not exist. */
export const readCommittedContract = () => {
  try {
    return readFileSync(CONTRACT_PATH, "utf8");
  } catch {
    return undefined;
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const text = contractText(await buildContract());
  if (process.argv.includes(CHECK_FLAG)) {
    if (readCommittedContract() === text) process.stdout.write("contract/tools.json is up to date\n");
    else {
      process.stderr.write(`contract/tools.json is stale: run ${CONTRACT_UPDATE_COMMAND} to update it\n`);
      process.exitCode = STALE_EXIT_CODE;
    }
  } else {
    writeFileSync(CONTRACT_PATH, text);
    process.stdout.write(`wrote ${CONTRACT_PATH}\n`);
  }
  process.exit();
}
