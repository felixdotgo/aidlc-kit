/**
 * Coordination board use cases written once over the BoardTx port: reads, event feed and the revisioned apply script.
 */
import { NotFoundError, ValidationError } from "../errors.mjs";
import { BOARD_EVENT, PAGE_LIMIT } from "../constants/index.mjs";
import { IDEMPOTENCY_MISMATCH_MESSAGE, requestDigest } from "../domain/idempotency.mjs";
import { findReplay, recordResult } from "./idempotency.mjs";
import {
  BOARD_PRECONDITION_ERROR,
  CoordinationConflict,
  applyBoardCommand,
  boardEventDigest,
  boardResponse,
  emptyBoard,
  isBoardPreconditionValid,
} from "../domain/board.mjs";

const TASK_NOT_FOUND_MESSAGE = "task not found";

const ensureBoard = (tx, workspace) => tx.ensureBoard(workspace, { board: emptyBoard(), updatedAt: new Date().toISOString() });

const matchesFilters = (task, filters) =>
  (!filters.assignee || task.assignees.includes(filters.assignee)) && (!filters.watch || filters.watch.includes(task.id));

/** Filtered, bounded task list of a workspace with the cursor of its newest event. */
export const getBoard = async (tx, { workspace, filters }) => {
  await ensureBoard(tx, workspace);
  const current = await tx.readBoard(workspace);
  const tasks = Object.values(current.board.tasks)
    .filter((task) => matchesFilters(task, filters))
    .slice(0, Math.min(filters.limit ?? PAGE_LIMIT.DEFAULT, PAGE_LIMIT.MAX));
  const cursor = await tx.lastEventId(workspace);
  return { ...current, board: { tasks }, cursor };
};

/** One task with its comments after a cursor. */
export const getThread = async (tx, { workspace, taskId, cursor, limit }) => {
  await ensureBoard(tx, workspace);
  const current = await tx.readBoard(workspace);
  if (!current.board.tasks[taskId]) throw new NotFoundError(TASK_NOT_FOUND_MESSAGE);
  return {
    revision: current.revision,
    task: current.board.tasks[taskId],
    comments: (current.board.comments[taskId] ?? []).filter((item) => item.id > cursor).slice(0, Math.min(limit, PAGE_LIMIT.MAX)),
  };
};

/** Events after a cursor, restricted to the actor's own events, mentions and claim expiries when an actor filter is given. */
export const boardEventsSince = async (tx, { workspace, cursor, filters }) => {
  await ensureBoard(tx, workspace);
  const events = await tx.listEvents(workspace, cursor);
  return events
    .filter((event) => !filters.actor || event.actor === filters.actor || event.type === BOARD_EVENT.MENTION || event.type === BOARD_EVENT.CLAIM_EXPIRED)
    .map((event) => ({
      cursor: event.id,
      taskId: event.taskId,
      type: event.type,
      revision: event.revision,
      actor: event.actor,
      timestamp: event.recordedAt,
      digest: event.digest,
    }));
};

/** Compare-and-swap one board command with idempotent replay. */
export const applyBoard = async (tx, { workspace, expectedRevision, idempotencyKey, actor, role, command }) => {
  if (!isBoardPreconditionValid(expectedRevision, idempotencyKey, actor, role)) throw new ValidationError(BOARD_PRECONDITION_ERROR);
  await ensureBoard(tx, workspace);
  const current = await tx.lockBoard(workspace);
  const principal = `${role}:${actor}`;
  const digest = requestDigest(role, actor, command);
  const mismatchError = () => new ValidationError(IDEMPOTENCY_MISMATCH_MESSAGE);
  const stored = await findReplay(tx, { workspace, key: idempotencyKey, principal, digest, mismatchError });
  if (stored) return stored.response;
  if (current.revision !== expectedRevision) throw new CoordinationConflict(current);
  const { board, taskId, type, at } = applyBoardCommand(current.board, command, actor, role, await tx.now(), current);
  const revision = current.revision + 1;
  const response = boardResponse(workspace, revision, board, at);
  await tx.saveBoard(workspace, { revision, board, updatedAt: at });
  await tx.appendEvent({ workspace, taskId, type, revision, actor, digest: boardEventDigest(type, taskId, revision), at });
  await recordResult(tx, { workspace, key: idempotencyKey, principal, digest, response });
  return response;
};
