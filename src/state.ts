/**
 * Facade for the lifecycle-state domain. Behavior-preserving re-export of the
 * canonical shared module plus TypeScript-only helpers; import paths from
 * outside remain unchanged. All lifecycle logic delegates to the canonical
 * `.mjs` module (`assets/aidlc/scripts/lib/store.mjs`).
 */
export {
  acquireStateLock, archivedSummary, assertNoSymlinkPath, buildBoundary, closeTask, concurrentItemPairs,
  createLessonIndex, digest, emptyMemoryRegistry, emptyState, handoffTask, hasApproval, hasAreaVerification,
  hasCurrentBuildApproval, hasReview, hasVerification, isLegacyG2Wait, latestApproval, legacyG2WaitSource,
  lessonStateDigest, listTaskSummaries, loadMemoryRegistry, loadState, loadTask, loopPartitionStrict,
  migrateState, nextAction, partitionDiagnostics, pathOverlaps, pathsOverlap, promoteAgenticMemory,
  readyTaskItems, rebuildLessonIndex, recordLesson, recordNoLessons, renderViews, renderWorkplan, reopenTask,
  repairBounds, retireAgenticMemory, safeResolvedPath, saveMemoryRegistry, saveState, searchLessons,
  selectAgenticMemory, stampLegacyG2Waits, supersedeTask, taskRecordContent, terminal, transitionDiagnostics,
  transitionTask, validateMemoryRegistry, validateState, workplanScope, writeAtomic,
  /* Task mutations */
  acknowledgeSwitch, addEvidence, assertFeaturePrerequisites, completeItem, createTask, linkFeatureTask, setDecision,
  setItem, setTaskStatus, splitCsv, upsertFeatureMember
} from "./state/shared.js";
/* Gate checks and views */
export { LIFECYCLE_COMMAND } from "./state/shared.js";
export { approveAndAdvance, checkGate, formatDiagnostics, formatGateView, gateView } from "./state/shared.js";
export type { GateView, GateViewFormat } from "./state/shared.js";
export type { CommandDescriptor, LifecycleCommandOp } from "./state/shared.js";
export type { AddEvidenceInput, CompleteItemInput, CreateTaskInput, FeatureManifest, NextAction, NextActionActions, RepairBounds, SetDecisionInput, SetItemInput, SetTaskStatusInput, StateLockOptions, TaskSummary } from "./state/shared.js";
export { assertTaskArtifactPath } from "./state/guards.js";
export { prepareV4Migration } from "./state/migrate.js";
export { archiveRecordPath, dbPathRelative, lessonIndexPath, memoryRegistryPath, stateLockGuardPath, stateLockPath, statePath } from "./state/paths.js";
