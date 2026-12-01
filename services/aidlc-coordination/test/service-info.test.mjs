import assert from "node:assert/strict";
import test from "node:test";
import { CONTRACT_VERSION } from "../src/tools/service-info.mjs";
import { MIGRATIONS } from "../src/store/migrations.mjs";
import { FLEET_TOKENS, SINGLE_TOKEN, startApp } from "./app-harness.mjs";

const LATEST_SCHEMA_VERSION = Math.max(...MIGRATIONS.map((migration) => migration.version));
const SERVICE_INFO_KEYS = ["contractVersion", "limits", "mode", "principal", "role", "schemaVersion", "serviceVersion"];
const RATE_LIMITED_CODE = "RATE_LIMITED";
const SECRET_LIKE = /token|secret|password|postgres|sqlite|allow|host/i;

test("service_info in single-token mode reports versions, the mode, the limits and no role", async () => {
  const app = await startApp({ config: { rateLimitPerMinute: 50, maxConcurrentWaits: 4 } });
  try {
    const info = await app.call(SINGLE_TOKEN, "service_info", {});
    assert.equal(info.isError, false);
    assert.deepEqual(info.value, {
      contractVersion: CONTRACT_VERSION,
      serviceVersion: "9.9.9",
      mode: "single",
      role: null,
      principal: "single",
      schemaVersion: LATEST_SCHEMA_VERSION,
      limits: { rateLimitPerMinute: 50, maxConcurrentWaits: 4 },
    });
    assert.equal(info.text, JSON.stringify(info.value, null, 2), "the result text is indented JSON like every other tool");
  } finally {
    await app.stop();
  }
});

test("service_info is available to every fleet role, names the caller and exposes nothing secret", async () => {
  const app = await startApp({ fleetMode: true, config: { workspaceAllowlist: { lead: ["w"], reviewer: ["w"], w1: ["w"], qa: ["w"] } } });
  try {
    for (const [principal, role] of [["lead", "lead"], ["reviewer", "reviewer"], ["w1", "worker"], ["qa", "reviewer"]]) {
      const info = await app.call(FLEET_TOKENS[principal], "service_info", {});
      assert.equal(info.isError, false, principal);
      assert.deepEqual(Object.keys(info.value).sort(), SERVICE_INFO_KEYS);
      assert.deepEqual([info.value.mode, info.value.role, info.value.principal], ["fleet", role, principal]);
      assert.equal(info.value.schemaVersion, LATEST_SCHEMA_VERSION);
      assert.deepEqual(Object.keys(info.value.limits).sort(), ["maxConcurrentWaits", "rateLimitPerMinute"]);
      for (const token of Object.values(FLEET_TOKENS)) assert.ok(!info.text.includes(token), "no token is reported");
      const { principal: name, ...rest } = info.value;
      assert.ok(!SECRET_LIKE.test(JSON.stringify(rest)), `nothing but the caller's own name is free text: ${name}`);
    }
  } finally {
    await app.stop();
  }
});

test("service_info takes no workspace, ignores the allowlist and is rate limited like any call", async () => {
  const app = await startApp({ config: { workspaceAllowlist: { single: [] }, rateLimitPerMinute: 2 } });
  try {
    assert.equal((await app.call(SINGLE_TOKEN, "service_info", {})).isError, false, "an empty allowlist does not apply");
    assert.equal((await app.call(SINGLE_TOKEN, "service_info", {})).isError, false);
    const limited = await app.call(SINGLE_TOKEN, "service_info", {});
    assert.equal(limited.isError, true);
    assert.equal(limited.value.code, RATE_LIMITED_CODE);
  } finally {
    await app.stop();
  }
});
