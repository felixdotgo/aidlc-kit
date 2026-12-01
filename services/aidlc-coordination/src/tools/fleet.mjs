/**
 * Fleet MCP tools: feature DAG reads and updates, the fenced lease and job mutations, and job reconciliation.
 * They are registered only for an authenticated fleet credential.
 */
import { z } from "zod";
import { FLEET_COMMAND, JOB_STATUS, LOOP_ROLE, MCP_TOOL, PROVIDERS } from "../constants/index.mjs";
import { registerTools } from "./context.mjs";
import { JOB_REASON_MAX_CHARS, SHA256_PATTERN } from "../limits.mjs";
import { expectedRevision, intField, ownerToken, plainString, precondition, workspace } from "./schema.mjs";

/** Fenced fleet mutation tools: one entry per lease command, in registration order. */
const FLEET_MUTATIONS = [
  {
    name: MCP_TOOL.SUPERVISOR_CLAIM,
    role: LOOP_ROLE.LEAD,
    type: FLEET_COMMAND.SUPERVISOR_CLAIM,
    schema: { taskId: plainString, leaseMs: intField, ownerToken },
  },
  {
    name: MCP_TOOL.SUPERVISOR_HEARTBEAT,
    role: LOOP_ROLE.LEAD,
    type: FLEET_COMMAND.SUPERVISOR_HEARTBEAT,
    schema: { taskId: plainString, epoch: intField, leaseMs: intField, ownerToken },
  },
  {
    name: MCP_TOOL.SUPERVISOR_RELEASE,
    role: LOOP_ROLE.LEAD,
    type: FLEET_COMMAND.SUPERVISOR_RELEASE,
    schema: { taskId: plainString, epoch: intField, ownerToken },
  },
  {
    name: MCP_TOOL.RUN_CLAIM,
    role: LOOP_ROLE.LEAD,
    type: FLEET_COMMAND.RUN_CLAIM,
    schema: {
      taskId: plainString,
      leaseMs: intField,
      ownerToken: ownerToken.optional(),
      supervisorEpoch: intField.optional(),
      supervisorOwnerToken: ownerToken.optional(),
      expectedStateRevision: expectedRevision.optional(),
      expectedTaskDigest: z.string().regex(SHA256_PATTERN).optional(),
      checkpointSnapshotId: plainString.optional(),
      checkpointApprovalRevision: expectedRevision.optional(),
    },
  },
  {
    name: MCP_TOOL.RUN_HEARTBEAT,
    role: LOOP_ROLE.LEAD,
    type: FLEET_COMMAND.RUN_HEARTBEAT,
    schema: { taskId: plainString, epoch: intField, leaseMs: intField, ownerToken: ownerToken.optional() },
  },
  {
    name: MCP_TOOL.RUN_RELEASE,
    role: LOOP_ROLE.LEAD,
    type: FLEET_COMMAND.RUN_RELEASE,
    schema: { taskId: plainString, epoch: intField, ownerToken: ownerToken.optional() },
  },
  {
    name: MCP_TOOL.JOB_SCHEDULE,
    role: LOOP_ROLE.LEAD,
    type: FLEET_COMMAND.JOB_SCHEDULE,
    schema: {
      jobId: plainString,
      taskId: plainString,
      itemId: plainString,
      workerId: plainString,
      agent: z.enum(PROVIDERS),
      attempt: intField,
      leadEpoch: intField,
      ownerToken: ownerToken.optional(),
      ownedPaths: z.array(z.string()),
      baseCommit: plainString,
      branch: plainString,
    },
  },
  { name: MCP_TOOL.JOB_CLAIM, role: LOOP_ROLE.WORKER, type: FLEET_COMMAND.JOB_CLAIM, schema: { jobId: plainString, leaseMs: intField } },
  {
    name: MCP_TOOL.JOB_HEARTBEAT,
    role: LOOP_ROLE.WORKER,
    type: FLEET_COMMAND.JOB_HEARTBEAT,
    schema: { jobId: plainString, epoch: intField, leaseMs: intField },
  },
  {
    name: MCP_TOOL.JOB_CHECKPOINT,
    role: LOOP_ROLE.WORKER,
    type: FLEET_COMMAND.JOB_CHECKPOINT,
    schema: { jobId: plainString, epoch: intField, sessionId: plainString, checkpoint: plainString },
  },
  {
    name: MCP_TOOL.JOB_REPORT,
    role: LOOP_ROLE.WORKER,
    type: FLEET_COMMAND.JOB_REPORT,
    schema: { jobId: plainString, epoch: intField, commitSha: plainString, changedPaths: z.array(z.string()), summary: plainString.optional() },
  },
  {
    name: MCP_TOOL.JOB_ABANDON,
    role: LOOP_ROLE.WORKER,
    type: FLEET_COMMAND.JOB_ABANDON,
    schema: { jobId: plainString, epoch: intField, reason: z.string().min(1).max(JOB_REASON_MAX_CHARS) },
  },
  {
    name: MCP_TOOL.JOB_RECOVER,
    role: LOOP_ROLE.LEAD,
    type: FLEET_COMMAND.JOB_RECOVER,
    schema: {
      jobId: plainString,
      leadEpoch: intField,
      ownerToken: ownerToken.optional(),
      commitSha: plainString,
      changedPaths: z.array(z.string()),
      summary: plainString.optional(),
    },
  },
];

/** The lease renewal tools and the one loop role that may call each (a tool of another role is refused when it runs). */
export const HEARTBEAT_TOOL_ROLES = Object.freeze(
  Object.fromEntries(
    FLEET_MUTATIONS.filter(({ name }) => [MCP_TOOL.SUPERVISOR_HEARTBEAT, MCP_TOOL.RUN_HEARTBEAT, MCP_TOOL.JOB_HEARTBEAT].includes(name)).map(({ name, role }) => [name, role]),
  ),
);

/** One lease or job mutation tool: a fenced fleet command applied under the credential's identity and role. */
const fleetMutation = ({ name, role, schema, type }) => ({
  name,
  description: `Fenced fleet ${name} operation.`,
  inputSchema: z.object({ ...precondition, ...schema }),
  roles: [role],
  handler:
    ({ fleet, identity, audit }) =>
    async ({ workspace: id, expectedRevision, idempotencyKey, ...args }) =>
      fleet.apply(id, expectedRevision, idempotencyKey, identity.id, role, { type, ...args }, audit),
});

const FLEET_TOOLS = [
  {
    name: MCP_TOOL.FLEET_GET,
    description: "Read versioned feature and assignment records.",
    inputSchema: z.object({ workspace }),
    roles: null,
    handler:
      ({ fleet, identity }) =>
      async ({ workspace: id }) => {
        const current = await fleet.get(id);
        if (identity.role === LOOP_ROLE.WORKER) {
          current.fleet.jobs = Object.fromEntries(Object.entries(current.fleet.jobs).filter(([, job]) => job.workerId === identity.id));
        }
        return current;
      },
  },
  {
    name: MCP_TOOL.FEATURE_GET,
    description: "Read one versioned feature manifest.",
    inputSchema: z.object({ workspace, featureId: plainString }),
    roles: null,
    handler:
      ({ fleet }) =>
      async ({ workspace: id, featureId }) => {
        const current = await fleet.get(id);
        return { workspace: id, revision: current.revision, feature: current.fleet.features[featureId] ?? null };
      },
  },
  {
    name: MCP_TOOL.FEATURE_APPLY,
    description: "CAS-update a feature DAG using canonical task IDs.",
    inputSchema: z.object({ ...precondition, feature: z.unknown() }),
    roles: [LOOP_ROLE.LEAD],
    handler:
      ({ fleet, identity, audit }) =>
      async ({ workspace: id, expectedRevision, idempotencyKey, feature }) =>
        fleet.applyFeature(id, expectedRevision, idempotencyKey, identity.id, feature, audit),
  },
  {
    name: MCP_TOOL.FEATURE_READY,
    description: "Read dependency-ready feature tasks from canonical completion state.",
    inputSchema: z.object({ workspace, featureId: plainString }),
    roles: null,
    handler:
      ({ fleet }) =>
      async ({ workspace: id, featureId }) =>
        fleet.featureReady(id, featureId),
  },
  ...FLEET_MUTATIONS.map(fleetMutation),
  {
    name: MCP_TOOL.JOB_RECONCILE,
    description: "Lead-only job reconciliation after checking canonical item state.",
    inputSchema: z.object({
      ...precondition,
      jobId: plainString,
      leadEpoch: intField,
      ownerToken: ownerToken.optional(),
      state: z.enum([JOB_STATUS.READY, JOB_STATUS.UNCERTAIN, JOB_STATUS.INTEGRATED]),
    }),
    roles: [LOOP_ROLE.LEAD],
    handler:
      ({ fleet, identity, audit }) =>
      async ({ workspace: id, expectedRevision, idempotencyKey, jobId, leadEpoch, ownerToken, state }) =>
        fleet.reconcileJob(id, expectedRevision, idempotencyKey, identity.id, jobId, leadEpoch, ownerToken, state, audit),
  },
];

/** Register the fleet, feature, lease and job tools. */
export const registerFleetTools = (context) => registerTools(context, FLEET_TOOLS);
