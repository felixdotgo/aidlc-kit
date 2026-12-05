/**
 * Responsibility: the shared JSDoc shapes of the lifecycle state (task, item, decision, evidence, lesson, state, diagnostics,
 * next action). Type declarations only: the module exports nothing at runtime and is read by `tsconfig.core.json`.
 * State read from disk is untrusted, so enum-like fields are plain strings and optional fields stay optional.
 */

/** @typedef {(typeof import("../constants/index.mjs").RISK_LEVELS)[number]} RiskLevel One of the task risk levels. */

/**
 * @typedef {{
 *   id: string, label: string, status: string, resolution?: string
 * }} Decision A decision recorded during planning.
 */

/**
 * @typedef {{
 *   kind: string, result: string, source: string, recordedAt: string, gate?: string, area?: string, detail?: string
 * }} Evidence One entry of a task's evidence log.
 */

/**
 * @typedef {{
 *   id: string, label: string, status: string, dependsOn?: string[], ownedPaths?: string[], requires?: string[]
 * }} TaskItem One execution item of a task.
 */

/**
 * @typedef {{
 *   id: string, taskId: string, areas: string[], summary: string, prevention: string, example: string, promotion: string,
 *   source: string, recordedAt: string
 * }} Lesson A lesson recorded at wrap.
 */

/**
 * @typedef {{ status: string, source: string, recordedAt: string, reason?: string }} LessonDisposition
 */

/** @typedef {{ kind: string, reason: string, source: string, recordedAt: string }} Handoff */

/** @typedef {{ reason: string, source: string, recordedAt: string }} Closure */

/** @typedef {{ migratedAt: string, source: string }} LegacyG2Wait */

/**
 * @typedef {{
 *   id: string, title: string, type: string, phase: string, gate: string, status: string, language: string, risk: RiskLevel,
 *   areas: string[], artifacts: Record<string, string>, decisions: Decision[], tasks: TaskItem[], evidence: Evidence[], createdAt: string, updatedAt: string,
 *   track?: string, featureId?: string, lessons?: Lesson[], lessonDisposition?: LessonDisposition, handoff?: Handoff,
 *   legacyG2Wait?: LegacyG2Wait, closure?: Closure, successorTaskId?: string, predecessorTaskId?: string,
 *   baseCommit?: string, finalCommit?: string
 * }} Task One task record of the workflow state.
 */

/**
 * @typedef {{
 *   id: string, title: string, type: string, phase: string, gate: string, status: string, risk: RiskLevel, areas: string[],
 *   record: string, digest: string, lessonCount: number, createdAt: string, updatedAt: string,
 *   successorTaskId?: string, predecessorTaskId?: string
 * }} ArchiveSummary The catalog entry of an archived task.
 */

/**
 * @typedef {{
 *   schemaVersion: number, tasks: Record<string, Task>, archive?: Record<string, ArchiveSummary>
 * }} State The whole workflow state.
 */

/**
 * @typedef {{ level: string, code: string, message: string }} Diagnostic One gate or transition diagnostic.
 */

/**
 * @typedef {{
 *   command: string, action: Record<string, unknown>
 * }} FollowUp A formatted command plus its descriptor.
 */

/**
 * @typedef {{
 *   classification: string, phase: string, gate: string, reason: string, command?: string, action?: Record<string, unknown>,
 *   actions?: ({ id: string } & FollowUp)[], itemId?: string, remainingItems?: number, outcome?: string, successorTaskId?: string
 * }} NextAction The single next lifecycle action of a task.
 */

/** @typedef {{ id: string, tags: string[] }} Worker A dispatch worker with its effective tags. */

/** @typedef {{ id: string, tasks: { id: string, dependsOn?: string[] }[] }} Feature A feature manifest. */

/**
 * @typedef {{
 *   id: string, summary: string, guidance: string, areas: string[], phases: string[], priority: number, sourceTaskId: string,
 *   sourceLessonId: string, approvedBy: string, approvedAt: string, retiredBy?: string, reason?: string, retiredAt?: string
 * }} MemoryEntry One agentic memory entry (active or retired).
 */

/** @typedef {{ schemaVersion: number, entries: MemoryEntry[], retired: MemoryEntry[] }} MemoryRegistry The agentic memory registry. */

/**
 * @typedef {{
 *   root?: string, format: (action: any, options: { root?: string }) => string
 * }} CommandContext Context that formats the follow-up commands of a next action.
 */

/** @typedef {{ token?: string, pid?: number, createdAt?: number, host?: string, scope?: string }} LockRecord A parsed lock file. */

export {};
