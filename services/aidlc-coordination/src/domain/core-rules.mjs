/**
 * The lifecycle core's rule functions as the service calls them. The core reports a rule violation as a plain `Error` whose text
 * agents rely on; here every such failure becomes a typed `ValidationError` (or `NotFoundError`) with the same text, so the tool
 * layer shows it as it always did while any other failure of these calls stays an unexpected error.
 */
import { hasCurrentBuildApproval, nextAction, stampLegacyG2Waits, transitionDiagnostics, transitionTask, validateState } from "../lifecycle-core.mjs";
import { ValidationError, deliberate, isTypedError } from "../errors.mjs";

export const ruleHasCurrentBuildApproval = deliberate(hasCurrentBuildApproval);
export const ruleNextAction = deliberate(nextAction);
export const ruleStampLegacyG2Waits = deliberate(stampLegacyG2Waits);
export const ruleTransitionDiagnostics = deliberate(transitionDiagnostics);
export const ruleTransitionTask = deliberate(transitionTask);

const validateStateDeliberately = deliberate(validateState);

/**
 * `validateState` checks state the client supplied, so whatever it throws about malformed content (a rule text, or a `TypeError`
 * from a `null` where an object was expected) is the client's error: it becomes a `ValidationError` with the original message.
 */
export const ruleValidateState = (...args) => {
  try {
    return validateStateDeliberately(...args);
  } catch (error) {
    if (isTypedError(error)) throw error;
    throw new ValidationError(error?.message ?? String(error), { cause: error });
  }
};
