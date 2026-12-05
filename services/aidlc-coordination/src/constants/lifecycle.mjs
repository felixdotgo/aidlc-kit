/**
 * Lifecycle domain constants: the single source of truth for phases, gates, statuses, and related enums.
 */

/** Task lifecycle phases, in order. */
export const PHASE = Object.freeze(/** @type {const} */ ({
  CLARIFY: "clarify",
  PLAN: "plan",
  BUILD: "build",
  WRAP: "wrap",
  DONE: "done",
}));
export const PHASES = /** @type {readonly string[]} */ (Object.freeze(Object.values(PHASE)));

/** Human approval gates. */
export const GATE = Object.freeze(/** @type {const} */ ({
  NONE: "none",
  G0_CONFIRM: "G0_confirm",
  G1_REVIEW: "G1_review",
  G2_CODEREVIEW: "G2_codereview",
}));
export const GATES = /** @type {readonly string[]} */ (Object.freeze(Object.values(GATE)));

/**
 * The phase table: for each phase, the gate guarding it, the phase that follows it (the phase a passing approval of its gate
 * moves the task to, or simply the next phase for a gateless one; null for the last phase), and the human-facing metadata of
 * its gate (null for a gateless phase). Every other phase/gate lookup is derived from this table.
 */
export const PHASE_SPEC = Object.freeze(/** @type {const} */ ({
  [PHASE.CLARIFY]: {
    gate: GATE.G0_CONFIRM,
    next: PHASE.PLAN,
    gateMeta: {
      icon: "🟢",
      title: "Review step · Confirm requirements",
      action: "Reply `ok` to confirm requirements, or state changes."
    }
  },
  [PHASE.PLAN]: {
    gate: GATE.G1_REVIEW,
    next: PHASE.BUILD,
    gateMeta: {
      icon: "🔵",
      title: "Review step · Approve plan",
      action: "Reply `approve` to approve the plan and start implementation, or state decision changes."
    }
  },
  [PHASE.BUILD]: {
    gate: GATE.G2_CODEREVIEW,
    next: PHASE.WRAP,
    gateMeta: {
      icon: "🟣",
      title: "Review step · Review implementation",
      action: "Approve the implementation to complete the task, or point out what to fix."
    }
  },
  [PHASE.WRAP]: { gate: GATE.NONE, next: PHASE.DONE, gateMeta: null },
  [PHASE.DONE]: { gate: GATE.NONE, next: null, gateMeta: null },
}));

/** Derivations over a phase table (parameterised so a table variant derives the same way). */
export const phaseGateMap = (
  /** @type {Record<string, any>} */ spec
) => Object.freeze(Object.fromEntries(Object.entries(spec).map(([phase, entry]) => [phase, entry.gate])));
const gatedEntries = (/** @type {Record<string, any>} */ spec) => Object.values(spec).filter((entry) => entry.gate !== GATE.NONE);
/** The phase a passing approval of each gate moves the task to. */
export const gateTargetMap = (
  /** @type {Record<string, any>} */ spec
) => Object.freeze(Object.fromEntries(gatedEntries(spec).map((entry) => [entry.gate, entry.next])));
/** The human-facing metadata (icon, title, action) of each gate. */
export const gateMetaMap = (
  /** @type {Record<string, any>} */ spec
) => Object.freeze(Object.fromEntries(gatedEntries(spec).map((entry) => [entry.gate, entry.gateMeta])));
/** The gate whose approval moves a task into `phase`, or undefined when no gate leads there. */
export const gateBefore = (
  /** @type {Record<string, any>} */ spec,
  /** @type {string} */ phase
) => gatedEntries(spec).find((entry) => entry.next === phase)?.gate;

/** The gate guarding each phase. */
export const PHASE_GATE = phaseGateMap(PHASE_SPEC);
/** The phase a passing approval of each gate moves the task to. */
export const GATE_TARGET = gateTargetMap(PHASE_SPEC);
/** The human-facing metadata of each gate. */
export const GATE_META = gateMetaMap(PHASE_SPEC);
/** The gate whose approval starts the build; its latest pass bounds the current build's evidence. */
export const BUILD_START_GATE = gateBefore(PHASE_SPEC, PHASE.BUILD);

/** Task statuses. */
export const TASK_STATUS = Object.freeze(/** @type {const} */ ({
  ACTIVE: "active",
  BLOCKED_ON_USER: "blocked_on_user",
  PAUSED: "paused",
  DONE: "done",
  CLOSED: "closed",
  SUPERSEDED: "superseded",
}));
export const TASK_STATUSES = /** @type {readonly string[]} */ (Object.freeze(Object.values(TASK_STATUS)));

/** Statuses after which a task no longer advances. */
export const TERMINAL_TASK_STATUSES = /** @type {readonly string[]} */ (Object.freeze([TASK_STATUS.DONE, TASK_STATUS.CLOSED, TASK_STATUS.SUPERSEDED]));
/** Terminal statuses that end a task without successful completion. */
export const CLOSED_TASK_STATUSES = /** @type {readonly string[]} */ (Object.freeze([TASK_STATUS.CLOSED, TASK_STATUS.SUPERSEDED]));

/** Build item (execution task) statuses. */
export const ITEM_STATUS = Object.freeze(/** @type {const} */ ({
  TODO: "todo",
  IN_PROGRESS: "in_progress",
  DONE: "done",
  DEFERRED: "deferred",
}));
export const ITEM_STATUSES = /** @type {readonly string[]} */ (Object.freeze(Object.values(ITEM_STATUS)));

/** Clarification decision statuses. */
export const DECISION_STATUS = Object.freeze(/** @type {const} */ ({
  UNRESOLVED: "unresolved",
  APPROVED: "approved",
  CHANGED: "changed",
  DROPPED: "dropped",
}));
export const DECISION_STATUSES = /** @type {readonly string[]} */ (Object.freeze(Object.values(DECISION_STATUS)));

/** Evidence record kinds. */
export const EVIDENCE_KIND = Object.freeze(/** @type {const} */ ({
  APPROVAL: "approval",
  SPEC: "spec",
  TEST: "test",
  LINT: "lint",
  REVIEW: "review",
  DIAGNOSTIC: "diagnostic",
}));
export const EVIDENCE_KINDS = /** @type {readonly string[]} */ (Object.freeze(Object.values(EVIDENCE_KIND)));

/** Evidence record results. */
export const EVIDENCE_RESULT = Object.freeze(/** @type {const} */ ({
  PASS: "pass",
  FAIL: "fail",
  SKIP: "skip",
}));
export const EVIDENCE_RESULTS = /** @type {readonly string[]} */ (Object.freeze(Object.values(EVIDENCE_RESULT)));

/** Task types. */
export const TASK_TYPE = Object.freeze(/** @type {const} */ ({
  FEATURE: "feature",
  BUG: "bug",
  REFACTOR: "refactor",
  INFRA: "infra",
}));
export const TASK_TYPES = /** @type {readonly string[]} */ (Object.freeze(Object.values(TASK_TYPE)));

/** Task risk levels. */
export const RISK_LEVEL = Object.freeze(/** @type {const} */ ({
  LOW: "low",
  NORMAL: "normal",
  HIGH: "high",
  REGULATED: "regulated",
}));
export const RISK_LEVELS = Object.freeze(Object.values(RISK_LEVEL));

/** Task tracks. A task without a `track` field is standard; only the opt-in small track is ever written. */
export const TASK_TRACK = Object.freeze(/** @type {const} */ ({
  STANDARD: "standard",
  SMALL: "small",
}));
export const TASK_TRACKS = /** @type {readonly string[]} */ (Object.freeze(Object.values(TASK_TRACK)));
/** Risk levels a small-track task may carry. */
export const SMALL_TRACK_RISK_LEVELS = /** @type {readonly string[]} */ (Object.freeze([RISK_LEVEL.LOW, RISK_LEVEL.NORMAL]));
/** Bounds and default of `config.smallChange.maxFiles`. */
export const SMALL_CHANGE_MAX_FILES = Object.freeze({ MIN: 1, DEFAULT: 3, MAX: 20 });
/** Appended to the human source of the Approve plan record that a small-track confirmation also writes. */
export const SMALL_CHANGE_COMBINED_SOURCE_SUFFIX = " (small change: combined confirmation)";
/** Project-relative path prefixes a small change may never touch (workflow installation and shipped schemas). */
export const SMALL_CHANGE_FORBIDDEN_PREFIXES = Object.freeze([".agents/", "assets/aidlc/schemas/"]);
/** Local data under the protected prefixes that is not workflow code; the ignored-file mtime check never lists or checks it. */
export const SMALL_CHANGE_LOCAL_PATHS = Object.freeze([".agents/data/", ".agents/loop.env"]);
/** Git pathspec magic that excludes a path from a listing. */
export const GIT_PATHSPEC_EXCLUDE = ":(exclude)";
/** Directory names that mark a migration path; a small change may not touch a path containing one. */
export const SMALL_CHANGE_MIGRATION_SEGMENTS = Object.freeze(["migrations", "migration", "migrate"]);
/** Lifecycle data the workflow writes for the task itself; never counted in the small-change diff. */
export const SMALL_CHANGE_IGNORED_PREFIXES = Object.freeze([".agents/data/"]);

/** Task artifact languages. */
export const LANGUAGE = Object.freeze(/** @type {const} */ ({
  VI: "vi",
  EN: "en",
}));
export const LANGUAGES = /** @type {readonly string[]} */ (Object.freeze(Object.values(LANGUAGE)));

/** Durable handoff kinds. */
export const HANDOFF_KIND = Object.freeze(/** @type {const} */ ({
  REPAIR_EXHAUSTED: "repair_exhausted",
  REVIEW_EXHAUSTED: "review_exhausted",
  G2_FAILED: "g2_failed",
  RELEASE_FAILED: "release_failed",
  STRUCTURAL_CHANGE: "structural_change",
  OTHER: "other",
}));
export const HANDOFF_KINDS = /** @type {readonly string[]} */ (Object.freeze(Object.values(HANDOFF_KIND)));

/** Lesson disposition statuses. */
export const LESSON_DISPOSITION = Object.freeze(/** @type {const} */ ({
  CAPTURED: "captured",
  NONE: "none",
}));
export const LESSON_DISPOSITIONS = /** @type {readonly string[]} */ (Object.freeze(Object.values(LESSON_DISPOSITION)));

/** Diagnostic severity levels. */
export const DIAGNOSTIC_LEVEL = Object.freeze(/** @type {const} */ ({
  ERROR: "ERROR",
  WARN: "WARN",
  INFO: "INFO",
}));
export const DIAGNOSTIC_LEVELS = /** @type {readonly string[]} */ (Object.freeze(Object.values(DIAGNOSTIC_LEVEL)));

/** Diagnostic codes compared across modules. */
export const DIAGNOSTIC_CODE = Object.freeze(/** @type {const} */ ({
  UNRESOLVED_DECISION: "UNRESOLVED_DECISION",
  CONTINUATION_REQUIRED: "CONTINUATION_REQUIRED",
  STATE_TRANSITION: "STATE_TRANSITION",
  G0_APPROVAL: "G0_APPROVAL",
  G1_APPROVAL: "G1_APPROVAL",
  G2_APPROVAL: "G2_APPROVAL",
  VERIFY_EVIDENCE: "VERIFY_EVIDENCE",
  REVIEW_EVIDENCE: "REVIEW_EVIDENCE",
  LESSON_DISPOSITION: "LESSON_DISPOSITION",
  PARTITION_SCOPE: "PARTITION_SCOPE",
  PARTITION_OVERLAP: "PARTITION_OVERLAP",
  PARTITION_CROSS_TASK: "PARTITION_CROSS_TASK",
  ARTIFACT_REFERENCE: "ARTIFACT_REFERENCE",
  ARTIFACT_MISSING: "ARTIFACT_MISSING",
  ARTIFACT_UNSAFE: "ARTIFACT_UNSAFE",
  ARTIFACT_MISPLACED: "ARTIFACT_MISPLACED",
  TASK_UNKNOWN: "TASK_UNKNOWN",
  GATE_STATE: "GATE_STATE",
  TASK_TERMINAL: "TASK_TERMINAL",
  TASK_HANDOFF: "TASK_HANDOFF",
  TASK_ID: "TASK_ID",
  TASK_FIELDS: "TASK_FIELDS",
  INTENT_HEADING: "INTENT_HEADING",
  DESIGN_HEADING: "DESIGN_HEADING",
  TASKS_OPEN: "TASKS_OPEN",
  REPAIR_BOUND: "REPAIR_BOUND",
  GATE_OK: "GATE_OK",
  STOP_ALLOWED: "STOP_ALLOWED",
  LESSON_INDEX_STALE: "LESSON_INDEX_STALE",
  RENDER_FAILED: "RENDER_FAILED",
  SMALL_CHANGE_COMBINED: "SMALL_CHANGE_COMBINED",
  SMALL_CHANGE_FALLBACK: "SMALL_CHANGE_FALLBACK",
  SMALL_CHANGE_INELIGIBLE: "SMALL_CHANGE_INELIGIBLE",
  SMALL_CHANGE_EXCEEDED: "SMALL_CHANGE_EXCEEDED",
}));
export const DIAGNOSTIC_CODES = /** @type {readonly string[]} */ (Object.freeze(Object.values(DIAGNOSTIC_CODE)));

/** `nextAction` classifications. */
export const NEXT_ACTION = Object.freeze(/** @type {const} */ ({
  AWAIT_USER: "await_user",
  RUN_PHASE: "run_phase",
  BLOCKED: "blocked",
  TERMINAL: "terminal",
  COMPLETE: "complete",
}));
export const NEXT_ACTIONS = /** @type {readonly string[]} */ (Object.freeze(Object.values(NEXT_ACTION)));

/** How a client mutates lifecycle state. */
export const STATE_MUTATION_MODE = Object.freeze(/** @type {const} */ ({
  NATIVE: "native",
  SCRIPTED: "scripted",
}));
export const STATE_MUTATION_MODES = /** @type {readonly string[]} */ (Object.freeze(Object.values(STATE_MUTATION_MODE)));

/** Task fields holding a git commit id. */
export const TASK_COMMIT_FIELD = Object.freeze(/** @type {const} */ ({
  BASECOMMIT: "baseCommit",
  FINALCOMMIT: "finalCommit",
}));
export const TASK_COMMIT_FIELDS = /** @type {readonly string[]} */ (Object.freeze(Object.values(TASK_COMMIT_FIELD)));

/** Gate view and context packet output formats. */
export const OUTPUT_FORMAT = Object.freeze(/** @type {const} */ ({
  MARKDOWN: "markdown",
  PLAIN: "plain",
  JSON: "json",
}));
export const OUTPUT_FORMATS = /** @type {readonly string[]} */ (Object.freeze(Object.values(OUTPUT_FORMAT)));

/** Lifecycle mutation modes accepted by the state CLI. */
export const TRANSITION_MODE = Object.freeze(/** @type {const} */ ({
  AUDITED: "audited",
}));
export const TRANSITION_MODES = /** @type {readonly string[]} */ (Object.freeze(Object.values(TRANSITION_MODE)));

/** Task artifact names. */
export const ARTIFACT = Object.freeze(/** @type {const} */ ({
  INTENT: "intent",
  DESIGN: "design",
  WORKPLAN: "workplan",
}));
export const ARTIFACTS = Object.freeze(Object.values(ARTIFACT));

/** Context packet modes. */
export const CONTEXT_MODE = Object.freeze(/** @type {const} */ ({
  STANDARD: "standard",
}));
export const CONTEXT_MODES = /** @type {readonly string[]} */ (Object.freeze(Object.values(CONTEXT_MODE)));

/** Promotion label of a lesson that was not promoted to memory. */
export const DEFAULT_LESSON_PROMOTION = "not promoted";

/** Where a task summary comes from. */
export const SUMMARY_SOURCE = Object.freeze(/** @type {const} */ ({
  ACTIVE: "active",
  ARCHIVE: "archive",
}));
export const SUMMARY_SOURCES = /** @type {readonly string[]} */ (Object.freeze(Object.values(SUMMARY_SOURCE)));

/** Current workflow state schema version. */
export const STATE_SCHEMA_VERSION = 4;
/** Workflow state schema versions the store reads. */
export const SUPPORTED_STATE_SCHEMA_VERSIONS = Object.freeze([1, 2, 3, 4]);

/** Evidence kinds that verify build output. */
export const VERIFICATION_EVIDENCE_KINDS = /** @type {readonly string[]} */ (Object.freeze([EVIDENCE_KIND.TEST, EVIDENCE_KIND.LINT]));
/** Build item statuses that no longer block a gate. */
export const SETTLED_ITEM_STATUSES = /** @type {readonly string[]} */ (Object.freeze([ITEM_STATUS.DONE, ITEM_STATUS.DEFERRED]));
/** Build item statuses that still need work. */
export const OPEN_ITEM_STATUSES = /** @type {readonly string[]} */ (Object.freeze([ITEM_STATUS.TODO, ITEM_STATUS.IN_PROGRESS]));
