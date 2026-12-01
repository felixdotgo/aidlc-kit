/**
 * Canonical state, work-item and workspace-wait MCP tools.
 */
import { NotFoundError, RateLimitedError, ValidationError } from "../errors.mjs";
import { WAIT_RETRY_AFTER_MS } from "../rate-limit.mjs";
import { z } from "zod";
import { providerPreflight } from "../providers.mjs";
import { nextAction } from "../lifecycle-core.mjs";
import {
  LOOP_ROLE,
  MCP_TOOL,
  STATE_COMMAND,
  WAIT_SCOPE,
  WAIT_SCOPES,
  WORKSPACE_WAIT_MS,
  WORK_ITEM_OPERATION,
  WORK_ITEM_PROVIDER,
} from "../constants/index.mjs";
import { registerTools } from "./context.mjs";
import { cursor, intField, ownerToken, precondition, taskIdBounded, workspace } from "./schema.mjs";

const FLEET_SCOPE_REQUIRES_FLEET_MESSAGE = "the fleet scope requires the fleet mode of the service";
const TASK_NOT_FOUND_MESSAGE = "task not found";
const FLEET_LIFECYCLE_MUTATION_MESSAGE = "fleet lifecycle mutation requires one taskId, leadEpoch, and a task-scoped command";

const STATE_APPLY_COMMAND_TYPES = [
  STATE_COMMAND.REPLACE_STATE,
  STATE_COMMAND.UPSERT_TASK,
  STATE_COMMAND.REMOVE_TASK,
  STATE_COMMAND.REPLACE_INDEX,
  STATE_COMMAND.TRANSITION,
];
const FLEET_TASK_SCOPED_COMMANDS = [STATE_COMMAND.UPSERT_TASK, STATE_COMMAND.REMOVE_TASK, STATE_COMMAND.TRANSITION];

/** Revision reader per wait scope; the fleet scope exists only where the fleet repository does. */
const revisionReader = ({ repository, fleet }, scope, id) => {
  if (scope === WAIT_SCOPE.STATE) return async () => Number((await repository.get(id)).revision);
  if (!fleet) throw new ValidationError(FLEET_SCOPE_REQUIRES_FLEET_MESSAGE);
  return async () => Number((await fleet.get(id)).revision);
};

const STATE_TOOLS = [
  {
    name: MCP_TOOL.STATE_GET,
    description: "Pull the current workflow state and derived index for a workspace.",
    inputSchema: z.object({ workspace }),
    roles: null,
    handler:
      ({ repository }) =>
      async ({ workspace: id }) =>
        repository.get(id),
  },
  {
    name: MCP_TOOL.TASK_GET,
    description: "Read one canonical task and its fresh next action.",
    inputSchema: z.object({ workspace, taskId: taskIdBounded, clientProjectRoot: z.string().min(1) }),
    roles: null,
    handler:
      ({ repository }) =>
      async ({ workspace: id, taskId, clientProjectRoot }) => {
        const current = await repository.get(id);
        const task = current.state.tasks[taskId];
        if (!task) throw new NotFoundError(TASK_NOT_FOUND_MESSAGE);
        return { workspace: id, revision: current.revision, task, nextAction: nextAction(task, clientProjectRoot) };
      },
  },
  {
    name: MCP_TOOL.STATE_EVENTS_SINCE,
    description: "Read committed state events after a cursor. To wait for the next change, use workspace_wait (a bounded long-poll), then read.",
    inputSchema: z.object({ workspace, cursor }),
    roles: null,
    handler:
      ({ repository }) =>
      async ({ workspace: id, cursor }) =>
        repository.eventsSince(id, cursor),
  },
  {
    name: MCP_TOOL.STATE_APPLY,
    description: "Atomically apply a lifecycle-valid state/task/index command with revision and idempotency protection.",
    inputSchema: z.object({
      ...precondition,
      clientProjectRoot: z.string().min(1),
      leadEpoch: intField.optional(),
      leadOwnerToken: ownerToken.optional(),
      command: z.object({
        type: z.enum(STATE_APPLY_COMMAND_TYPES),
        taskId: z.string().optional(),
        target: z.string().optional(),
        task: z.unknown().optional(),
        state: z.unknown().optional(),
        index: z.unknown().optional(),
      }),
    }),
    roles: [LOOP_ROLE.LEAD],
    handler:
      ({ repository, identity, audit }) =>
      async ({ workspace: id, expectedRevision, idempotencyKey, clientProjectRoot, command, leadEpoch, leadOwnerToken }) => {
        if (identity && (!Number.isInteger(leadEpoch) || !command.taskId || !FLEET_TASK_SCOPED_COMMANDS.includes(command.type))) {
          throw new ValidationError(FLEET_LIFECYCLE_MUTATION_MESSAGE);
        }
        return repository.apply(id, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, identity?.id, audit);
      },
  },
  {
    name: MCP_TOOL.WORK_ITEM_REQUEST,
    description:
      "Return a credential-free preflight for an opt-in Jira, Trello or GitHub Issues operation. Agents decide whether to make " +
      "external updates outside the lifecycle transaction.",
    inputSchema: z.object({
      provider: z.enum(Object.values(WORK_ITEM_PROVIDER)),
      reference: z.string().min(1),
      operation: z.enum(Object.values(WORK_ITEM_OPERATION)),
      payload: z.record(z.string(), z.unknown()).default({}),
    }),
    roles: null,
    handler:
      ({ providers }) =>
      async ({ provider, reference, operation, payload }) =>
        providerPreflight(provider, reference, operation, payload, providers),
  },
  {
    // A bounded long-poll that returns as soon as the revision of one scope passes `sinceRevision`. Every role may call it,
    // as every role may read both scopes; it reports revisions only, never content.
    name: MCP_TOOL.WORKSPACE_WAIT,
    description:
      "Wait up to waitMs for the state or fleet revision of a workspace to exceed sinceRevision. Returns { revision, changed } " +
      "at once when it already has, after a committed write, or with changed=false when waitMs elapses. Read the scope afterwards.",
    inputSchema: z.object({
      workspace,
      scope: z.enum(WAIT_SCOPES),
      sinceRevision: z.number().int().nonnegative(),
      waitMs: z.number().int().min(WORKSPACE_WAIT_MS.MIN).max(WORKSPACE_WAIT_MS.MAX),
    }),
    roles: null,
    handler:
      (context) =>
      async ({ workspace: id, scope, sinceRevision, waitMs }) => {
        // One slot of the principal's concurrent waits, released when the wait ends: on completion, on an error and on a disconnect.
        const release = context.access?.waitGate?.acquire(context.audit.principal);
        if (release === null) throw new RateLimitedError(WAIT_RETRY_AFTER_MS);
        try {
          return await context.notifier.waitForRevision({
            scope,
            workspace: id,
            sinceRevision,
            waitMs,
            signal: context.signal,
            readRevision: revisionReader(context, scope, id),
          });
        } finally {
          release?.();
        }
      },
  },
];

/** Register the canonical state, work-item and workspace_wait tools. */
export const registerStateTools = (context) => registerTools(context, STATE_TOOLS);
