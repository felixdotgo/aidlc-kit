/**
 * Size, count and format limits of the coordination service's inputs, named once. The tool input schemas, the domain rules that
 * validate a command and the Git gateway all read them from here, so a number is never written twice. The service alone owns
 * them: the CLI side has no copy (the lease bounds, owner token length and page limits it shares live in constants/).
 */

/** A lowercase hex SHA-1 commit id. */
export const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;
/** A lowercase hex SHA-256 digest. */
export const SHA256_PATTERN = /^[a-f0-9]{64}$/;
/** A protected Git ref: a branch under refs/heads/. */
export const PROTECTED_REF_PATTERN = /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
/** An integration or feature branch name. */
export const BRANCH_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;

/** Longest identifier-like string: workspace, task, actor and mention ids. */
export const ID_MAX_CHARS = 128;
export const ACTOR_ID_MAX_CHARS = 128;
export const IDEMPOTENCY_KEY_MAX_CHARS = 256;
/** Longest short free text: approval source, feedback, abandonment reason, comment body. */
export const SHORT_TEXT_MAX_CHARS = 2000;
export const GATE_REVIEW_TEXT_MAX_CHARS = 20000;
export const GATE_SOURCE_MAX_CHARS = SHORT_TEXT_MAX_CHARS;
export const GATE_FEEDBACK_MAX_CHARS = SHORT_TEXT_MAX_CHARS;
export const SESSION_ID_MAX_CHARS = 256;
export const JOB_CHECKPOINT_MAX_CHARS = 4000;
export const JOB_REASON_MAX_CHARS = SHORT_TEXT_MAX_CHARS;
export const JOB_SUMMARY_MAX_CHARS = SHORT_TEXT_MAX_CHARS;
export const MAX_FEATURE_TASKS = 100;
export const MAX_JOB_PATHS = 100;

/** Coordination board field limits. */
export const BOARD_LIMITS = Object.freeze({
  TITLE_MAX_CHARS: 256,
  PRIORITY_MAX_CHARS: 32,
  LABEL_MAX_CHARS: 64,
  ARTIFACT_LINK_MAX_CHARS: 512,
  MAX_LABELS: 20,
  MAX_ASSIGNEES: 10,
  MAX_ARTIFACT_LINKS: 10,
  MAX_MENTIONS: 20,
});
