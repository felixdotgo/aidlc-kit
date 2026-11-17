/* Agent-loop coordination contracts: loop modes, the provider roster, and loop configuration. */
import { LOOP_MODE, PROVIDERS } from "./constants.js";

export type LoopMode = (typeof LOOP_MODE)[keyof typeof LOOP_MODE];
export const LOOP_PROVIDERS = PROVIDERS;
export type LoopAgent = (typeof LOOP_PROVIDERS)[number];
/** The lead or one worker: its provider and an optional model override.
 *  Without `model` it keeps the provider's own default (opencode falls back
 *  to the shared AIDLC_OPENCODE_MODEL). */
export interface LoopProviderEntry {
  provider: LoopAgent;
  model?: string;
}
/** One worker: a provider entry plus optional capability tags matched against a build item's `requires`.
 *  Every worker also carries two implicit tags: its own worker ID and its provider name. */
export interface LoopWorkerEntry extends LoopProviderEntry {
  tags?: string[];
}
export interface LoopConfig {
  mode: LoopMode;
  /** The lead, `{ provider, model? }`; set together with `workers`. */
  lead?: LoopProviderEntry;
  /** Named workers, each `{ provider, model?, tags? }`; set together with `lead`. */
  workers?: Record<string, LoopWorkerEntry>;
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
  /** Optional token budget: cumulative input + output tokens of a local run record; absent means unlimited. */
  maxTotalTokens?: number;
}
