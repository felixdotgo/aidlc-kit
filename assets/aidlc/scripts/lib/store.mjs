/**
 * Responsibility: the canonical lifecycle core's public surface. This barrel re-exports the cohesive modules under `./core/`
 * so every importer (installed scripts, runtime, TypeScript facade, coordination service) keeps one stable import path.
 */
export { assertNoSymlinkPath, safeResolvedPath, writeProjection as writeAtomic } from "./fs-safe.mjs";
export { archivedSummary, taskRecordContent } from "./core/archive.mjs";
export {
  buildBoundary, hasApproval, hasAreaVerification, hasCurrentBuildApproval, hasReview, hasVerification, latestApproval, repairBounds
} from "./core/evidence.mjs";
export {
  approveAndAdvance, checkGate, closeTask, handoffTask, reopenTask, supersedeTask, transitionDiagnostics, transitionTask
} from "./core/gates.mjs";
export {
  createLessonIndex, lessonStateDigest, rebuildLessonIndex, recordLesson, recordNoLessons, searchLessons
} from "./core/lessons.mjs";
export {
  assignWorkers, concurrentItemPairs, DEFER_REASON, effectiveWorkers, invalidWorkerTags, loopPartitionStrict, noEligibleWorkerError,
  partitionDiagnostics, pathOverlaps, pathsOverlap, readyTaskItems, selectBuildBatch
} from "./core/items.mjs";
export { acquireStateLock } from "./core/lock.mjs";
export {
  emptyMemoryRegistry, loadMemoryRegistry, promoteAgenticMemory, retireAgenticMemory, saveMemoryRegistry, selectAgenticMemory,
  validateMemoryRegistry
} from "./core/memory.mjs";
export { isLegacyG2Wait, legacyG2WaitSource, migrateState, stampLegacyG2Waits } from "./core/migrate.mjs";
export {
  acknowledgeSwitch, addEvidence, assertFeaturePrerequisites, completeItem, createTask, linkFeatureTask, normalizeTitle, recordTaskCommit,
  setDecision, setItem, setTaskStatus, setTaskTrackStandard, splitCsv, upsertFeatureMember
} from "./core/mutations.mjs";
export { nextAction } from "./core/next-action.mjs";
export { COMMAND_PLACEHOLDER, LIFECYCLE_COMMAND, formatCommand, formatRemoteCommand, rewriteLocalCommandsInText } from "./core/commands.mjs";
export { lessonIndexPath, memoryRegistryPath, stateLockPath, statePath } from "./core/paths.mjs";
export { emptyState, loadState, loadTask, saveState } from "./core/persist.mjs";
export { formatDiagnostics, formatGateView, gateView, renderViews, renderWorkplan, workplanScope } from "./core/render.mjs";
export { digest, ownEntry, setOwnEntry, terminal } from "./core/shared.mjs";
export {
  changedIgnoredProtectedPaths, combinedConfirmationApplies, isLoopOwnedTask, isSmallChangeForbiddenPath, isSmallTrack, parseSmallChangeConfig,
  readSmallChangeConfig, smallChangePaths, smallTrackCreationBlockers, smallTrackIneligibility
} from "./core/small-change.mjs";
export { listTaskSummaries } from "./core/task-list.mjs";
export { validateState } from "./core/validate.mjs";
