import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileContextIn as compileContext } from "./context-fixture.js";
import { ID_PATTERN, LOOP_PROVIDERS, SMALL_CHANGE_MAX_FILES, WORKER_TAGS_MAX } from "../../src/model.js";
import { loadConfig as loadRuntimeConfig } from "../../src/context-runtime.js";
import type { TaskState } from "../../src/model.js";
import { defaultConfig, includedRuleFiles, loadProjectConfig, resolveEffectiveConfig, resolveProfiles, validateLoopConfig, validateProfile, validateProjectConfig } from "../../src/profiles.js";

const task: TaskState = {
  id: "ctx", title: "Context", type: "infra", phase: "build", gate: "G2_codereview", status: "active", language: "en", risk: "normal", areas: ["root"], branch: "—",
  artifacts: {}, decisions: [{ id: "D", label: "Keep invariant", status: "approved" }], tasks: [], evidence: [], createdAt: "x", updatedAt: "x"
};

test("default configuration exposes no gate auto-pass surface", () => {
  assert.equal("gates" in defaultConfig(), false);
  assert.deepEqual(defaultConfig().smallChange, { enabled: false, maxFiles: SMALL_CHANGE_MAX_FILES.DEFAULT }, "the small track is opt-in");
});

test("smallChange is validated alike by the TS validator, the runtime reader and the config schema", () => {
  const { smallChange: _omitted, ...withoutKey } = defaultConfig();
  assert.equal("smallChange" in validateProjectConfig(withoutKey), false, "an absent key stays absent");
  assert.deepEqual(validateProjectConfig({ ...withoutKey, smallChange: { enabled: true } }).smallChange, { enabled: true, maxFiles: SMALL_CHANGE_MAX_FILES.DEFAULT });
  assert.deepEqual(validateProjectConfig({ ...withoutKey, smallChange: { maxFiles: SMALL_CHANGE_MAX_FILES.MAX } }).smallChange, { enabled: false, maxFiles: SMALL_CHANGE_MAX_FILES.MAX });
  const invalid = [
    { enabled: "yes" }, { maxFiles: SMALL_CHANGE_MAX_FILES.MIN - 1 }, { maxFiles: SMALL_CHANGE_MAX_FILES.MAX + 1 }, { maxFiles: 2.5 },
    { enabled: true, gates: "auto" }, [], "on"
  ];
  for (const value of invalid) assert.throws(() => validateProjectConfig({ ...withoutKey, smallChange: value }), /config\.smallChange/, JSON.stringify(value));
  const root = mkdtempSync(join(tmpdir(), "aidlc-small-config-"));
  try {
    mkdirSync(join(root, ".agents"));
    assert.deepEqual(loadRuntimeConfig(root).smallChange, { enabled: false, maxFiles: SMALL_CHANGE_MAX_FILES.DEFAULT }, "no config file reads as disabled");
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...withoutKey, smallChange: { enabled: true, maxFiles: 5 } }));
    assert.deepEqual(loadRuntimeConfig(root).smallChange, { enabled: true, maxFiles: 5 });
    assert.deepEqual(loadProjectConfig(root).smallChange, { enabled: true, maxFiles: 5 });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...withoutKey, smallChange: { enabled: true, maxFiles: 0 } }));
    assert.throws(() => loadRuntimeConfig(root), /config\.smallChange\.maxFiles/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const schema = JSON.parse(readFileSync("assets/aidlc/schemas/config.schema.json", "utf8")).properties.smallChange;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(Object.keys(schema.properties), ["enabled", "maxFiles"]);
  assert.equal(schema.properties.maxFiles.minimum, SMALL_CHANGE_MAX_FILES.MIN);
  assert.equal(schema.properties.maxFiles.maximum, SMALL_CHANGE_MAX_FILES.MAX);
});

test("the phase packet header and canonical state show a small track, and a standard packet is unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-context-track-"));
  try {
    const config = defaultConfig(); config.context.maxChars = 16_000;
    const standard = compileContext(root, config, task, "build").content;
    assert.match(standard, /^mode: standard$/m);
    assert.doesNotMatch(standard, /"track"/);
    const small = compileContext(root, config, { ...task, track: "small" }, "build").content;
    assert.match(small, /^mode: standard · track: small$/m);
    assert.match(small, /"track": "small"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loop provider validation uses the shared enumeration and deterministic messages", () => {
  assert.deepEqual([...LOOP_PROVIDERS], ["codex", "claude", "opencode"]);
  const roster = { lead: { provider: "opencode" as const }, workers: { worker: { provider: "opencode" as const } } };
  assert.deepEqual(validateLoopConfig({ mode: "local", ...roster }), { mode: "local", ...roster });
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "gemini" }, workers: { worker: { provider: "codex" } } }), (error: unknown) => error instanceof Error && error.message === 'config.loop.lead must be an object { "provider": "codex|claude|opencode", "model"?: "<model>" }');
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "codex" }, workers: { worker: { provider: "gemini" } } }), (error: unknown) => error instanceof Error && error.message === 'config.loop.workers.worker must be an object { "provider": "codex|claude|opencode", "model"?: "<model>", "tags"?: […] }');
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "codex" }, workers: { "-bad": { provider: "codex" } } }), /config\.loop\.workers has an invalid worker ID/);
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "codex" } }), /config\.loop\.workers must be an object/, "lead requires workers");
  assert.throws(() => validateLoopConfig({ mode: "local", workers: { w: { provider: "codex" } } }), /config\.loop\.lead must be an object/, "workers require a lead");
});

test("loop worker tags are validated by the TS validator and mirrored by the config schema", () => {
  const lead = { provider: "codex" as const };
  assert.deepEqual(validateLoopConfig({ mode: "local", lead, workers: { gpu: { provider: "claude", tags: ["gpu", "db.v2"] } } }).workers, { gpu: { provider: "claude", tags: ["gpu", "db.v2"] } });
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "codex", tags: ["gpu"] }, workers: { w: { provider: "codex" } } }), /config\.loop\.lead must be an object/, "the lead takes no tags");
  for (const tags of [["gpu", "gpu"], ["-bad"], [""], "gpu", Array.from({ length: WORKER_TAGS_MAX + 1 }, (_, index) => `t${index}`)]) {
    assert.throws(() => validateLoopConfig({ mode: "local", lead, workers: { w: { provider: "codex", tags } } }), /config\.loop\.workers\.w\.tags must be a list/);
  }
  const schema = JSON.parse(readFileSync("assets/aidlc/schemas/config.schema.json", "utf8"));
  const tagsSchema = schema.$defs.loopWorkerEntry.properties.tags;
  assert.equal(tagsSchema.maxItems, WORKER_TAGS_MAX);
  assert.equal(tagsSchema.items.pattern, ID_PATTERN.source);
  assert.equal(schema.$defs.loop.properties.workers.additionalProperties.$ref, "#/$defs/loopWorkerEntry");
  assert.equal(schema.$defs.loopProviderEntry.properties.tags, undefined);
});

test("loop lead/workers are { provider, model? } objects; bare strings, loop.agents and loop.models are rejected", () => {
  const roster = {
    lead: { provider: "opencode" as const, model: "opencode-go/gpt-6" },
    workers: { "worker-1": { provider: "opencode" as const, model: "opencode-go/deepseek#fast" }, coder: { provider: "codex" as const, model: "gpt-5.2-codex" }, doc: { provider: "claude" as const }, plain: { provider: "opencode" as const } }
  };
  assert.deepEqual(validateLoopConfig({ mode: "local", ...roster }), { mode: "local", ...roster });
  assert.deepEqual(validateLoopConfig({ mode: "local", lead: { provider: "opencode", model: " opencode-go/gpt-6 " }, workers: {} }).lead, { provider: "opencode", model: "opencode-go/gpt-6" });
  assert.throws(() => validateLoopConfig({ mode: "local", lead: "opencode", workers: {} }), /config\.loop\.lead must be an object \{ "provider"/);
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "codex" }, workers: { w: "codex" } }), /config\.loop\.workers\.w must be an object \{ "provider"/);
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { model: "opencode-go/x" }, workers: {} }), /config\.loop\.lead must be an object/);
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "opencode", model: "opencode-go/x", variant: "x" }, workers: {} }), /config\.loop\.lead must be an object/);
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "opencode", model: "no-slash" }, workers: {} }), /config\.loop\.lead\.model must look like provider\/model/);
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "codex" }, workers: { "worker-1": { provider: "opencode", model: "not opencode format" } } }), /config\.loop\.workers\.worker-1\.model must look like provider\/model/);
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "codex", model: "" }, workers: {} }), /config\.loop\.lead\.model must be a non-empty string/);
  assert.throws(() => validateLoopConfig({ mode: "local", lead: { provider: "claude", model: "has space" }, workers: {} }), /config\.loop\.lead\.model must be a non-empty model name/);
  assert.throws(() => validateLoopConfig({ mode: "local", agents: roster }), /config\.loop\.agents is the legacy roster; move lead and workers up into config\.loop/);
  assert.throws(() => validateLoopConfig({ mode: "local", ...roster, models: { lead: { model: "opencode-go/x" } } }), /config\.loop\.models is no longer supported; set model on config\.loop\.lead/);
});

test("loop config accepts the documented pollMs and per-run limits within runtime bounds", () => {
  const roster = { lead: { provider: "codex" as const }, workers: { worker: { provider: "codex" as const } } };
  assert.deepEqual(validateLoopConfig({ mode: "local", ...roster, pollMs: 5000, limits: { maxTurns: 30, turnTimeoutMs: 900000, maxStallTurns: 3 } }), { mode: "local", ...roster, pollMs: 5000, limits: { maxTurns: 30, turnTimeoutMs: 900000, maxStallTurns: 3 } });
  assert.deepEqual(validateLoopConfig({ mode: "off", pollMs: 1000 }), { mode: "off", pollMs: 1000 });
  assert.throws(() => validateLoopConfig({ mode: "local", ...roster, pollMs: 999 }), /config\.loop\.pollMs must be an integer from 1000 to 300000/);
  assert.throws(() => validateLoopConfig({ mode: "local", ...roster, pollMs: 300001 }), /config\.loop\.pollMs/);
  assert.throws(() => validateLoopConfig({ mode: "local", ...roster, limits: { maxTurns: 0 } }), /config\.loop\.limits\.maxTurns must be an integer from 1 to 1000/);
  assert.throws(() => validateLoopConfig({ mode: "local", ...roster, limits: { maxStallTurns: 21 } }), /maxStallTurns must be an integer from 1 to 20/);
  assert.throws(() => validateLoopConfig({ mode: "local", ...roster, limits: { turbo: 1 } }), /config\.loop\.limits supports only/);
  assert.throws(() => validateLoopConfig({ mode: "local", ...roster, limits: { toString: 5 } }), /config\.loop\.limits supports only/);
});

test("loop config treats maxTotalTokens as an optional bounded token budget", () => {
  const roster = { lead: { provider: "codex" as const }, workers: { worker: { provider: "codex" as const } } };
  assert.deepEqual(validateLoopConfig({ mode: "local", ...roster, limits: { maxTurns: 5 } }).limits, { maxTurns: 5 });
  assert.deepEqual(validateLoopConfig({ mode: "local", ...roster, limits: { maxTotalTokens: 2000000 } }).limits, { maxTotalTokens: 2000000 });
  assert.equal(validateLoopConfig({ mode: "local", ...roster, limits: { maxTotalTokens: 1000000000000 } }).limits?.maxTotalTokens, 1000000000000);
  for (const maxTotalTokens of [0, 1.5, 1000000000001, "5000"]) {
    assert.throws(() => validateLoopConfig({ mode: "local", ...roster, limits: { maxTotalTokens } }), /config\.loop\.limits\.maxTotalTokens must be an integer from 1 to 1000000000000/);
  }
});

test("config and profiles are dependency-free, composable, and traversal-safe", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-profile-"));
  try {
    mkdirSync(join(root, ".agents/project/profiles/local/rules"), { recursive: true });
    writeFileSync(join(root, ".agents/project/profiles/local/profile.json"), JSON.stringify({ schemaVersion: 1, id: "local", extends: ["topology/single"], topology: "single", rules: { include: [".agents/project/rules/*.md"] } }));
    mkdirSync(join(root, ".agents/project/rules"), { recursive: true });
    writeFileSync(join(root, ".agents/project/rules/a.md"), "# A\n");
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...defaultConfig(), extends: ["local"], rules: { include: [".agents/project/rules/*.md"] } }));
    assert.deepEqual(resolveProfiles(root, loadProjectConfig(root).extends).map((item) => item.id), ["topology/single", "local"]);
    assert.equal(includedRuleFiles(root, [".agents/project/rules/*.md"]).length, 1);
    const outside = mkdtempSync(join(tmpdir(), "aidlc-outside-"));
    try {
      writeFileSync(join(outside, "escape.md"), "secret");
      symlinkSync(join(outside, "escape.md"), join(root, ".agents/project/rules/escape.md"));
      assert.equal(includedRuleFiles(root, [".agents/project/rules/*.md"]).length, 1);
    } finally { rmSync(outside, { recursive: true, force: true }); }
    assert.throws(() => validateProfile({ schemaVersion: 1, id: "bad", topology: "single", specs: { roots: ["../secret"] } }), /inside the project/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Backlog tracker is opt-in and rejects incomplete or secret-bearing config", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-tracker-config-"));
  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...defaultConfig(), schemaVersion: 3 }));
    assert.equal(loadProjectConfig(root).tracker, undefined);
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...defaultConfig(), schemaVersion: 3, tracker: { enabled: true, provider: "backlog", spaceUrl: "https://team.backlog.com", project: "TEAM", tokenEnv: "BACKLOG_TOKEN", workflow: "scrum", mapping: { gateFieldId: 12 } } }));
    assert.deepEqual(loadProjectConfig(root).tracker?.mapping, { gateFieldId: 12 });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...defaultConfig(), schemaVersion: 3, tracker: { enabled: true, provider: "backlog", spaceUrl: "https://team.backlog.com", project: "TEAM", token: "secret", workflow: "scrum" } }));
    assert.throws(() => loadProjectConfig(root), /complete enabled Backlog/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("context packet includes canonical decisions and honors the configured budget", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-context-"));
  try {
    const config = defaultConfig(); config.context.maxChars = 8_000;
    const packet = compileContext(root, config, task, "build");
    assert.ok(packet.chars <= 8_000);
    assert.match(packet.content, /Keep invariant/);
    assert.match(packet.content, /COSTARS build emphasis/);
    assert.match(packet.content, /CRITICS section/);
    assert.match(packet.content, /Next action \/ stop contract/);
    assert.match(packet.content, /workflow installation and upgrades remain human-only/);
    assert.match(packet.content, /after the user explicitly approves the result at the Review implementation step/);
    assert.match(packet.content, /batch of independent canonical items/i);
    assert.match(packet.content, /before marking items or recording any lifecycle evidence\/state mutation/i);
    assert.match(packet.content, /final\/current authoritative `nextAction`/);
    assert.match(packet.content, /"status": "active"/);
    assert.ok(packet.estimatedTokens > 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("focused build context keeps the remaining item loop visible", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-context-item-"));
  try {
    const config = defaultConfig(); config.context.maxChars = 8_000;
    const multiItem: TaskState = { ...task, tasks: [
      { id: "T1", label: "Current", status: "in_progress" },
      { id: "T2", label: "Next", status: "todo" },
      { id: "T3", label: "Finished", status: "done" }
    ] };
    const packet = compileContext(root, config, multiItem, "build", { itemId: "T1" });
    assert.match(packet.content, /actionable items are T1, T2/);
    assert.match(packet.content, /Item completion is progress for commentary, never a final response/);
    assert.match(packet.content, /--item T1/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("context packet preserves durable handoff and structured next actions", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-context-handoff-"));
  try {
    const config = defaultConfig(); config.context.maxChars = 8_000;
    const blocked: TaskState = { ...task, status: "paused", handoff: { kind: "release_failed", reason: "provider evidence failed", source: "review", recordedAt: "2026-01-01T00:00:00.000Z" } };
    const packet = compileContext(root, config, blocked, "build");
    assert.match(packet.content, /release_failed/); assert.match(packet.content, /provider evidence failed/); assert.match(packet.content, /reopen_g1/); assert.doesNotMatch(packet.content, /gate approve ctx/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("context packet retains only lifecycle-relevant evidence and omits verbose historical detail", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-context-compact-"));
  try {
    const config = defaultConfig(); config.context.maxChars = 8_000;
    const historical: TaskState = {
      ...task,
      evidence: [
        { kind: "approval", gate: "G1_review", result: "pass", source: "old approval", detail: "old detail must not appear", recordedAt: "2026-01-01T00:00:00.000Z" },
        { kind: "approval", gate: "G1_review", result: "fail", source: "reopened G1", detail: "new detail must not appear", recordedAt: "2026-01-02T00:00:00.000Z" },
        { kind: "test", area: "root", result: "pass", source: "current test", detail: "x".repeat(20_000), recordedAt: "2026-01-03T00:00:00.000Z" }
      ]
    };
    const packet = compileContext(root, config, historical, "build");
    assert.match(packet.content, /reopened G1/); assert.match(packet.content, /current test/);
    assert.doesNotMatch(packet.content, /old approval|old detail must not appear|new detail must not appear/);
    assert.doesNotMatch(packet.content, /x{100}/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("context compiler refuses to truncate canonical decisions and invariants", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-context-large-"));
  try {
    const config = defaultConfig(); config.context.maxChars = 4_000;
    const oversized = { ...task, decisions: Array.from({ length: 80 }, (_, index) => ({ id: `D${index}`, label: "x".repeat(100), status: "approved" as const })) };
    assert.throws(() => compileContext(root, config, oversized, "build"), /too small/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("effective config merges parent then child then project with stable arrays and last commands winning", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-effective-"));
  try {
    mkdirSync(join(root, ".agents/project/profiles/base"), { recursive: true });
    mkdirSync(join(root, ".agents/project/profiles/child"), { recursive: true });
    writeFileSync(join(root, ".agents/project/profiles/base/profile.json"), JSON.stringify({ schemaVersion: 1, id: "base", topology: "company/base", specs: { roots: ["specs/base"] }, commands: { test: { command: "base-test", args: [] } }, rules: { include: [".agents/project/rules/base.md"] } }));
    writeFileSync(join(root, ".agents/project/profiles/child/profile.json"), JSON.stringify({ schemaVersion: 1, id: "child", extends: ["base"], topology: "company/monorepo", specs: { roots: ["specs/base", "specs/child"] }, commands: { test: { command: "child-test", args: ["--fast"] }, lint: { command: "child-lint", args: [] } } }));
    const config = defaultConfig(); config.extends = ["child"]; config.specs.roots = ["specs/project", "specs/base"]; config.commands.test = { command: "project-test", args: ["--ci"] };
    const effective = resolveEffectiveConfig(root, config);
    assert.deepEqual(effective.profiles.map((item) => item.id), ["base", "child"]);
    assert.deepEqual(effective.specs.roots, ["specs/base", "specs/child", "specs/project"]);
    assert.deepEqual(effective.commands.test, { command: "project-test", args: ["--ci"] });
    assert.deepEqual(effective.commands.lint, { command: "child-lint", args: [] });
    assert.equal(effective.profiles.at(-1)?.topology, "company/monorepo");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("defaultConfig includes $schema", () => {
  assert.equal(defaultConfig().$schema, "./aidlc/schemas/config.schema.json");
});

test("loadProjectConfig round-trips $schema and preserves the value", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-schema-roundtrip-"));
  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    const value = "./aidlc/schemas/config.schema.json";
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...defaultConfig(), $schema: value }));
    assert.equal(loadProjectConfig(root).$schema, value);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("loadProjectConfig throws on invalid $schema", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-schema-invalid-"));
  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...defaultConfig(), $schema: 42 }));
    assert.throws(() => loadProjectConfig(root), (error: unknown) => error instanceof Error && error.message === "config.$schema must be a string of at most 512 characters");
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...defaultConfig(), $schema: "x".repeat(513) }));
    assert.throws(() => loadProjectConfig(root), (error: unknown) => error instanceof Error && error.message === "config.$schema must be a string of at most 512 characters");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
