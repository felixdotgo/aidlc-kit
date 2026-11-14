import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startService } from "./service-process.mjs";

const SERVER_ENTRY = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const SERVER_URL = new URL("../src/server.mjs", import.meta.url).href;

test("node src/server.mjs starts the service, serves /healthz and exits cleanly on SIGTERM", async () => {
  const service = await startService({}, SERVER_ENTRY);
  try {
    const response = await fetch(`http://127.0.0.1:${service.port}/healthz`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    service.child.kill("SIGTERM");
    const { code, signal } = await service.exited;
    assert.equal(code, 0);
    assert.equal(signal, null);
  } finally {
    await service.stop();
  }
});

test("importing src/server.mjs as a library has no side effects", () => {
  const script = `await import(${JSON.stringify(SERVER_URL)}); setTimeout(() => process.exit(0), 200);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});
