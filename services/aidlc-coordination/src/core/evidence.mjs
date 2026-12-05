/**
 * Responsibility: read-only predicates over a task's evidence log (approvals, current-build verification and review, repair bounds).
 */
/** @typedef {import("./types.mjs").Evidence} Evidence */
/** @typedef {import("./types.mjs").Task} Task */
import { BUILD_START_GATE, EVIDENCE_KIND, EVIDENCE_RESULT, VERIFICATION_EVIDENCE_KINDS } from "../constants/index.mjs";

/** Area bucket for verification failures that name no area. */
const UNSCOPED_AREA = "unscoped";
/** Failed verification cycles in one area that exhaust the repair bound. */
export const VERIFY_FAILURE_LIMIT = 3;
/** Failed review passes that exhaust the repair bound. */
const REVIEW_FAILURE_LIMIT = 2;

const latestInOrder = (/** @type {Evidence[]} */ items, /** @type {(item: Evidence) => boolean} */ predicate) => {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(/** @type {Evidence} */ (items[index]))) return items[index];
  }
  return undefined;
};

/** Latest approval evidence recorded for `gate`, if any. */
export const latestApproval = (/** @type {Task} */ task, /** @type {string} */ gate) => {
  return latestInOrder(task.evidence, (/** @type {Evidence} */ item) => item.kind === EVIDENCE_KIND.APPROVAL && item.gate === gate);
};

/** Index of the latest passing G1 approval: evidence after it belongs to the current build. */
export const buildBoundary = (/** @type {Task} */ task) => {
  let boundary;
  for (let index = 0; index < task.evidence.length; index += 1) {
    const item = /** @type {Evidence} */ (task.evidence[index]);
    if (item.kind === EVIDENCE_KIND.APPROVAL && item.gate === BUILD_START_GATE && item.result === EVIDENCE_RESULT.PASS) {
      boundary = index;
    }
  }
  return boundary;
};

/** True when the latest approval of `gate` passed. */
export const hasApproval = (/** @type {Task} */ task, /** @type {string} */ gate) => latestApproval(task, gate)?.result === EVIDENCE_RESULT.PASS;

const currentBuildEvidence = (/** @type {Task} */ task) => {
  const boundary = buildBoundary(task);
  return boundary === undefined ? [] : task.evidence.slice(boundary + 1);
};

/** True when the latest approval of `gate` within the current build passed. */
export const hasCurrentBuildApproval = (/** @type {Task} */ task, /** @type {string} */ gate) => {
  const latest = latestInOrder(currentBuildEvidence(task), (/** @type {Evidence} */ item) => item.kind === EVIDENCE_KIND.APPROVAL && item.gate === gate);
  return latest?.result === EVIDENCE_RESULT.PASS;
};

/** True when every verification kind recorded for `area` in the current build last passed. */
export const hasAreaVerification = (/** @type {Task} */ task, /** @type {string} */ area) => {
  const evidence = currentBuildEvidence(task).filter((item) => {
    return VERIFICATION_EVIDENCE_KINDS.includes(item.kind) && (item.area === area || (!item.area && task.areas.length === 1));
  });
  const kinds = [...new Set(evidence.map((item) => item.kind))];
  return kinds.length > 0
    && kinds.every((kind) => latestInOrder(evidence, (/** @type {Evidence} */ item) => item.kind === kind)?.result === EVIDENCE_RESULT.PASS);
};

/** True when every affected area has passing current-build verification. */
export const hasVerification = (/** @type {Task} */ task) => task.areas.every((area) => hasAreaVerification(task, area));

/** True when the latest current-build code-review evidence passed. */
export const hasReview = (/** @type {Task} */ task) => {
  return latestInOrder(currentBuildEvidence(task), (/** @type {Evidence} */ item) => item.kind === EVIDENCE_KIND.REVIEW)?.result === EVIDENCE_RESULT.PASS;
};

/** Count failed verification evidence per area. */
const verifyFailuresByArea = (/** @type {Task} */ task, /** @type {Evidence[]} */ evidence) => {
  const counts = new Map();
  for (const item of evidence) {
    if (VERIFICATION_EVIDENCE_KINDS.includes(item.kind) && item.result === EVIDENCE_RESULT.FAIL) {
      const area = item.area ?? (task.areas.length === 1 ? task.areas[0] : UNSCOPED_AREA);
      counts.set(area, (counts.get(area) ?? 0) + 1);
    }
  }
  return Object.fromEntries(counts);
};

/** Failed verify/review counts of the current build and whether the repair bounds are exhausted. */
export const repairBounds = (/** @type {Task} */ task) => {
  const evidence = currentBuildEvidence(task);
  const verifyFailures = verifyFailuresByArea(task, evidence);
  const reviewFailures = evidence.filter((item) => item.kind === EVIDENCE_KIND.REVIEW && item.result === EVIDENCE_RESULT.FAIL).length;
  const exhaustedAreas = Object.entries(verifyFailures).filter(([, count]) => count >= VERIFY_FAILURE_LIMIT).map(([area]) => area).sort();
  return {
    verifyFailures,
    reviewFailures,
    exhaustedAreas,
    verifyExhausted: exhaustedAreas.length > 0,
    reviewExhausted: reviewFailures >= REVIEW_FAILURE_LIMIT
  };
};
