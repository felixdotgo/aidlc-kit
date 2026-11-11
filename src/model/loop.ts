/* Agent-loop coordination contracts: loop modes, the provider roster, and loop configuration. */
export type LoopMode = "off" | "local" | "fleet";
export const LOOP_PROVIDERS = Object.freeze(["codex", "claude", "opencode"] as const);
export type LoopAgent = (typeof LOOP_PROVIDERS)[number];
/** A per-agent model override: an object with an explicit `model` field, never a bare string. */
export interface LoopModelEntry {
  model: string;
}
/** Per-agent model overrides: `lead` and named workers, mirroring `LoopConfig.agents`. */
export interface LoopModelConfig {
  lead?: LoopModelEntry;
  workers?: Record<string, LoopModelEntry>;
}
export interface LoopConfig {
  mode: LoopMode;
  agents?: { lead: LoopAgent; workers: Record<string, LoopAgent> };
  /** Per-agent model overrides (`{ lead: { model }, workers: { id: { model } } }`);
   *  an agent without an entry keeps the provider's own default. */
  models?: LoopModelConfig;
  workerImage?: Partial<Record<LoopAgent, string>>;
  /** Local daemon canonical-state poll interval (1000–300000 ms). */
  pollMs?: number;
  /** Per-run lead loop limits; bounds mirror `validateLimits` in loop-runtime.mjs. */
  limits?: LoopLimits;
}

export interface LoopLimits {
  maxTurns?: number;
  turnTimeoutMs?: number;
  maxStallTurns?: number;
}
