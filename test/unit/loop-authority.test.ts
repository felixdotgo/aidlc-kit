import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { applyPlan, planInit } from "../../src/installer.js";

const loadAuthority = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-authority.mjs"));
const LEAD_MODEL = "provider/lead-model";
const FLEET_ENV = { AIDLC_FLEET_URL: "https://fleet.example/mcp", AIDLC_FLEET_WORKSPACE: "ws", AIDLC_FLEET_TOKEN: "lead", AIDLC_FLEET_INTEGRATION_BRANCH: "main" };

test("fleet lead env forwards all six fleet limits and keeps an explicitly set variable", async () => {
  const { fleetLeadEnv } = await loadAuthority();
  const limits = { maxTurns: 30, turnTimeoutMs: 900000, maxStallTurns: 3, maxWorkers: 4, leaseMs: 60000, heartbeatMs: 10000 };
  const env = fleetLeadEnv({ root: "/repo", agent: "codex", workers: { w1: "codex" }, limits, env: { ...FLEET_ENV, AIDLC_FLEET_LEASE_MS: "99999" } });
  assert.equal(env.AIDLC_FLEET_MAX_TURNS, "30");
  assert.equal(env.AIDLC_FLEET_TURN_TIMEOUT_MS, "900000");
  assert.equal(env.AIDLC_FLEET_MAX_STALL_TURNS, "3");
  assert.equal(env.AIDLC_FLEET_MAX_WORKERS, "4");
  assert.equal(env.AIDLC_FLEET_HEARTBEAT_MS, "10000");
  assert.equal(env.AIDLC_FLEET_LEASE_MS, "99999", "explicit env wins over loop.limits");
});

// Smallest seam: the model-derivation call has no injection point in the authority, so a fake `opencode`
// on PATH records the `--model` argument it is invoked with and answers with a valid identity.
test("fleet intake resolves the same configured lead model as local intake", async (t) => {
  const { createLocalAuthority, createFleetAuthority } = await loadAuthority();
  const root = mkdtempSync(join(tmpdir(), "aidlc-authority-model-"));
  const bin = join(root, "fake-bin");
  const log = join(root, "opencode.log");
  mkdirSync(bin);
  const answer = JSON.stringify({ type: "text", part: { type: "text", text: '{"title":"Model title","slug":"model-slug"}' } });
  const finish = JSON.stringify({ type: "step_finish", part: { type: "step-finish", reason: "stop" } });
  writeFileSync(join(bin, "opencode"), `#!/bin/sh\nprintf '%s\\n' "$*" | head -n 1 >> '${log}'\nprintf '%s\\n' '${answer}'\nprintf '%s\\n' '${finish}'\n`);
  chmodSync(join(bin, "opencode"), 0o755);
  const priorPath = process.env.PATH;
  process.env.PATH = `${bin}:${priorPath ?? "/usr/bin:/bin"}`;
  t.after(() => {
    process.env.PATH = priorPath;
    rmSync(root, { recursive: true, force: true });
  });
  applyPlan(root, planInit({ root, agents: ["codex"], all: false, dryRun: false, yes: true, force: false }));
  const models = { lead: { provider: "opencode", model: LEAD_MODEL }, workers: {} };
  const modelsSeen = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => line.split("--model ")[1]?.split(" ")[0]) : []);
  const attempt = async (authority: any) => {
    // Intake may fail after identity derivation (no real lifecycle service); only the derived model matters here.
    try { await authority.intake({ requirement: "Add a thing", deriveModel: true }); } catch { /* identity already derived */ }
  };
  const local = createLocalAuthority({ root, agent: "opencode", workers: { w1: "opencode" }, models, env: {} });
  await attempt(local);
  const fleet = await createFleetAuthority({ root, agent: "opencode", workers: { w1: "opencode" }, models, env: FLEET_ENV, callTool: async () => [], runCli: async () => ({}) });
  await attempt(fleet);
  assert.deepEqual(modelsSeen(), [LEAD_MODEL, LEAD_MODEL]);
});
