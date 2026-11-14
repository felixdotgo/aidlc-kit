import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const scripts = "dist/assets/.agents/aidlc/scripts/lib";
const load = async (name: string): Promise<any> => import(resolve(scripts, name));
const INHERITED_NAMES = ["constructor", "toString", "hasOwnProperty"];

test("feature members named like object members are unknown tasks, exactly like any other missing task", async () => {
  const { validateFeature } = await load("feature-store.mjs");
  const state = { tasks: { real: { id: "real", status: "active" } }, archive: {} };
  const manifest = (id: string) => ({ schemaVersion: 1, id: "feat", integrationBranch: "feat", tasks: [{ id, dependsOn: [] }] });
  assert.ok(validateFeature(manifest("real"), state));
  for (const name of [...INHERITED_NAMES, "missing"]) {
    assert.throws(() => validateFeature(manifest(name), state), new RegExp(`^Error: Unknown feature task: ${name}$`));
  }
  const withArchive = { tasks: {}, archive: { constructor: { id: "constructor", status: "done" } } };
  assert.ok(validateFeature(manifest("constructor"), withArchive), "a real archived task of that name is still found");
});

test("config extends naming an object member is reported as an unknown profile", async () => {
  const { resolveProfiles } = await load("context-runtime.mjs");
  const root = mkdtempSync(join(tmpdir(), "aidlc-profile-"));
  try {
    for (const name of [...INHERITED_NAMES, "missing"]) {
      assert.throws(() => resolveProfiles(root, [name]), new RegExp(`Unknown profile: ${name}`));
    }
    assert.ok(resolveProfiles(root, ["single"]).length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
