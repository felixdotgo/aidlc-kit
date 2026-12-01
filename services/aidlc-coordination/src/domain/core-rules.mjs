/**
 * The lifecycle core's rule functions as the service calls them. The core reports a rule violation as a plain `Error` whose text
 * agents rely on; here every such failure becomes a typed `ValidationError` (or `NotFoundError`) with the same text, so the tool
 * layer shows it as it always did while any other failure of these calls stays an unexpected error.
 */
import { hasCurrentBuildApproval, nextAction, stampLegacyG2Waits, transitionDiagnostics, transitionTask, validateState } from "../lifecycle-core.mjs";
import { deliberate } from "../errors.mjs";

export const ruleHasCurrentBuildApproval = deliberate(hasCurrentBuildApproval);
export const ruleNextAction = deliberate(nextAction);
export const ruleStampLegacyG2Waits = deliberate(stampLegacyG2Waits);
export const ruleTransitionDiagnostics = deliberate(transitionDiagnostics);
export const ruleTransitionTask = deliberate(transitionTask);
export const ruleValidateState = deliberate(validateState);
