/**
 * Thin typed facade over the canonical context/profile runtime
 * (`assets/aidlc/scripts/lib/context-runtime.mjs`). The canonical module is the single source of
 * profile resolution, effective-config merging, rule-file inclusion and phase-packet compilation shared
 * with the installed scripts; every export here delegates to it.
 */
import * as canonicalModule from "../assets/aidlc/scripts/lib/context-runtime.mjs";
// allowJs infers types from the JS source; this facade owns the typing, so treat the module as untyped.
const canonical: any = canonicalModule;
import type { CONTEXT_MODE } from "./model.js";
import type { CommandSpec, Evidence, McpConfig, Phase, Profile, ProjectConfig, RiskLevel, SmallChangeConfig, TaskState } from "./model.js";

export interface ContextPacket {
  content: string;
  chars: number;
  estimatedTokens: number;
  omittedRules: string[];
}

export interface ContextOptions { mode?: (typeof CONTEXT_MODE)[keyof typeof CONTEXT_MODE]; itemId?: string }

/** Project config as the canonical runtime loads it (`.agents/config.json` subset used for packets). */
export interface RuntimeConfig {
  extends: string[];
  specs: { roots: string[] };
  commands: Record<string, CommandSpec>;
  rules: { include: string[] };
  risk: { default: RiskLevel };
  context: { maxChars: number };
  mcp: McpConfig;
  smallChange: SmallChangeConfig;
}

export interface EffectiveConfig {
  profiles: Profile[];
  discovery: { roots: string[]; workspaceMarkers: string[] };
  specs: { roots: string[] };
  commands: Record<string, CommandSpec>;
  rules: { include: string[] };
  risk: { default: RiskLevel };
  context: { maxChars: number };
  mcp: McpConfig;
}

/* Small validators */
export const safeRelative = (path: string, label: string): string => canonical.safeRelative(path, label);
export const object = (value: unknown, label: string): Record<string, unknown> => canonical.object(value, label);
export const strings = (value: unknown, label: string): string[] => canonical.strings(value, label);
export const command = (value: unknown, label: string): CommandSpec => canonical.command(value, label);
export const commands = (value: unknown, label: string): Record<string, CommandSpec> => canonical.commands(value, label);
export const smallChange = (value: unknown): SmallChangeConfig => canonical.smallChange(value);

/* Profiles and effective configuration */
export const builtInProfiles: Readonly<Record<string, Profile>> = canonical.builtInProfiles;
export const validateProfile = (value: unknown, label: string): Profile => canonical.validateProfile(value, label);
export const loadConfig = (root: string): RuntimeConfig => canonical.loadConfig(root);
export const resolveProfiles = (root: string, ids: string[]): Profile[] => canonical.resolveProfiles(root, ids);
export const resolveEffectiveConfig = (root: string, config: Pick<ProjectConfig, "extends" | "specs" | "commands" | "rules" | "risk" | "context" | "mcp">): EffectiveConfig =>
  canonical.resolveEffectiveConfig(root, config);
export const includedRuleFiles = (root: string, patterns: string[]): string[] => canonical.includedRuleFiles(root, patterns);

/* Phase packets */
export const requiredEvidence = (task: TaskState): Evidence[] => canonical.requiredEvidence(task);
/** Compiles the phase context packet for a task; project config is read from `<root>/.agents/config.json`. */
export const compileContext = (root: string, task: TaskState, phase: Phase = task.phase, options: ContextOptions = {}): ContextPacket =>
  canonical.compileContext(root, task, phase, options);
