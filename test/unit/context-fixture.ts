import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compileContext } from "../../src/context-runtime.js";
import type { ContextOptions, ContextPacket } from "../../src/context-runtime.js";
import type { Phase, ProjectConfig, TaskState } from "../../src/model.js";

const PHASE_CONTRACTS = ["phase-clarify.md", "phase-plan.md", "phase-build.md", "phase-wrap.md"];

/** Compiles a packet the way the installed scripts do: config and phase contracts are read from the project root. */
export const compileContextIn = (root: string, config: ProjectConfig, task: TaskState, phase: Phase, options: ContextOptions = {}): ContextPacket => {
  mkdirSync(join(root, ".agents/aidlc"), { recursive: true });
  for (const file of PHASE_CONTRACTS) cpSync(resolve("assets/aidlc", file), join(root, ".agents/aidlc", file));
  writeFileSync(join(root, ".agents/config.json"), JSON.stringify(config));
  return compileContext(root, task, phase, options);
};
