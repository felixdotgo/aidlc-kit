/**
 * Gate review MCP tools: the lead publishes review snapshots, the reviewer approves or rejects them.
 * They are registered only for an authenticated fleet credential.
 */
import { z } from "zod";
import { GATE, LOOP_ROLE, MCP_TOOL } from "../constants/index.mjs";
import { registerTools } from "./context.mjs";
import { GATE_FEEDBACK_MAX_CHARS, GATE_REVIEW_TEXT_MAX_CHARS, GATE_SOURCE_MAX_CHARS } from "../limits.mjs";
import { commitSha, intField, ownerToken, plainString, precondition, workspace } from "./schema.mjs";

const GATE_TOOLS = [
  {
    name: MCP_TOOL.GATE_INBOX_GET,
    description: "Read pending immutable gate review snapshots.",
    inputSchema: z.object({ workspace }),
    roles: [LOOP_ROLE.LEAD, LOOP_ROLE.REVIEWER],
    handler:
      ({ repository }) =>
      async ({ workspace: id }) =>
        repository.gateInbox(id),
  },
  {
    name: MCP_TOOL.GATE_SNAPSHOT_PUT,
    description: "Publish a review snapshot at the current canonical task revision, binding G2 to an integration commit.",
    inputSchema: z.object({
      ...precondition,
      taskId: plainString,
      leadEpoch: intField,
      leadOwnerToken: ownerToken.optional(),
      checkpoint: z.boolean().optional(),
      gate: z.enum([GATE.G0_CONFIRM, GATE.G1_REVIEW, GATE.G2_CODEREVIEW]),
      reviewText: z.string().min(1).max(GATE_REVIEW_TEXT_MAX_CHARS),
      integrationCommit: commitSha.optional(),
    }),
    roles: [LOOP_ROLE.LEAD],
    handler:
      ({ repository, identity }) =>
      async ({ workspace: id, expectedRevision, idempotencyKey, taskId, leadEpoch, leadOwnerToken, checkpoint, gate, reviewText, integrationCommit }) =>
        repository.putGateSnapshot({
          workspace: id,
          expectedRevision,
          idempotencyKey,
          taskId,
          gate,
          reviewText,
          leadEpoch,
          integrationCommit,
          leadOwnerToken,
          checkpoint,
          principal: identity.id,
        }),
  },
  {
    name: MCP_TOOL.GATE_CHECKPOINT_GET,
    description: "Read durable supervisor gate checkpoint.",
    inputSchema: z.object({ workspace, taskId: plainString }),
    roles: [LOOP_ROLE.LEAD, LOOP_ROLE.REVIEWER],
    handler:
      ({ repository }) =>
      async ({ workspace: id, taskId }) =>
        repository.gateCheckpoint(id, taskId),
  },
  {
    name: MCP_TOOL.GATE_APPROVE,
    description: "Reviewer-only atomic approval against an unchanged task revision and reviewed integration commit.",
    inputSchema: z.object({
      ...precondition,
      taskId: plainString,
      snapshotId: plainString,
      source: z.string().min(1).max(GATE_SOURCE_MAX_CHARS),
      clientProjectRoot: plainString,
      integrationCommit: commitSha.optional(),
    }),
    roles: [LOOP_ROLE.REVIEWER],
    handler:
      ({ repository, identity, audit }) =>
      async ({ workspace: id, expectedRevision, idempotencyKey, taskId, snapshotId, source, clientProjectRoot, integrationCommit }) =>
        repository.approveGate({
          workspace: id,
          expectedRevision,
          idempotencyKey,
          taskId,
          gateSnapshotId: snapshotId,
          source,
          clientProjectRoot,
          integrationCommit,
          principal: identity.id,
          audit,
        }),
  },
  {
    name: MCP_TOOL.GATE_REJECT,
    description: "Reviewer-only feedback against an unchanged task revision; returns the task to active so the loop can revise and re-present the gate.",
    inputSchema: z.object({
      ...precondition,
      taskId: plainString,
      snapshotId: plainString,
      feedback: z.string().min(1).max(GATE_FEEDBACK_MAX_CHARS),
      clientProjectRoot: plainString,
    }),
    roles: [LOOP_ROLE.REVIEWER],
    handler:
      ({ repository, identity, audit }) =>
      async ({ workspace: id, expectedRevision, idempotencyKey, taskId, snapshotId, feedback, clientProjectRoot }) =>
        repository.rejectGate(id, expectedRevision, idempotencyKey, taskId, snapshotId, feedback, clientProjectRoot, identity.id, audit),
  },
];

/** Register the gate review tools. */
export const registerGateTools = (context) => registerTools(context, GATE_TOOLS);
