/* Domain enumerations for the task lifecycle, derived from the shared constants. */
import type { DECISION_STATUS, DIAGNOSTIC_LEVEL, GATE, HANDOFF_KIND, PHASE, RISK_LEVEL, STATE_MUTATION_MODE, TASK_STATUS, TASK_TRACK } from "./constants.js";

export type AgentId = string;
export type StateMutationMode = (typeof STATE_MUTATION_MODE)[keyof typeof STATE_MUTATION_MODE];
export type Phase = (typeof PHASE)[keyof typeof PHASE];
export type Gate = (typeof GATE)[keyof typeof GATE];
export type TaskStatus = (typeof TASK_STATUS)[keyof typeof TASK_STATUS];
export type RiskLevel = (typeof RISK_LEVEL)[keyof typeof RISK_LEVEL];
export type TaskTrack = (typeof TASK_TRACK)[keyof typeof TASK_TRACK];
export type DecisionStatus = (typeof DECISION_STATUS)[keyof typeof DECISION_STATUS];
export type HandoffKind = (typeof HANDOFF_KIND)[keyof typeof HANDOFF_KIND];

/* Shared diagnostic vocabulary emitted by gate and transition checks. */
export interface Diagnostic {
  level: (typeof DIAGNOSTIC_LEVEL)[keyof typeof DIAGNOSTIC_LEVEL];
  code: string;
  message: string;
}
