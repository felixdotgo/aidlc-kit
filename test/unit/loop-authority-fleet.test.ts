import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-authority-fleet.mjs"));

/** A project root whose remote-state CLI is the given node script body. */
function fixture(t: any, script: string) {
  const root = mkdtempSync(join(tmpdir(), "aidlc-fleet-lead-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, ".agents/aidlc/scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "remote-state.mjs"), script);
  chmodSync(join(scripts, "remote-state.mjs"), 0o755);
  return root;
}
const fleetEnv = {
  AIDLC_FLEET_URL: "http://service/mcp", AIDLC_FLEET_WORKSPACE: "demo", AIDLC_FLEET_TOKEN: "service-token-1234567890", AIDLC_FLEET_INTEGRATION_BRANCH: "main"
};
const gateTask = { id: "task-a", status: "blocked_on_user", gate: "requirements", tasks: [] };

function fakeService() {
  const calls: string[] = [];
  const callTool = async ({ name }: any) => {
    calls.push(name);
    if (name === "fleet_get") return { revision: 1, fleet: { leads: {}, jobs: {} } };
    if (name === "task_get") return { task: gateTask, nextAction: null, revision: 3 };
    if (name === "run_claim") return { revision: 2, fleet: { leads: { "task-a": { epoch: 7 } } } };
    return { revision: 3, fleet: { leads: {}, jobs: {} } };
  };
  return { calls, callTool };
}
const assemble = async (root: string, extra: Record<string, unknown> = {}, env: Record<string, string> = fleetEnv) => {
  const { assembleFleetAuthority } = await load();
  const service = fakeService();
  const authority = await assembleFleetAuthority({
    root, agent: "codex", workers: { "worker-a": "codex" }, env: { ...env }, callTool: service.callTool, runCli: async () => ({}), deriveIdentity: async () => ({}), ...extra
  });
  return { authority, service };
};
const feedback = { taskId: "task-a", reason: "tighten scope", source: "dashboard: test" };

test("a lead command that outlives its timeout is killed, reported clearly, and the lease is released", async (t) => {
  const root = fixture(t, "setInterval(() => {}, 1000);\n");
  const { authority, service } = await assemble(root, { leadCommandTimeoutMs: 300 });
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  const started = Date.now();
  try {
    await assert.rejects(() => authority.review.feedback(feedback), /Lead command timed out after 300 ms and was killed: remote-state task status task-a/);
  } finally { clearInterval(timer); }
  assert.ok(Date.now() - started < 5000, "the hung child does not block forever");
  assert.ok(ticks >= 5, `the event loop kept running while the child ran (${ticks} ticks)`);
  assert.equal(service.calls.at(-1), "run_release", "the lease is released in finally");
});

test("a lead command that succeeds returns its JSON; a failing one keeps its error text and still releases the lease", async (t) => {
  const ok = fixture(t, "console.log(JSON.stringify({ ok: true, argv: process.argv.slice(2) }));\n");
  const first = await assemble(ok);
  const result = await first.authority.review.feedback(feedback);
  assert.equal(result.ok, true);
  assert.deepEqual(result.argv.slice(0, 3), ["task", "status", "task-a"]);
  assert.equal(first.service.calls.at(-1), "run_release");
  const bad = fixture(t, "console.error(JSON.stringify({ error: { message: 'plain failure text' } })); process.exit(1);\n");
  const second = await assemble(bad);
  await assert.rejects(() => second.authority.review.feedback(feedback), /^Error: plain failure text$/m);
  assert.equal(second.service.calls.at(-1), "run_release");
});

test("the lead command timeout is shorter than the lead lease", async () => {
  const { LEAD_COMMAND_TIMEOUT_MS } = await load();
  assert.ok(LEAD_COMMAND_TIMEOUT_MS < 60000 && LEAD_COMMAND_TIMEOUT_MS > 0);
});

test("fleet lead env carries the configured worker tags and rejects a mismatching preset", async () => {
  const { fleetLeadEnv } = await load();
  const workers = { w1: "codex", w2: "claude" };
  const env = fleetLeadEnv({ root: "/repo", agent: "codex", workers, workerTags: { w2: ["gpu"] }, env: fleetEnv });
  assert.deepEqual(JSON.parse(env.AIDLC_FLEET_WORKER_TAGS), { w2: ["gpu"] });
  assert.deepEqual(JSON.parse(fleetLeadEnv({ root: "/repo", agent: "codex", workers, env: fleetEnv }).AIDLC_FLEET_WORKER_TAGS), {}, "no configured tags");
  assert.doesNotThrow(() => fleetLeadEnv({ root: "/repo", agent: "codex", workers, workerTags: { w2: ["gpu"] }, env: { ...fleetEnv, AIDLC_FLEET_WORKER_TAGS: "{ \"w2\": [\"gpu\"], \"w1\": [] }" } }), "spacing and empty lists do not matter");
  assert.throws(() => fleetLeadEnv({ root: "/repo", agent: "codex", workers, workerTags: { w2: ["gpu"] }, env: { ...fleetEnv, AIDLC_FLEET_WORKER_TAGS: "{\"w1\":[\"gpu\"]}" } }), /AIDLC_FLEET_WORKER_TAGS does not match/);
});

test("transport tunables are read once at assembly and rejected with a clear error", async (t) => {
  const root = fixture(t, "console.log('{}');\n");
  await assert.rejects(() => assemble(root, {}, { ...fleetEnv, AIDLC_MCP_TIMEOUT_MS: "5" }), /AIDLC_MCP_TIMEOUT_MS must be an integer from 1000 to 600000/);
  await assert.rejects(() => assemble(root, {}, { ...fleetEnv, AIDLC_FLEET_REVISION_RETRIES: "99" }), /AIDLC_FLEET_REVISION_RETRIES must be an integer from 0 to 10/);
  const { authority } = await assemble(root, {}, { ...fleetEnv, AIDLC_MCP_TIMEOUT_MS: "30000", AIDLC_FLEET_REVISION_RETRIES: "4" });
  assert.equal(authority.mode, "fleet");
});

test("overlapping lead commands run one at a time and a failed command does not block the next", async (t) => {
  const root = fixture(t, "");
  let running = 0;
  let overlapped = false;
  let calls = 0;
  const execLead = async () => {
    calls++;
    running++;
    if (running > 1) overlapped = true;
    await new Promise((done) => setTimeout(done, 40));
    running--;
    if (calls === 1) throw Object.assign(new Error("first failed"), { stderr: "" });
    return { stdout: "{\"ok\":true}" };
  };
  const service = fakeService();
  const callTool = async (request: any) => {
    if (request.name === "run_claim") {
      assert.equal(running, 0, "a second lead claim began while the first command was still running");
    }
    return service.callTool(request);
  };
  const { authority } = await assemble(root, { execLead, callTool });
  const first = authority.review.feedback(feedback);
  const second = authority.review.feedback(feedback);
  await assert.rejects(() => first, /first failed/);
  assert.equal((await second).ok, true);
  assert.equal(overlapped, false);
  assert.equal(calls, 2);
});

const REVIEWER_TOKEN = "reviewer-token-1234567890-abcdef";
const approveInput = { taskId: "task-a", source: "dashboard: test", reviewerToken: REVIEWER_TOKEN };
/** A service double with one waiting gate snapshot, so `approve` reaches its child process. */
const gateService = () => {
  const base = fakeService();
  const callTool = async (call: any) => (call.name === "gate_inbox_get" ? [{ id: "snap-1", taskId: "task-a", gate: "requirements" }] : base.callTool(call));
  return { callTool };
};

test("an approve child that outlives its timeout is killed and reported clearly", async (t) => {
  const root = fixture(t, "setInterval(() => {}, 1000);\n");
  const { authority } = await assemble(root, { leadCommandTimeoutMs: 300, callTool: gateService().callTool });
  const started = Date.now();
  await assert.rejects(() => authority.review.approve(approveInput), /Lead command timed out after 300 ms and was killed: remote-state gate approve task-a/);
  assert.ok(Date.now() - started < 5000, "the hung child does not block forever");
});

test("an approve child that succeeds returns its JSON within the timeout", async (t) => {
  const root = fixture(t, "console.log(JSON.stringify({ ok: true }));\n");
  const { authority } = await assemble(root, { callTool: gateService().callTool });
  assert.deepEqual(await authority.review.approve(approveInput), { ok: true });
});

test("the insecure-http opt-in reaches the lead env and every lifecycle child, and the reviewer token reaches only approve", async (t) => {
  const { fleetLeadEnv } = await load();
  const { ENV } = await import(resolve("dist/assets/.agents/aidlc/scripts/lib/constants/index.mjs"));
  const optIn = ENV.AIDLC_FLEET_ALLOW_INSECURE_HTTP;
  const env = { ...fleetEnv, [optIn]: "1", AIDLC_FLEET_REVIEWER_TOKEN: REVIEWER_TOKEN };
  const lead = fleetLeadEnv({ root: "/work", agent: "codex", workers: { "worker-a": "codex" }, env });
  assert.equal(lead[optIn], "1");
  assert.equal(lead.AIDLC_FLEET_REVIEWER_TOKEN, undefined);
  const root = fixture(t, `console.log(JSON.stringify({ optIn: process.env.${optIn} ?? null }));\n`);
  const { authority } = await assemble(root, { callTool: gateService().callTool }, env);
  assert.deepEqual(await authority.review.approve(approveInput), { optIn: "1" });
});

test("a raised HTTP timeout extends only the approval bound; lead commands keep theirs", async (t) => {
  const slow = "setTimeout(() => console.log(JSON.stringify({ ok: true })), 900);\n";
  const env = { ...fleetEnv, AIDLC_MCP_TIMEOUT_MS: "1000" };
  const approving = await assemble(fixture(t, slow), { leadCommandTimeoutMs: 300, callTool: gateService().callTool }, env);
  assert.deepEqual(await approving.authority.review.approve(approveInput), { ok: true });
  const commanding = await assemble(fixture(t, slow), { leadCommandTimeoutMs: 300 }, env);
  await assert.rejects(() => commanding.authority.review.feedback(feedback), /Lead command timed out after 300 ms and was killed/);
});
