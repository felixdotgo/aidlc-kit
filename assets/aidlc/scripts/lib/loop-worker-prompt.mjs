/** The worker prompt contract: the instruction footer appended to every worker prompt and the completion marker. */
import { COMPLETION_MARKER } from "./constants/index.mjs";

/** Shared tail of every worker instruction footer: how the worker reports its commit message and completion. */
const COMMIT_INSTRUCTION = `a Conventional Commits message on its own line as AI-DLC-COMMIT: type(scope): subject `
  + `(for example AI-DLC-COMMIT: docs(ui): add web UI improvement proposal), followed by ${COMPLETION_MARKER} on its own line.`;

/**
 * The instruction footer appended to every worker prompt. The wording of the scope sentence,
 * the lifecycle sentence and the commit lead-in differs per path; the commit-message and
 * completion-marker instruction is identical.
 */
export function workerInstructionFooter({ scope, lifecycle, commitLeadIn }) {
  return `${scope} ${lifecycle} ${commitLeadIn} ${COMMIT_INSTRUCTION}`;
}

/** True when the worker's final answer carries the completion marker on a line of its own. */
export function hasCompletionMarker(resultText) {
  return typeof resultText === "string" && resultText.split(/\r?\n/).some((line) => line.trim() === COMPLETION_MARKER);
}
