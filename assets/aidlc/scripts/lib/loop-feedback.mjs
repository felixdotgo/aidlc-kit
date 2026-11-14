/**
 * Reviewer feedback owned by the task evidence: detects the human gate-cancel
 * diagnostics the lead has not yet consumed.
 */
import { EVIDENCE_KIND, EVIDENCE_RESULT, GATE } from "./constants/index.mjs";

const FEEDBACK_GATES = [GATE.G0_CONFIRM, GATE.G1_REVIEW, GATE.G2_CODEREVIEW];
/** Evidence detail recorded when a human cancels a gate wait with feedback. */
const FEEDBACK_DETAIL = new RegExp(`^Cancelled gate wait at (${FEEDBACK_GATES.join("|")}): `);

/** True when `later` is a passing approval of `gate`. */
function approvesGate(later, gate) {
  return later?.kind === EVIDENCE_KIND.APPROVAL && later.result === EVIDENCE_RESULT.PASS && later.gate === gate;
}

/**
 * Reviewer feedback recorded on the task that the lead has not yet consumed:
 * the `Cancelled gate wait` diagnostics with no later passing approval of the same gate.
 */
export function pendingFeedback(task) {
  const evidence = Array.isArray(task?.evidence) ? task.evidence : [];
  const pending = [];
  for (let i = 0; i < evidence.length; i++) {
    const entry = evidence[i];
    if (entry?.kind !== EVIDENCE_KIND.DIAGNOSTIC || typeof entry.detail !== "string") continue;
    const match = entry.detail.match(FEEDBACK_DETAIL);
    if (!match) continue;
    const approvedAfter = evidence.slice(i + 1).some((later) => approvesGate(later, match[1]));
    if (!approvedAfter) pending.push(entry.detail);
  }
  return pending;
}
