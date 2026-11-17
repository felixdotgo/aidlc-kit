import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-fleet-config.mjs"));

const base = { AIDLC_FLEET_PROJECT_ROOT: "/proj", AIDLC_FLEET_URL: "https://x.invalid", AIDLC_FLEET_TOKEN: "secret-token", AIDLC_FLEET_WORKSPACE: "ws" };
const lead = { ...base, AIDLC_FLEET_WORKER_IDS: "w1, w2", AIDLC_FLEET_INTEGRATION_BRANCH: "main" };
const worker = { ...base, AIDLC_FLEET_WORKER_ID: "w1" };

test("lead roles require worker IDs and the integration branch and produce a frozen config", async () => {
  const { fleetConfigFromEnv } = await load();
  const config = fleetConfigFromEnv(lead, ["coordinator", "task-a"]);
  assert.equal(config.role, "coordinator");
  assert.equal(config.targetId, "task-a");
  assert.equal(config.root, resolve("/proj"));
  assert.equal(config.remote, "origin");
  assert.equal(config.leadId, "lead");
  assert.equal(config.once, false);
  assert.equal(config.allowCodeOnlyRetry, false);
  assert.deepEqual([...config.workerIds], ["w1", "w2"]);
  assert.deepEqual({ ...config.workerProviders }, { w1: "codex", w2: "codex" });
  assert.ok(Object.isFrozen(config));
  assert.ok(Object.isFrozen(config.limits));
  assert.throws(() => fleetConfigFromEnv(base, ["coordinator", "t"]), /AIDLC_FLEET_WORKER_IDS is required/);
  assert.throws(() => fleetConfigFromEnv({ ...base, AIDLC_FLEET_WORKER_IDS: "w1" }, ["coordinator", "t"]), /AIDLC_FLEET_INTEGRATION_BRANCH is required/);
});

test("common variables are required in order", async () => {
  const { fleetConfigFromEnv } = await load();
  assert.throws(() => fleetConfigFromEnv({}, ["worker"]), /AIDLC_FLEET_PROJECT_ROOT is required/);
  assert.throws(() => fleetConfigFromEnv({ AIDLC_FLEET_PROJECT_ROOT: "/p" }, ["worker"]), /AIDLC_FLEET_URL is required/);
  assert.throws(() => fleetConfigFromEnv({ AIDLC_FLEET_PROJECT_ROOT: "/p", AIDLC_FLEET_URL: "u" }, ["worker"]), /AIDLC_FLEET_TOKEN is required/);
  assert.throws(() => fleetConfigFromEnv({ ...base, AIDLC_FLEET_WORKSPACE: " " }, ["worker"]), /AIDLC_FLEET_WORKSPACE is required/);
});

test("worker role requires its ID, takes --once and resolves its provider with the documented precedence", async () => {
  const { fleetConfigFromEnv } = await load();
  assert.throws(() => fleetConfigFromEnv(base, ["worker"]), /AIDLC_FLEET_WORKER_ID is required/);
  const config = fleetConfigFromEnv({ ...worker, AIDLC_FLEET_AGENT: "claude", AIDLC_FLEET_WORKER_PROVIDERS: "{\"w1\":\"codex\"}" }, ["worker", "--once"]);
  assert.equal(config.once, true);
  assert.equal(config.workerId, "w1");
  assert.equal(config.workerAgent, "codex");
  assert.equal(fleetConfigFromEnv({ ...worker, AIDLC_FLEET_AGENT: "claude" }, ["worker"]).workerAgent, "claude");
  assert.equal(fleetConfigFromEnv({ ...worker, AIDLC_FLEET_AGENT: "claude", AIDLC_FLEET_WORKER_AGENT: "codex" }, ["worker"]).workerAgent, "codex");
  assert.equal(fleetConfigFromEnv(worker, ["worker"]).workerAgent, undefined);
  assert.equal(fleetConfigFromEnv({ ...worker, AIDLC_WORKER_DOCKER_IMAGE: "img:1" }, ["worker"]).requestedImage, "img:1");
  assert.throws(() => fleetConfigFromEnv({ ...worker, AIDLC_FLEET_WORKER_AGENT: "nope" }, ["worker"]), /AIDLC_FLEET_WORKER_AGENT must be/);
  assert.throws(() => fleetConfigFromEnv({ ...worker, AIDLC_FLEET_WORKER_PROVIDERS: "[" }, ["worker"]), /must be a JSON object/);
});

test("worktrees root is carried raw so the worker can require it after its Docker checks", async () => {
  const { fleetConfigFromEnv, requireConfigValue } = await load();
  const config = fleetConfigFromEnv(worker, ["worker"]);
  assert.equal(config.worktreesRoot, undefined);
  assert.throws(() => requireConfigValue(config.worktreesRoot, "AIDLC_FLEET_WORKTREES_ROOT"), /AIDLC_FLEET_WORKTREES_ROOT is required/);
});

test("usage errors for bad role, missing target and bad flags", async () => {
  const { fleetConfigFromEnv } = await load();
  for (const argv of [["nope"], ["coordinator"], ["feature"], ["supervisor"], ["coordinator", "t", "--x"], ["supervisor", "t", "--once"], ["worker", "task"]]) {
    assert.throws(() => fleetConfigFromEnv(lead, argv), /^Error: Usage: aidlc-fleet coordinator/, argv.join(" "));
  }
  assert.equal(fleetConfigFromEnv(lead, ["feature", "f", "--once"]).once, true);
});

test("limits, poll interval and code-only retry are validated and explicit env overrides defaults", async () => {
  const { fleetConfigFromEnv } = await load();
  const defaults = fleetConfigFromEnv(lead, ["coordinator", "t"]);
  const tuned = fleetConfigFromEnv({ ...lead, AIDLC_FLEET_MAX_TURNS: "3", AIDLC_FLEET_POLL_MS: "2000", AIDLC_FLEET_CODE_ONLY_RETRY: "1", AIDLC_FLEET_GIT_REMOTE: "up", AIDLC_FLEET_LEAD_ID: "boss" }, ["coordinator", "t"]);
  assert.equal(tuned.limits.maxTurns, 3);
  assert.notEqual(defaults.limits.maxTurns, 3);
  assert.equal(tuned.pollMs, 2000);
  assert.equal(tuned.allowCodeOnlyRetry, true);
  assert.equal(tuned.remote, "up");
  assert.equal(tuned.leadId, "boss");
  assert.throws(() => fleetConfigFromEnv({ ...lead, AIDLC_FLEET_POLL_MS: "5" }, ["coordinator", "t"]), /AIDLC_FLEET_POLL_MS must be 1000\.\.300000/);
  assert.throws(() => fleetConfigFromEnv({ ...lead, AIDLC_FLEET_CODE_ONLY_RETRY: "2" }, ["coordinator", "t"]), /AIDLC_FLEET_CODE_ONLY_RETRY must be 0 or 1/);
  assert.throws(() => fleetConfigFromEnv({ ...lead, AIDLC_FLEET_HEARTBEAT_MS: "999999999" }, ["coordinator", "t"]));
});

test("lead provider mapping must cover exactly the configured workers and errors never print the token", async () => {
  const { fleetConfigFromEnv } = await load();
  const mapped = fleetConfigFromEnv({ ...lead, AIDLC_FLEET_WORKER_PROVIDERS: "{\"w1\":\"claude\",\"w2\":\"codex\"}" }, ["coordinator", "t"]);
  assert.deepEqual({ ...mapped.workerProviders }, { w1: "claude", w2: "codex" });
  assert.throws(() => fleetConfigFromEnv({ ...lead, AIDLC_FLEET_WORKER_PROVIDERS: "{\"w1\":\"claude\"}" }, ["coordinator", "t"]), /must map every configured worker ID/);
  assert.throws(() => fleetConfigFromEnv({ ...lead, AIDLC_FLEET_AGENT: "x" }, ["coordinator", "t"]), /AIDLC_FLEET_AGENT must be/);
  try {
    fleetConfigFromEnv({ ...base, AIDLC_FLEET_POLL_MS: "1" }, ["worker"]);
  } catch (error) {
    assert.ok(!String((error as Error).message).includes("secret-token"));
  }
});

test("lead worker tags come from AIDLC_FLEET_WORKER_TAGS and must name configured workers", async () => {
  const { fleetConfigFromEnv } = await load();
  assert.deepEqual({ ...fleetConfigFromEnv(lead, ["coordinator", "t"]).workerTags }, {}, "absent means no configured tags");
  const tagged = fleetConfigFromEnv({ ...lead, AIDLC_FLEET_WORKER_TAGS: "{\"w2\":[\"gpu\",\"db\"]}" }, ["coordinator", "t"]);
  assert.deepEqual(tagged.workerTags.w2, ["gpu", "db"]);
  assert.ok(Object.isFrozen(tagged.workerTags));
  for (const raw of ["not json", "[]", "{\"w9\":[\"gpu\"]}", "{\"w1\":\"gpu\"}", "{\"w1\":[\"gpu\",\"gpu\"]}", "{\"w1\":[\"bad tag\"]}"]) {
    assert.throws(() => fleetConfigFromEnv({ ...lead, AIDLC_FLEET_WORKER_TAGS: raw }, ["coordinator", "t"]), /AIDLC_FLEET_WORKER_TAGS must be a JSON object/, raw);
  }
});

test("revision retries come from AIDLC_FLEET_REVISION_RETRIES, default to two, and are validated", async () => {
  const { fleetConfigFromEnv } = await load();
  assert.equal(fleetConfigFromEnv(lead, ["coordinator", "t"]).revisionRetries, 2);
  assert.equal(fleetConfigFromEnv({ ...lead, AIDLC_FLEET_REVISION_RETRIES: "0" }, ["coordinator", "t"]).revisionRetries, 0);
  assert.equal(fleetConfigFromEnv({ ...worker, AIDLC_FLEET_REVISION_RETRIES: "5" }, ["worker"]).revisionRetries, 5);
  assert.throws(() => fleetConfigFromEnv({ ...lead, AIDLC_FLEET_REVISION_RETRIES: "11" }, ["coordinator", "t"]), /AIDLC_FLEET_REVISION_RETRIES must be an integer from 0 to 10/);
});
