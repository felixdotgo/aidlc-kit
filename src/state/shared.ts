/**
 * Thin typed facade over the canonical AI-DLC store module
 * (`assets/aidlc/scripts/lib/store.mjs`). The canonical module is the single
 * source of lifecycle logic shared by the installed scripts, the coordination
 * service, and this TypeScript side; every export here delegates to it.
 */
import * as canonicalModule from "../../assets/aidlc/scripts/lib/store.mjs";
// allowJs infers types from the JS source; this facade owns the typing, so treat the module as untyped.
const canonical: any = canonicalModule;
import type { NEXT_ACTION, OUTPUT_FORMAT, PHASE, SUMMARY_SOURCE, TASK_STATUS } from "../model.js";
import type { AgenticMemoryEntry, AgenticMemoryRegistry, ArchivedTaskSummary, Diagnostic, Evidence, Gate, HandoffKind, LessonIndex, LessonIndexEntry, LessonRecord, Phase, TaskState, WorkflowState } from "../model.js";

type ValueOf<T> = T[keyof T];

export interface StateLockOptions { timeoutMs?: number; retryMs?: number; staleMs?: number; }
export interface TaskSummary { id: string; title: string; phase: Phase; gate: Gate; status: TaskState["status"]; risk: TaskState["risk"]; areas: string[]; updatedAt: string; source: (typeof SUMMARY_SOURCE)[keyof typeof SUMMARY_SOURCE] }
export interface RepairBounds { verifyFailures: Record<string, number>; reviewFailures: number; exhaustedAreas: string[]; verifyExhausted: boolean; reviewExhausted: boolean; }
/** Logical follow-up commands `nextAction` describes as data (see `lib/core/commands.mjs`). */
export const LIFECYCLE_COMMAND: Readonly<Record<"PHASE_CONTEXT" | "GATE_APPROVE" | "TASK_STATUS" | "TASK_REOPEN" | "TASK_CREATE" | "TASK_SUPERSEDE" | "TASK_CLOSE" | "TASK_HANDOFF", string>> = canonical.LIFECYCLE_COMMAND;
export type LifecycleCommandOp = string;
export interface CommandDescriptor { op: LifecycleCommandOp; taskId: string; args: Record<string, string> }
export type NextActionActions = Array<{ id: "reopen_g1" | "create_successor" | "supersede" | "close" | "record_handoff" | "resume"; command: string; action?: CommandDescriptor }>;
export interface NextAction {
  classification: ValueOf<typeof NEXT_ACTION>;
  phase: Phase;
  gate: Gate;
  command?: string;
  action?: CommandDescriptor;
  outcome?: typeof TASK_STATUS.CLOSED | typeof TASK_STATUS.SUPERSEDED;
  successorTaskId?: string;
  itemId?: string;
  remainingItems?: number;
  actions?: NextActionActions;
  reason: string;
}
type Item = TaskState["tasks"][number];
export type GateViewFormat = ValueOf<typeof OUTPUT_FORMAT>;
export interface GateView {
  schemaVersion: number;
  gate: Gate;
  icon: string;
  title: string;
  action: string;
  task: { id: string; title: string; status: TaskState["status"]; risk: TaskState["risk"]; areas: string[] };
  artifacts: Array<{ name: string; path: string }>;
  decisions: Record<string, number>;
  execution: Record<string, number>;
  evidence: Array<{ kind: string; result: string; source: string }>;
  diagnostics: Array<{ level: string; code: string; message: string }>;
}

/* Storage helpers */
export const digest = (content: string): string => canonical.digest(content);
export const terminal = (task: TaskState): boolean => canonical.terminal(task);
export const taskRecordContent = (task: TaskState): string => canonical.taskRecordContent(task);
export const archivedSummary = (task: TaskState, content?: string): ArchivedTaskSummary => canonical.archivedSummary(task, content) as ArchivedTaskSummary;
export const assertNoSymlinkPath = (root: string, relative: string): void => canonical.assertNoSymlinkPath(root, relative);
export const safeResolvedPath = (root: string, relative: string): string => canonical.safeResolvedPath(root, relative);
export const writeAtomic = (path: string, content: string): void => canonical.writeAtomic(path, content);

/* Canonical state persistence */
export const emptyState = (): WorkflowState => canonical.emptyState();
export const legacyG2WaitSource: string = canonical.legacyG2WaitSource;
export const loadState = (root: string): WorkflowState => canonical.loadState(root);
export const loadTask = (root: string, id: string, state?: WorkflowState): TaskState | undefined => canonical.loadTask(root, id, state);
export const saveState = (root: string, state: WorkflowState): string[] => canonical.saveState(root, state);
export const validateState = (value: unknown): WorkflowState => canonical.validateState(value);
export const acquireStateLock = (root: string, options: StateLockOptions = {}): (() => void) => canonical.acquireStateLock(root, options);

/* Migration */
export const stampLegacyG2Waits = (state: WorkflowState): string[] => canonical.stampLegacyG2Waits(state);
export const migrateState = (root: string, state?: WorkflowState): { migrated: boolean; archived: string[]; stamped: string[] } => canonical.migrateState(root, state);

/* Transitions */
export const latestApproval = (task: TaskState, gate: Gate): Evidence | undefined => canonical.latestApproval(task, gate);
export const buildBoundary = (task: TaskState): number | undefined => canonical.buildBoundary(task);
export const hasApproval = (task: TaskState, gate: Gate): boolean => canonical.hasApproval(task, gate);
export const hasCurrentBuildApproval = (task: TaskState, gate: Gate): boolean => canonical.hasCurrentBuildApproval(task, gate);
export const hasAreaVerification = (task: TaskState, area: string): boolean => canonical.hasAreaVerification(task, area);
export const hasVerification = (task: TaskState): boolean => canonical.hasVerification(task);
export const hasReview = (task: TaskState): boolean => canonical.hasReview(task);
export const repairBounds = (task: TaskState): RepairBounds => canonical.repairBounds(task);
export const isLegacyG2Wait = (task: TaskState): boolean => canonical.isLegacyG2Wait(task);
export const transitionDiagnostics = (task: TaskState, target: Phase): Diagnostic[] => canonical.transitionDiagnostics(task, target);
export const transitionTask = (state: WorkflowState, id: string, target: Phase): TaskState => canonical.transitionTask(state, id, target);

/* Lifecycle mutations */
export const handoffTask = (state: WorkflowState, id: string, kind: HandoffKind, reason: string, source: string, recordedAt?: string): TaskState => canonical.handoffTask(state, id, kind, reason, source, recordedAt);
export const closeTask = (state: WorkflowState, id: string, reason: string, source: string, recordedAt?: string): TaskState => canonical.closeTask(state, id, reason, source, recordedAt);
export const supersedeTask = (state: WorkflowState, id: string, successorId: string, reason: string, source: string, recordedAt?: string): TaskState => canonical.supersedeTask(state, id, successorId, reason, source, recordedAt);
export const reopenTask = (state: WorkflowState, id: string, target: typeof PHASE.PLAN, reason: string, source: string, recordedAt?: string): TaskState => canonical.reopenTask(state, id, target, reason, source, recordedAt);

/* Items and next action */
export const readyTaskItems = (task: TaskState): { ready: string[]; blocked: Array<{ id: string; waitingOn: string[] }> } => canonical.readyTaskItems(task);
export const nextAction = (task: TaskState, root?: string): NextAction => canonical.nextAction(task, root);

/* Partition */
export const pathOverlaps = (left: string, right: string): boolean => canonical.pathOverlaps(left, right);
export const pathsOverlap = (left: readonly string[] = [], right: readonly string[] = []): boolean => canonical.pathsOverlap(left, right);
export const concurrentItemPairs = (task: TaskState): Array<[Item, Item]> => canonical.concurrentItemPairs(task);
export const partitionDiagnostics = (task: TaskState, options: { strict?: boolean } = {}): Diagnostic[] => canonical.partitionDiagnostics(task, options);
export const loopPartitionStrict = (root: string | undefined): boolean => canonical.loopPartitionStrict(root);
export const workplanScope = (item: Item): string => canonical.workplanScope(item);

/* Lessons */
export const recordLesson = (task: TaskState, lesson: Omit<LessonRecord, "taskId" | "recordedAt">, recordedAt?: string): LessonRecord => canonical.recordLesson(task, lesson, recordedAt);
export const recordNoLessons = (task: TaskState, reason: string, source: string, recordedAt?: string): void => canonical.recordNoLessons(task, reason, source, recordedAt);
export const lessonStateDigest = (state: WorkflowState): string => canonical.lessonStateDigest(state);
export const createLessonIndex = (lessons: LessonRecord[], sourceDigest?: string): LessonIndex => canonical.createLessonIndex(lessons, sourceDigest);
export const rebuildLessonIndex = (root: string, state?: WorkflowState): LessonIndex => canonical.rebuildLessonIndex(root, state);
export const searchLessons = (root: string, state: WorkflowState, query: string, areas?: string[], limit?: number): LessonIndexEntry[] => canonical.searchLessons(root, state, query, areas, limit);

/* Agentic memory */
export const emptyMemoryRegistry = (): AgenticMemoryRegistry => canonical.emptyMemoryRegistry();
export const validateMemoryRegistry = (value: unknown): AgenticMemoryRegistry => canonical.validateMemoryRegistry(value);
export const loadMemoryRegistry = (root: string): AgenticMemoryRegistry => canonical.loadMemoryRegistry(root);
export const saveMemoryRegistry = (root: string, registry: AgenticMemoryRegistry): void => canonical.saveMemoryRegistry(root, registry);
export const selectAgenticMemory = (registry: AgenticMemoryRegistry, areas: string[], phase: Exclude<Phase, typeof PHASE.DONE> | "*", maxChars: number): AgenticMemoryEntry[] => canonical.selectAgenticMemory(registry, areas, phase, maxChars);
export const promoteAgenticMemory = (root: string, entry: AgenticMemoryEntry): AgenticMemoryEntry => canonical.promoteAgenticMemory(root, entry);
export const retireAgenticMemory = (root: string, id: string, reason: string, retiredBy: string, retiredAt?: string): AgenticMemoryEntry => canonical.retireAgenticMemory(root, id, reason, retiredBy, retiredAt);

/* Rendering */
export const listTaskSummaries = (state: WorkflowState, options: { includeArchive?: boolean; statuses?: string[]; query?: string; limit?: number; cursor?: number } = {}): { items: TaskSummary[]; nextCursor: string | null; total: number } => canonical.listTaskSummaries(state, options);
export const renderWorkplan = (task: TaskState): string => canonical.renderWorkplan(task);
export const renderViews = (root: string, state?: WorkflowState, selected?: TaskState[]): void => canonical.renderViews(root, state, selected);

/* Gate checks and views */
export const checkGate = (root: string, state: WorkflowState, taskId: string, gate: Gate): Diagnostic[] => canonical.checkGate(root, state, taskId, gate);
export const approveAndAdvance = (root: string, state: WorkflowState, taskId: string, gate: Gate, source: string, recordedAt?: string): { task: TaskState; nextAction: NextAction; idempotent: boolean } => canonical.approveAndAdvance(root, state, taskId, gate, source, recordedAt);
export const formatDiagnostics = (diagnostics: Diagnostic[]): string => canonical.formatDiagnostics(diagnostics);
export const gateView = (task: TaskState, diagnostics: Diagnostic[]): GateView => canonical.gateView(task, diagnostics);
export const formatGateView = (task: TaskState, diagnostics: Diagnostic[], format?: GateViewFormat): string => canonical.formatGateView(task, diagnostics, format);
/* Task mutations */
export interface CreateTaskInput {
  id: string; title: string; type?: string; language?: string; risk?: string; areas?: string[]; featureId?: string;
  featureExists?: boolean; baseCommit?: string; switchFrom?: string[];
}
export interface SetTaskStatusInput { status: string; mode?: string; reason?: string; source?: string; root?: string }
export interface SetItemInput { status: string; label?: string; dependsOn?: string[]; ownedPaths?: string[] }
export interface CompleteItemInput { integrationCommit?: string; commitSha?: string; assignmentId?: string }
export interface SetDecisionInput { status: string; label?: string; resolution?: string }
export interface AddEvidenceInput { kind: string; result: string; gate?: string; area?: string; source: string; detail?: string }
export interface FeatureManifest { schemaVersion?: number; id: string; integrationBranch?: string; tasks: Array<{ id: string; dependsOn: string[] }> }
export const splitCsv = (value: string | undefined): string[] | undefined => canonical.splitCsv(value);
export const acknowledgeSwitch = (state: WorkflowState, tokens?: string[]): string[] => canonical.acknowledgeSwitch(state, tokens);
export const createTask = (state: WorkflowState, input: CreateTaskInput, recordedAt?: string): { task: TaskState; acknowledged: TaskState[] } => canonical.createTask(state, input, recordedAt);
export const setTaskStatus = (state: WorkflowState, id: string, input: SetTaskStatusInput, recordedAt?: string): TaskState => canonical.setTaskStatus(state, id, input, recordedAt);
export const setItem = (task: TaskState | undefined, itemId: string | undefined, input: SetItemInput, recordedAt?: string): TaskState => canonical.setItem(task, itemId, input, recordedAt);
export const completeItem = (task: TaskState, itemId: string, input: CompleteItemInput, recordedAt?: string): { task: TaskState; alreadyDone: boolean } => canonical.completeItem(task, itemId, input, recordedAt);
export const setDecision = (task: TaskState | undefined, decisionId: string | undefined, input: SetDecisionInput, recordedAt?: string): TaskState => canonical.setDecision(task, decisionId, input, recordedAt);
export const addEvidence = (task: TaskState | undefined, input: AddEvidenceInput, recordedAt?: string): TaskState => canonical.addEvidence(task, input, recordedAt);
export const upsertFeatureMember = (feature: FeatureManifest, taskId: string, dependsOn: string[]): FeatureManifest => canonical.upsertFeatureMember(feature, taskId, dependsOn);
export const linkFeatureTask = (feature: FeatureManifest | undefined, task: TaskState | undefined, listFeatures: () => FeatureManifest[], input: { featureId: string; taskId: string; dependsOn?: string[] }, recordedAt?: string): TaskState => canonical.linkFeatureTask(feature, task, listFeatures, input, recordedAt);
export const assertFeaturePrerequisites = (state: WorkflowState, task: TaskState | undefined, feature: FeatureManifest | undefined): void => canonical.assertFeaturePrerequisites(state, task, feature);
