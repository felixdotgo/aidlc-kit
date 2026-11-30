import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyMcpSetup, planMcpSetup } from "../../src/mcp-setup.js";
import { defaultConfig } from "../../src/profiles.js";

const options = (root: string, dryRun: boolean) => ({ root, template: join(process.cwd(), "services/aidlc-coordination"), dryRun, deployment: "docker" as const, storage: "sqlite" as const, bind: "localhost" as const, workspace: "demo", pollMs: 30_000, tokenEnv: "AIDLC_MCP_TOKEN", providers: ["jira"], enable: false });

test("MCP setup previews safely and scaffolds Docker while keeping MCP disabled", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-mcp-setup-"));
  try {
    const preview = planMcpSetup(options(root, true));
    assert.equal(preview.config.enabled, false); assert.equal(existsSync(join(root, ".agents/aidlc-coordination")), false);
    const applied = applyMcpSetup(options(root, false));
    assert.equal(applied.target, join(root, ".agents/aidlc-coordination"));
    assert.equal(existsSync(join(applied.target, "compose.yaml")), true);
    assert.deepEqual(JSON.parse(readFileSync(join(root, ".agents/config.json"), "utf8")), { ...defaultConfig(), mcp: { enabled: false } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("MCP setup preserves $schema and toggles mcp.enabled", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-mcp-schema-"));
  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ schemaVersion: 2, extends: ["topology/single"], specs: { roots: [] }, commands: {}, rules: { include: [] }, risk: { default: "normal" }, context: { maxChars: 16000 }, agentState: {}, "$schema": "./aidlc/schemas/config.schema.json" }));
    const applied = applyMcpSetup({ ...options(root, false), enable: true });
    const config = JSON.parse(readFileSync(join(root, ".agents/config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(config.$schema, "./aidlc/schemas/config.schema.json");
    assert.equal(config.schemaVersion, 2);
    assert.deepEqual(config.mcp, { enabled: true, endpoint: "http://127.0.0.1:8787/mcp", workspace: "demo", tokenEnv: "AIDLC_MCP_TOKEN", pollMs: 30_000, providers: ["jira"] });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("MCP setup fails fast on an invalid existing config and leaves it unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-mcp-invalid-"));
  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    const invalid = JSON.stringify({ schemaVersion: 2, extends: ["topology/single"], specs: { roots: [] }, commands: {}, rules: { include: [] }, risk: { default: "normal" }, context: { maxChars: 1000 }, agentState: {} });
    writeFileSync(join(root, ".agents/config.json"), invalid);
    assert.throws(() => applyMcpSetup({ ...options(root, false), enable: true }), (error: unknown) => error instanceof Error && error.message === "context.maxChars must be an integer from 4000 to 128000");
    assert.equal(readFileSync(join(root, ".agents/config.json"), "utf8"), invalid);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const validConfig = () => JSON.stringify({ ...defaultConfig() });
const listFiles = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : [];

test("MCP setup with an invalid existing config writes nothing at all", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-mcp-untouched-"));
  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, ".agents/config.json"), JSON.stringify({ ...defaultConfig(), context: { maxChars: 1 } }));
    assert.throws(() => applyMcpSetup({ ...options(root, false), enable: true }));
    assert.equal(existsSync(join(root, ".agents/aidlc-coordination")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("MCP setup refuses a symlinked coordination directory and writes nothing through it", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-mcp-link-"));
  const outside = mkdtempSync(join(tmpdir(), "aidlc-mcp-outside-"));
  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(root, ".agents/config.json"), validConfig());
    symlinkSync(outside, join(root, ".agents/aidlc-coordination"));
    assert.throws(() => applyMcpSetup(options(root, false)), /symlink/);
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(readFileSync(join(root, ".agents/config.json"), "utf8"), validConfig());
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("MCP setup refuses a symlinked config.json and a symlinked nested template directory", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-mcp-link2-"));
  const outside = mkdtempSync(join(tmpdir(), "aidlc-mcp-outside2-"));
  try {
    mkdirSync(join(root, ".agents"), { recursive: true });
    writeFileSync(join(outside, "real.json"), validConfig());
    symlinkSync(join(outside, "real.json"), join(root, ".agents/config.json"));
    assert.throws(() => applyMcpSetup(options(root, false)), /symlink/);
    assert.equal(readFileSync(join(outside, "real.json"), "utf8"), validConfig());
    rmSync(join(root, ".agents/config.json"));
    mkdirSync(join(root, ".agents/aidlc-coordination"), { recursive: true });
    symlinkSync(outside, join(root, ".agents/aidlc-coordination/src"));
    assert.throws(() => applyMcpSetup(options(root, false)), /symlink/);
    assert.deepEqual(readdirSync(outside), ["real.json"]);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test(".env.example carries no guessable secret and the service stays fail-closed", () => {
  for (const [bind, storage] of [["network", "postgres"], ["network", "sqlite"], ["localhost", "postgres"]] as const) {
    const root = mkdtempSync(join(tmpdir(), "aidlc-mcp-env-"));
    try {
      applyMcpSetup({ ...options(root, false), bind, storage });
      const env = readFileSync(join(root, ".agents/aidlc-coordination/.env.example"), "utf8");
      assert.doesNotMatch(env, /set-.*-outside-git|change-me|aidlc:/);
      assert.match(env, /^MCP_STATE_AUTH_TOKEN=$/m);
      if (storage === "postgres") { assert.match(env, /^MCP_STATE_POSTGRES_URL=$/m); assert.match(env, /^MCP_POSTGRES_PASSWORD=$/m); }
      if (bind === "network") assert.match(env, /^# .*empty/m);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test("MCP setup preview lists exactly the top-level entries that are written", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-mcp-preview-"));
  try {
    const preview = planMcpSetup(options(root, true));
    applyMcpSetup(options(root, false));
    const written = readdirSync(preview.target).sort();
    assert.deepEqual(preview.files.map((entry) => entry.replace(/\/$/, "")).sort(), written);
    assert.equal(listFiles(preview.target).includes("node_modules"), false);
    const remote = planMcpSetup({ ...options(root, true), deployment: "remote" });
    assert.deepEqual(remote.files, [".env.example"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
