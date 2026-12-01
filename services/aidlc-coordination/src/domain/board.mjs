/**
 * Pure coordination board rules: command validation and application on a board value.
 * No database, environment or ambient clock; time is injected as epoch milliseconds.
 */
import { ValidationError } from "../errors.mjs";
import {
  AUTHOR_TYPE,
  BOARD_COMMAND,
  BOARD_EVENT,
  BOARD_STATUS,
  COMMENT_INTENT,
  COORDINATION_ROLE,
  COORDINATION_ROLES,
  REMOTE_LEASE_MS,
} from "../constants/index.mjs";

const DEFAULT_TASK_PRIORITY = "normal";
const MIN_EXPECTED_REVISION = 0;
const IDEMPOTENCY_KEY_MAX_CHARS = 256;
const ACTOR_MAX_CHARS = 128;
const TASK_ID_MAX_CHARS = 128;
const TASK_TITLE_MAX_CHARS = 256;
const COMMENT_BODY_MAX_CHARS = 2000;
const MAX_TASK_LABELS = 20;
const MAX_TASK_ASSIGNEES = 10;
const MAX_TASK_ARTIFACT_LINKS = 10;
const MAX_COMMENT_MENTIONS = 20;
const WRITER_ROLES = [COORDINATION_ROLE.WRITER, COORDINATION_ROLE.ADMIN];
const COMMENTER_ROLES = [COORDINATION_ROLE.COMMENTER, COORDINATION_ROLE.WRITER, COORDINATION_ROLE.ADMIN];
const statuses = new Set(Object.values(BOARD_STATUS));
const intents = new Set(Object.values(COMMENT_INTENT));
const roles = new Set(COORDINATION_ROLES);
const forbidden = /(?:api[_-]?key|authorization|bearer\s+|password|secret)/i;

/** True for a non-blank string no longer than limit. */
export const text = (value, limit = 4096) => typeof value === "string" && Boolean(value.trim()) && value.length <= limit;

const denySensitive = (value, label) => {
  if (!text(value) || forbidden.test(value)) throw new ValidationError(`${label} is required, bounded, and must not contain credentials`);
};

/** Raised when a board write carries a stale workspace or task revision; carries the current snapshot. */
export class CoordinationConflict extends Error {
  constructor(current) {
    super(`expected a newer coordination revision than ${current.revision}`);
    this.current = current;
  }
}

/** Empty board for a new workspace. */
export const emptyBoard = () => ({ tasks: {}, comments: {} });

/** True when the mutation preconditions hold: a non-negative integer expected revision, an idempotency key, an actor and a known role. */
export const isBoardPreconditionValid = (expectedRevision, idempotencyKey, actor, role) =>
  Number.isInteger(expectedRevision) &&
  expectedRevision >= MIN_EXPECTED_REVISION &&
  text(idempotencyKey, IDEMPOTENCY_KEY_MAX_CHARS) &&
  text(actor, ACTOR_MAX_CHARS) &&
  roles.has(role);

/** Error text used when a board mutation precondition fails. */
export const BOARD_PRECONDITION_ERROR = "invalid coordination mutation precondition";

/** Compact event digest stored with every board event. */
export const boardEventDigest = (type, taskId, revision) => `${type}:${taskId}:${revision}`;

/** Public response shape for a committed board mutation. */
export const boardResponse = (workspace, revision, board, at) => ({ workspace, revision, board: { tasks: Object.values(board.tasks) }, updatedAt: at });

const upsertTask = (board, command, role, at, current) => {
  const task = command.task;
  if (
    !roles.has(role) ||
    !WRITER_ROLES.includes(role) ||
    !text(task?.id, TASK_ID_MAX_CHARS) ||
    !text(task?.title, TASK_TITLE_MAX_CHARS) ||
    !statuses.has(task?.status)
  ) {
    throw new ValidationError("board write is not permitted or invalid");
  }
  const taskId = task.id;
  const previous = board.tasks[taskId];
  if (previous?.revision !== undefined && task.revision !== previous.revision) throw new CoordinationConflict(current);
  board.tasks[taskId] = {
    id: taskId,
    title: task.title,
    description: task.description ?? "",
    status: task.status,
    priority: task.priority ?? DEFAULT_TASK_PRIORITY,
    labels: Array.isArray(task.labels) ? task.labels.slice(0, MAX_TASK_LABELS) : [],
    assignees: Array.isArray(task.assignees) ? task.assignees.slice(0, MAX_TASK_ASSIGNEES) : [],
    lifecycleTaskId: task.lifecycleTaskId,
    artifactLinks: Array.isArray(task.artifactLinks) ? task.artifactLinks.slice(0, MAX_TASK_ARTIFACT_LINKS) : [],
    claim: previous?.claim,
    revision: (previous?.revision ?? 0) + 1,
    createdAt: previous?.createdAt ?? at,
    updatedAt: at,
  };
  return { taskId, type: BOARD_EVENT.TASK };
};

const addComment = (board, command, actor, role, at) => {
  if (!COMMENTER_ROLES.includes(role) || !board.tasks[command.taskId] || !intents.has(command.intent) || !text(command.body, COMMENT_BODY_MAX_CHARS)) {
    throw new ValidationError("comment is not permitted or invalid");
  }
  denySensitive(command.body, "comment body");
  const taskId = command.taskId;
  const comments = board.comments[taskId] ?? [];
  const comment = {
    id: comments.length ? comments.at(-1).id + 1 : 1,
    author: actor,
    authorType: command.authorType === AUTHOR_TYPE.HUMAN ? AUTHOR_TYPE.HUMAN : AUTHOR_TYPE.AGENT,
    intent: command.intent,
    mentions: Array.isArray(command.mentions) ? command.mentions.slice(0, MAX_COMMENT_MENTIONS) : [],
    body: command.body,
    createdAt: at,
  };
  comments.push(comment);
  board.comments[taskId] = comments;
  return { taskId, type: comment.mentions.length ? BOARD_EVENT.MENTION : BOARD_EVENT.COMMENT };
};

const claimTask = (board, command, actor, role, at, now) => {
  const validLease = Number.isInteger(command.leaseMs) && command.leaseMs >= REMOTE_LEASE_MS.MIN && command.leaseMs <= REMOTE_LEASE_MS.MAX;
  if (!WRITER_ROLES.includes(role) || !board.tasks[command.taskId] || !validLease) throw new ValidationError("claim is not permitted or invalid");
  const taskId = command.taskId;
  const task = board.tasks[taskId];
  if (task.claim && Date.parse(task.claim.expiresAt) > now && task.claim.actor !== actor) throw new ValidationError("claim is held by another actor");
  task.claim = { actor, expiresAt: new Date(now + command.leaseMs).toISOString() };
  task.revision += 1;
  task.updatedAt = at;
  return { taskId, type: BOARD_EVENT.CLAIM };
};

/**
 * Apply one coordination command to a board value without touching it.
 * `current` is the stored snapshot ({ workspace, revision, board, updatedAt }) reported by a stale task revision conflict.
 * Returns { board, taskId, type, at } where `at` is the ISO timestamp derived from `now` (epoch ms).
 */
export const applyBoardCommand = (board, command, actor, role, now = Date.now(), current = undefined) => {
  const next = structuredClone(board);
  const at = new Date(now).toISOString();
  let outcome;
  if (command.type === BOARD_COMMAND.UPSERT_TASK) outcome = upsertTask(next, command, role, at, current ?? { revision: undefined, board });
  else if (command.type === BOARD_COMMAND.ADD_COMMENT) outcome = addComment(next, command, actor, role, at);
  else if (command.type === BOARD_COMMAND.CLAIM) outcome = claimTask(next, command, actor, role, at, now);
  else throw new ValidationError("unsupported coordination command");
  return { board: next, taskId: outcome.taskId, type: outcome.type, at };
};
