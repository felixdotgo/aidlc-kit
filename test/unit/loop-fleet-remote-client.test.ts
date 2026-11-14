import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/remote-state-client.mjs"));
const env = { AIDLC_FLEET_URL: "http://localhost/mcp", AIDLC_FLEET_WORKSPACE: "w", AIDLC_FLEET_TOKEN: "token", AIDLC_FLEET_PROJECT_ROOT: "/proj" };

test("remote state client honours AIDLC_MCP_TIMEOUT_MS", async () => {
  const { callRemoteTool, featureConfig, remoteConfig } = await load();
  assert.equal(featureConfig(env).timeoutMs, 20000);
  assert.equal(remoteConfig({ ...env, AIDLC_FLEET_LEAD_EPOCH: "1", AIDLC_MCP_TIMEOUT_MS: "1000" }).timeoutMs, 1000);
  assert.throws(() => featureConfig({ ...env, AIDLC_MCP_TIMEOUT_MS: "5" }), /AIDLC_MCP_TIMEOUT_MS must be an integer from 1000 to 600000/);
  const hangUntilAborted = (_url: string, options: any) => new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason)));
  const started = Date.now();
  await assert.rejects(() => callRemoteTool(featureConfig({ ...env, AIDLC_MCP_TIMEOUT_MS: "1000" }), "fleet_get", {}, hangUntilAborted), /unavailable/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 900 && elapsed < 10000, `aborted after the configured timeout, not the default (${elapsed} ms)`);
});
