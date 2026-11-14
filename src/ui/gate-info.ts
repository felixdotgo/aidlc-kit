/** The dashboard's one table of what each human gate is: its label, the phase it guards, and the artifact reviewed there. */
import { ARTIFACT, GATE, PHASE } from "../model.js";

export interface GateInfo {
  /** Human wording shown in pills, headings and notifications. */
  label: string;
  /** The phase this gate guards. */
  phase: string;
  /** The artifact a reviewer most likely needs at this gate (opens by default). */
  artifact: string;
}

/** Every human gate (the `none` gate has no entry). */
export const GATE_INFO: Record<string, GateInfo> = {
  [GATE.G0_CONFIRM]: { label: "Confirm requirements", phase: PHASE.CLARIFY, artifact: ARTIFACT.INTENT },
  [GATE.G1_REVIEW]: { label: "Approve plan", phase: PHASE.PLAN, artifact: ARTIFACT.DESIGN },
  [GATE.G2_CODEREVIEW]: { label: "Review implementation", phase: PHASE.BUILD, artifact: ARTIFACT.WORKPLAN },
};

/** The human gates in lifecycle order. */
export const HUMAN_GATES: string[] = Object.keys(GATE_INFO);

/** Gate → label. */
export const GATE_LABELS: Record<string, string> = Object.fromEntries(Object.entries(GATE_INFO).map(([gate, info]) => [gate, info.label]));

/**
 * Phase → its human gate. Unlike the shared `PHASE_GATE`, wrap and done have no entry
 * (the shared table maps them to the truthy value `none`), so the stepper shows "no gate" there.
 */
export const PHASE_GATE: Record<string, string> = Object.fromEntries(Object.entries(GATE_INFO).map(([gate, info]) => [info.phase, gate]));

/** Gate → the artifact opened by default while the task waits there. */
export const GATE_ARTIFACT: Record<string, string> = Object.fromEntries(Object.entries(GATE_INFO).map(([gate, info]) => [gate, info.artifact]));

/** The label of a gate; unknown gates are shown by their own value. */
export const gateLabel = (gate: string): string => GATE_LABELS[gate] ?? gate;
