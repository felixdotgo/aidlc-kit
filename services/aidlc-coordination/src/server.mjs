import { randomUUID } from "node:crypto";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { z } from "zod";
import { RevisionConflict, createRepository } from "./repository.mjs";
import { providerPreflight } from "./providers.mjs";
import { CoordinationConflict, SqliteCoordinationRepository, createCoordinationRepository } from "./coordination.mjs";
import { FleetConflict, SqliteFleetRepository, createFleetRepository, featureReady, validateCanonicalFeature } from "./fleet.mjs";
import { nextAction } from "./lifecycle-core.mjs";
import {
  COORDINATION_ROLE,
  COORDINATION_ROLES,
  DATABASE_BACKEND,
  DATABASE_BACKENDS,
  DEFAULT_MCP_PORT,
  ENV,
  FLEET_ERROR_CODE,
  GATE,
  ITEM_STATUS,
  JOB_STATUS,
  LOOP_ROLE,
  PROVIDERS,
  TASK_STATUS
} from "./constants/index.mjs";

const MCP_TOOL = Object.freeze({
  STATE_GET: "state_get",
  TASK_GET: "task_get",
  STATE_EVENTS_SINCE: "state_events_since",
  STATE_APPLY: "state_apply",
  WORK_ITEM_REQUEST: "work_item_request",
  BOARD_GET: "board_get",
  COORDINATION_EVENTS_SINCE: "coordination_events_since",
  TASK_THREAD_GET: "task_thread_get",
  BOARD_APPLY: "board_apply",
  TASK_COMMENT_ADD: "task_comment_add",
  TASK_CLAIM: "task_claim",
  FLEET_GET: "fleet_get",
  FEATURE_GET: "feature_get",
  FEATURE_APPLY: "feature_apply",
  FEATURE_READY: "feature_ready",
  SUPERVISOR_CLAIM: "supervisor_claim",
  SUPERVISOR_HEARTBEAT: "supervisor_heartbeat",
  SUPERVISOR_RELEASE: "supervisor_release",
  RUN_CLAIM: "run_claim",
  RUN_HEARTBEAT: "run_heartbeat",
  RUN_RELEASE: "run_release",
  JOB_SCHEDULE: "job_schedule",
  JOB_CLAIM: "job_claim",
  JOB_HEARTBEAT: "job_heartbeat",
  JOB_CHECKPOINT: "job_checkpoint",
  JOB_REPORT: "job_report",
  JOB_ABANDON: "job_abandon",
  JOB_RECOVER: "job_recover",
  JOB_RECONCILE: "job_reconcile",
  GATE_INBOX_GET: "gate_inbox_get",
  GATE_SNAPSHOT_PUT: "gate_snapshot_put",
  GATE_CHECKPOINT_GET: "gate_checkpoint_get",
  GATE_APPROVE: "gate_approve",
  GATE_REJECT: "gate_reject",
});
const ERROR_CODE = Object.freeze({ REVISION_CONFLICT: "REVISION_CONFLICT", COORDINATION_CONFLICT: "COORDINATION_CONFLICT", STATE_ERROR: "STATE_ERROR" });
const BOARD_STATUS = Object.freeze({ BACKLOG: "backlog", READY: "ready", IN_PROGRESS: "in_progress", BLOCKED: "blocked", DONE: "done", CANCELLED: "cancelled" });
const COMMENT_INTENT = Object.freeze({ QUESTION: "question", STATUS: "status", HANDOFF: "handoff", DECISION: "decision" });
const AUTHOR_TYPE = Object.freeze({ HUMAN: "human", AGENT: "agent" });
const BOARD_COMMAND = Object.freeze({ UPSERT_TASK: "upsert_task", ADD_COMMENT: "add_comment", CLAIM: "claim" });
const STATE_COMMAND = Object.freeze({ REPLACE_STATE: "replaceState", UPSERT_TASK: "upsertTask", REMOVE_TASK: "removeTask", REPLACE_INDEX: "replaceIndex", TRANSITION: "transition" });
const WORK_ITEM_PROVIDER = Object.freeze({ JIRA: "jira", TRELLO: "trello", GITHUB_ISSUES: "github-issues" });
const WORK_ITEM_OPERATION = Object.freeze({ GET: "get", UPDATE: "update", COMMENT: "comment" });
const FLAG_ENABLED = "1";
const LOCAL_HOSTS = Object.freeze(["127.0.0.1", "localhost", "::1"]);
const DEFAULT_HOST = "127.0.0.1";
const MIN_FLEET_TOKEN_LENGTH = 24;
const OWNER_TOKEN_MIN_LENGTH = 32;
const OWNER_TOKEN_MAX_LENGTH = 256;
const CLAIM_LEASE_MIN_MS = 60000;
const CLAIM_LEASE_MAX_MS = 3600000;

let serviceVersion = "0.0.0-dev";
try { const parsed = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")); if (parsed?.version) serviceVersion = parsed.version; } catch {}
const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
const failure = (error) => ({ isError: true, content: [{ type: "text", text: JSON.stringify(error instanceof RevisionConflict ? { code: ERROR_CODE.REVISION_CONFLICT, current: error.current } : error instanceof CoordinationConflict ? { code: ERROR_CODE.COORDINATION_CONFLICT, current: error.current } : error instanceof FleetConflict ? { code: FLEET_ERROR_CODE.FLEET_CONFLICT, current: error.current, message: error.message } : { code: ERROR_CODE.STATE_ERROR, message: error instanceof Error ? error.message : String(error) }) }] });
const workspace = z.string().min(1).max(128);

export const buildServer = (repository, coordination = new SqliteCoordinationRepository(), fleet = new SqliteFleetRepository(), identity = null) => {
  const server = new McpServer({ name: "aidlc-coordination", version: serviceVersion });
  const requireRole = (...allowed) => { if (identity && !allowed.includes(identity.role)) throw new Error("credential role is not authorized for this operation"); };
  const actorFor = (actor) => identity ? { id: identity.id, role: { [LOOP_ROLE.LEAD]: COORDINATION_ROLE.ADMIN, [LOOP_ROLE.WORKER]: COORDINATION_ROLE.COMMENTER, [LOOP_ROLE.REVIEWER]: COORDINATION_ROLE.READER }[identity.role] } : actor;
  server.registerTool(MCP_TOOL.STATE_GET, { description: "Pull the current workflow state and derived index for a workspace.", inputSchema: z.object({ workspace }) }, async ({ workspace: id }) => { try { return result(await repository.get(id)); } catch (error) { return failure(error); } });
  server.registerTool(MCP_TOOL.TASK_GET, { description: "Read one canonical task and its fresh next action.", inputSchema: z.object({ workspace, taskId: z.string().min(1).max(128), clientProjectRoot: z.string().min(1) }) }, async ({workspace:id,taskId,clientProjectRoot}) => { try { const current=await repository.get(id); const task=current.state.tasks[taskId]; if(!task) throw new Error("task not found"); return result({workspace:id,revision:current.revision,task,nextAction:nextAction(task,clientProjectRoot)}); } catch(error){return failure(error);} });
  server.registerTool(MCP_TOOL.STATE_EVENTS_SINCE, { description: "Poll committed state events after a cursor; no realtime transport is used.", inputSchema: z.object({ workspace, cursor: z.number().int().nonnegative().default(0) }) }, async ({ workspace: id, cursor }) => { try { return result(await repository.eventsSince(id, cursor)); } catch (error) { return failure(error); } });
  server.registerTool(MCP_TOOL.STATE_APPLY, { description: "Atomically apply a lifecycle-valid state/task/index command with revision and idempotency protection.", inputSchema: z.object({ workspace, expectedRevision: z.number().int().nonnegative(), idempotencyKey: z.string().min(1).max(256), clientProjectRoot: z.string().min(1), leadEpoch: z.number().int().optional(), leadOwnerToken: z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional(), command: z.object({ type: z.enum(Object.values(STATE_COMMAND)), taskId: z.string().optional(), target: z.string().optional(), task: z.unknown().optional(), state: z.unknown().optional(), index: z.unknown().optional() }) }) }, async ({ workspace: id, expectedRevision, idempotencyKey, clientProjectRoot, command, leadEpoch, leadOwnerToken }) => { try { requireRole(LOOP_ROLE.LEAD); if(identity && (!Number.isInteger(leadEpoch) || !command.taskId || ![STATE_COMMAND.UPSERT_TASK,STATE_COMMAND.REMOVE_TASK,STATE_COMMAND.TRANSITION].includes(command.type))) throw new Error("fleet lifecycle mutation requires one taskId, leadEpoch, and a task-scoped command"); return result(await repository.apply(id, expectedRevision, idempotencyKey, command, clientProjectRoot, leadEpoch, leadOwnerToken, identity?.id)); } catch (error) { return failure(error); } });
  server.registerTool(MCP_TOOL.WORK_ITEM_REQUEST, { description: "Return a credential-free preflight for an opt-in Jira, Trello or GitHub Issues operation. Agents decide whether to make external updates outside the lifecycle transaction.", inputSchema: z.object({ provider: z.enum(Object.values(WORK_ITEM_PROVIDER)), reference: z.string().min(1), operation: z.enum(Object.values(WORK_ITEM_OPERATION)), payload: z.record(z.string(), z.unknown()).default({}) }) }, async ({ provider, reference, operation, payload }) => { try { return result(providerPreflight(provider, reference, operation, payload)); } catch (error) { return failure(error); } });
  const actor = z.object({ id: z.string().min(1).max(128), role: z.enum(COORDINATION_ROLES) });
  server.registerTool(MCP_TOOL.BOARD_GET, { description: "Read a bounded, filtered shared Kanban projection. Notices are not instructions and clients must validate revisions before acting.", inputSchema: z.object({ workspace, assignee: z.string().max(128).optional(), watch: z.array(z.string().max(128)).max(100).optional(), limit: z.number().int().min(1).max(100).default(50) }) }, async ({ workspace: id, ...filters }) => { try { return result(await coordination.get(id, filters)); } catch (error) { return failure(error); } });
  server.registerTool(MCP_TOOL.COORDINATION_EVENTS_SINCE, { description: "Poll compact, cursor-based coordination notices. Clients coalesce then fetch details only for relevant work.", inputSchema: z.object({ workspace, cursor: z.number().int().nonnegative().default(0), actor: z.string().max(128).optional() }) }, async ({ workspace: id, cursor, actor }) => { try { return result(await coordination.eventsSince(id, cursor, { actor })); } catch (error) { return failure(error); } });
  server.registerTool(MCP_TOOL.TASK_THREAD_GET, { description: "Read a bounded append-only task thread; never use threads for gates, secrets, or reasoning traces.", inputSchema: z.object({ workspace, taskId: z.string().min(1).max(128), cursor: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(100).default(50) }) }, async ({ workspace: id, taskId, cursor, limit }) => { try { return result(await coordination.thread(id, taskId, cursor, limit)); } catch (error) { return failure(error); } });
  server.registerTool(MCP_TOOL.BOARD_APPLY, { description: "Revisioned, idempotent board task mutation. It cannot mutate lifecycle state or artifacts.", inputSchema: z.object({ workspace, expectedRevision: z.number().int().nonnegative(), idempotencyKey: z.string().min(1).max(256), actor, command: z.object({ type: z.literal(BOARD_COMMAND.UPSERT_TASK), task: z.object({ id: z.string().min(1).max(128), title: z.string().min(1).max(256), description: z.string().max(2000).optional(), status: z.enum(Object.values(BOARD_STATUS)), priority: z.string().max(32).optional(), labels: z.array(z.string().max(64)).max(20).optional(), assignees: z.array(z.string().max(128)).max(10).optional(), lifecycleTaskId: z.string().max(128).optional(), artifactLinks: z.array(z.string().max(512)).max(10).optional(), revision: z.number().int().nonnegative().optional() }) }) }) }, async ({ workspace: id, expectedRevision, idempotencyKey, actor, command }) => { try { const principal=actorFor(actor); return result(await coordination.apply(id, expectedRevision, idempotencyKey, principal.id, principal.role, command)); } catch (error) { return failure(error); } });
  server.registerTool(MCP_TOOL.TASK_COMMENT_ADD, { description: "Append a short structured task comment with revision/idempotency protection; comments cannot approve gates.", inputSchema: z.object({ workspace, expectedRevision: z.number().int().nonnegative(), idempotencyKey: z.string().min(1).max(256), actor, command: z.object({ type: z.literal(BOARD_COMMAND.ADD_COMMENT), taskId: z.string().min(1).max(128), authorType: z.enum(Object.values(AUTHOR_TYPE)), intent: z.enum(Object.values(COMMENT_INTENT)), mentions: z.array(z.string().max(128)).max(20).optional(), body: z.string().min(1).max(2000) }) }) }, async ({ workspace: id, expectedRevision, idempotencyKey, actor, command }) => { try { const principal=actorFor(actor); return result(await coordination.apply(id, expectedRevision, idempotencyKey, principal.id, principal.role, command)); } catch (error) { return failure(error); } });
  server.registerTool(MCP_TOOL.TASK_CLAIM, { description: "Acquire or renew a revisioned short-lived task claim; conflicting live claims are rejected.", inputSchema: z.object({ workspace, expectedRevision: z.number().int().nonnegative(), idempotencyKey: z.string().min(1).max(256), actor, command: z.object({ type: z.literal(BOARD_COMMAND.CLAIM), taskId: z.string().min(1).max(128), leaseMs: z.number().int().min(CLAIM_LEASE_MIN_MS).max(CLAIM_LEASE_MAX_MS) }) }) }, async ({ workspace: id, expectedRevision, idempotencyKey, actor, command }) => { try { const principal=actorFor(actor); return result(await coordination.apply(id, expectedRevision, idempotencyKey, principal.id, principal.role, command)); } catch (error) { return failure(error); } });
  if (identity) {
    const precondition = { workspace, expectedRevision: z.number().int().nonnegative(), idempotencyKey: z.string().min(1).max(256) };
    const fleetMutation = (name, role, schema, type) => server.registerTool(name, { description: `Fenced fleet ${name} operation.`, inputSchema: z.object({ ...precondition, ...schema }) }, async ({ workspace: id, expectedRevision, idempotencyKey, ...args }) => { try { requireRole(role); return result(await fleet.apply(id, expectedRevision, idempotencyKey, identity.id, role, { type, ...args })); } catch(error) { return failure(error); } });
    server.registerTool(MCP_TOOL.FLEET_GET, { description: "Read versioned feature and assignment records.", inputSchema: z.object({ workspace }) }, async ({workspace:id}) => { try { const current=await fleet.get(id); if(identity.role===LOOP_ROLE.WORKER) current.fleet.jobs=Object.fromEntries(Object.entries(current.fleet.jobs).filter(([,job])=>job.workerId===identity.id)); return result(current); } catch(error) { return failure(error); } });
    server.registerTool(MCP_TOOL.FEATURE_GET, { description: "Read one versioned feature manifest.", inputSchema: z.object({workspace,featureId:z.string()}) }, async ({workspace:id,featureId}) => { try { const current=await fleet.get(id); return result({workspace:id,revision:current.revision,feature:current.fleet.features[featureId]??null}); } catch(error){return failure(error);} });
    server.registerTool(MCP_TOOL.FEATURE_APPLY, { description: "CAS-update a feature DAG using canonical task IDs.", inputSchema: z.object({...precondition,feature:z.unknown()}) }, async ({workspace:id,expectedRevision,idempotencyKey,feature}) => { try { requireRole(LOOP_ROLE.LEAD); validateCanonicalFeature(feature,(await repository.get(id)).state); return result(await fleet.apply(id,expectedRevision,idempotencyKey,identity.id,LOOP_ROLE.LEAD,{type:"feature_apply",feature})); } catch(error){return failure(error);} });
    server.registerTool(MCP_TOOL.FEATURE_READY, { description: "Read dependency-ready feature tasks from canonical completion state.", inputSchema: z.object({workspace,featureId:z.string()}) }, async ({workspace:id,featureId}) => { try { const current=await fleet.get(id); const feature=current.fleet.features[featureId];if(!feature) throw new Error("feature not found");const canonical=await repository.get(id);const completed=feature.tasks.filter((member)=>canonical.state.tasks[member.id]?.status===TASK_STATUS.DONE||canonical.state.archive?.[member.id]?.status===TASK_STATUS.DONE).map((member)=>member.id);return result({workspace:id,featureId,featureRevision:feature.revision,stateRevision:canonical.revision,items:featureReady(feature,completed)}); } catch(error){return failure(error);} });
    fleetMutation(MCP_TOOL.SUPERVISOR_CLAIM,LOOP_ROLE.LEAD,{taskId:z.string(),leaseMs:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH)},"supervisor_claim");
    fleetMutation(MCP_TOOL.SUPERVISOR_HEARTBEAT,LOOP_ROLE.LEAD,{taskId:z.string(),epoch:z.number().int(),leaseMs:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH)},"supervisor_heartbeat");
    fleetMutation(MCP_TOOL.SUPERVISOR_RELEASE,LOOP_ROLE.LEAD,{taskId:z.string(),epoch:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH)},"supervisor_release");
    fleetMutation(MCP_TOOL.RUN_CLAIM,LOOP_ROLE.LEAD,{taskId:z.string(),leaseMs:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional(),supervisorEpoch:z.number().int().optional(),supervisorOwnerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional(),expectedStateRevision:z.number().int().nonnegative().optional(),expectedTaskDigest:z.string().regex(/^[a-f0-9]{64}$/).optional(),checkpointSnapshotId:z.string().optional(),checkpointApprovalRevision:z.number().int().nonnegative().optional()},"run_claim");
    fleetMutation(MCP_TOOL.RUN_HEARTBEAT,LOOP_ROLE.LEAD,{taskId:z.string(),epoch:z.number().int(),leaseMs:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional()},"run_heartbeat");
    fleetMutation(MCP_TOOL.RUN_RELEASE,LOOP_ROLE.LEAD,{taskId:z.string(),epoch:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional()},"run_release");
    fleetMutation(MCP_TOOL.JOB_SCHEDULE,LOOP_ROLE.LEAD,{jobId:z.string(),taskId:z.string(),itemId:z.string(),workerId:z.string(),agent:z.enum(PROVIDERS),attempt:z.number().int(),leadEpoch:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional(),ownedPaths:z.array(z.string()),baseCommit:z.string(),branch:z.string()},"job_schedule");
    fleetMutation(MCP_TOOL.JOB_CLAIM,LOOP_ROLE.WORKER,{jobId:z.string(),leaseMs:z.number().int()},"job_claim");
    fleetMutation(MCP_TOOL.JOB_HEARTBEAT,LOOP_ROLE.WORKER,{jobId:z.string(),epoch:z.number().int(),leaseMs:z.number().int()},"job_heartbeat");
    fleetMutation(MCP_TOOL.JOB_CHECKPOINT,LOOP_ROLE.WORKER,{jobId:z.string(),epoch:z.number().int(),sessionId:z.string(),checkpoint:z.string()},"job_checkpoint");
    fleetMutation(MCP_TOOL.JOB_REPORT,LOOP_ROLE.WORKER,{jobId:z.string(),epoch:z.number().int(),commitSha:z.string(),changedPaths:z.array(z.string()),summary:z.string().optional()},"job_report");
    fleetMutation(MCP_TOOL.JOB_ABANDON,LOOP_ROLE.WORKER,{jobId:z.string(),epoch:z.number().int(),reason:z.string().min(1).max(2000)},"job_abandon");
    fleetMutation(MCP_TOOL.JOB_RECOVER,LOOP_ROLE.LEAD,{jobId:z.string(),leadEpoch:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional(),commitSha:z.string(),changedPaths:z.array(z.string()),summary:z.string().optional()},"job_recover");
    server.registerTool(MCP_TOOL.JOB_RECONCILE, { description: "Lead-only job reconciliation after checking canonical item state.", inputSchema: z.object({...precondition,jobId:z.string(),leadEpoch:z.number().int(),ownerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional(),state:z.enum([JOB_STATUS.READY,JOB_STATUS.UNCERTAIN,JOB_STATUS.INTEGRATED])}) }, async ({workspace:id,expectedRevision,idempotencyKey,jobId,leadEpoch,ownerToken,state}) => { try { requireRole(LOOP_ROLE.LEAD); if(state===JOB_STATUS.INTEGRATED){const current=await fleet.get(id);const job=current.fleet.jobs[jobId];const canonical=await repository.get(id);if(!job||canonical.state.tasks[job.taskId]?.tasks.find((item)=>item.id===job.itemId)?.status!==ITEM_STATUS.DONE) throw new Error("canonical item must be done before job integration");} return result(await fleet.apply(id,expectedRevision,idempotencyKey,identity.id,LOOP_ROLE.LEAD,{type:"job_reconcile",jobId,leadEpoch,ownerToken,state})); } catch(error){return failure(error);} });
    server.registerTool(MCP_TOOL.GATE_INBOX_GET, { description: "Read pending immutable gate review snapshots.", inputSchema: z.object({workspace}) }, async ({workspace:id}) => { try { requireRole(LOOP_ROLE.LEAD,LOOP_ROLE.REVIEWER); return result(await repository.gateInbox(id)); } catch(error) { return failure(error); } });
    server.registerTool(MCP_TOOL.GATE_SNAPSHOT_PUT, { description: "Publish a review snapshot at the current canonical task revision, binding G2 to an integration commit.", inputSchema: z.object({...precondition,taskId:z.string(),leadEpoch:z.number().int(),leadOwnerToken:z.string().min(OWNER_TOKEN_MIN_LENGTH).max(OWNER_TOKEN_MAX_LENGTH).optional(),checkpoint:z.boolean().optional(),gate:z.enum([GATE.G0_CONFIRM,GATE.G1_REVIEW,GATE.G2_CODEREVIEW]),reviewText:z.string().min(1).max(20000),integrationCommit:z.string().regex(/^[a-f0-9]{40}$/).optional()}) }, async ({workspace:id,expectedRevision,idempotencyKey,taskId,leadEpoch,leadOwnerToken,checkpoint,gate,reviewText,integrationCommit}) => { try { requireRole(LOOP_ROLE.LEAD); return result(await repository.putGateSnapshot(id,expectedRevision,idempotencyKey,taskId,gate,reviewText,leadEpoch,integrationCommit,leadOwnerToken,checkpoint,identity.id)); } catch(error){return failure(error);} });
    server.registerTool(MCP_TOOL.GATE_CHECKPOINT_GET, { description: "Read durable supervisor gate checkpoint.", inputSchema: z.object({workspace,taskId:z.string()}) }, async ({workspace:id,taskId}) => { try { requireRole(LOOP_ROLE.LEAD,LOOP_ROLE.REVIEWER); return result(await repository.gateCheckpoint(id,taskId)); } catch(error){return failure(error);} });
    server.registerTool(MCP_TOOL.GATE_APPROVE, { description: "Reviewer-only atomic approval against an unchanged task revision and reviewed integration commit.", inputSchema: z.object({...precondition,taskId:z.string(),snapshotId:z.string(),source:z.string().min(1).max(2000),clientProjectRoot:z.string(),integrationCommit:z.string().regex(/^[a-f0-9]{40}$/).optional()}) }, async ({workspace:id,expectedRevision,idempotencyKey,taskId,snapshotId,source,clientProjectRoot,integrationCommit}) => { try { requireRole(LOOP_ROLE.REVIEWER); return result(await repository.approveGate(id,expectedRevision,idempotencyKey,taskId,snapshotId,source,clientProjectRoot,integrationCommit,identity.id)); } catch(error){return failure(error);} });
    server.registerTool(MCP_TOOL.GATE_REJECT, { description: "Reviewer-only feedback against an unchanged task revision; returns the task to active so the loop can revise and re-present the gate.", inputSchema: z.object({...precondition,taskId:z.string(),snapshotId:z.string(),feedback:z.string().min(1).max(2000),clientProjectRoot:z.string()}) }, async ({workspace:id,expectedRevision,idempotencyKey,taskId,snapshotId,feedback,clientProjectRoot}) => { try { requireRole(LOOP_ROLE.REVIEWER); return result(await repository.rejectGate(id,expectedRevision,idempotencyKey,taskId,snapshotId,feedback,clientProjectRoot,identity.id)); } catch(error){return failure(error);} });
  }
  return server;
};

const fleetEnabled = process.env[ENV.MCP_FLEET_ENABLED] === FLAG_ENABLED;
if (fleetEnabled && !DATABASE_BACKENDS.includes(process.env[ENV.MCP_STATE_DATABASE] ?? DATABASE_BACKEND.SQLITE)) throw new Error("unsupported fleet database");
const repository = createRepository();
const coordination = createCoordinationRepository();
const fleet = fleetEnabled ? createFleetRepository() : null;
const host = process.env[ENV.MCP_STATE_HOST] ?? DEFAULT_HOST;
const port = Number(process.env[ENV.MCP_STATE_PORT] ?? DEFAULT_MCP_PORT);
const token = process.env[ENV.MCP_STATE_AUTH_TOKEN];
if (!fleetEnabled && !LOCAL_HOSTS.includes(host) && !token) throw new Error("MCP_STATE_AUTH_TOKEN is required when binding beyond localhost");
const fleetCredentials = fleetEnabled ? [
  { id: LOOP_ROLE.LEAD, role: LOOP_ROLE.LEAD, token: process.env[ENV.MCP_FLEET_LEAD_TOKEN] },
  { id: LOOP_ROLE.REVIEWER, role: LOOP_ROLE.REVIEWER, token: process.env[ENV.MCP_FLEET_REVIEWER_TOKEN] },
  ...Object.entries(JSON.parse(process.env[ENV.MCP_FLEET_WORKER_TOKENS] ?? "{}" )).map(([id, token]) => ({ id, role: LOOP_ROLE.WORKER, token }))
] : [];
if (fleetEnabled && (fleetCredentials.length < 3 || fleetCredentials.some((entry) => typeof entry.token !== "string" || entry.token.length < MIN_FLEET_TOKEN_LENGTH) || new Set(fleetCredentials.map((entry) => entry.token)).size !== fleetCredentials.length)) throw new Error("fleet mode requires distinct lead, reviewer, and worker bearer credentials of at least 24 characters");
const equalToken = (left,right) => { const a=Buffer.from(left); const b=Buffer.from(right); return a.length===b.length && timingSafeEqual(a,b); };
const principalFor = (authorization) => fleetCredentials.find((entry) => equalToken(authorization,`Bearer ${entry.token}`));
const app = createMcpExpressApp({ host });
app.use((req, res, next) => { const started=Date.now(); res.on("finish", () => { const entry={ts:new Date().toISOString(),method:req.method,path:req.path,status:res.statusCode}; const principal=req.fleetPrincipal?.id; if (principal) entry.principal=principal; entry.ms=Date.now()-started; process.stderr.write(JSON.stringify(entry)+"\n"); }); next(); });
app.get("/healthz", (req, res) => res.status(200).json({ ok: true }));
app.use((req, res, next) => {
  if (fleetEnabled) { const principal=principalFor(req.headers.authorization ?? ""); if (!principal) return res.status(401).json({ error: "unauthorized" }); req.fleetPrincipal={id:principal.id,role:principal.role}; return next(); }
  if (!token || equalToken(req.headers.authorization ?? "", `Bearer ${token}`)) return next();
  res.status(401).json({ error: "unauthorized" });
});
app.post("/mcp", async (req, res) => {
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const server = buildServer(repository, coordination, fleet, req.fleetPrincipal ?? null);
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
const listener = app.listen(port, host, () => { const actual = (typeof listener.address === "function" && listener.address()) ? listener.address().port : port; console.error(`aidlc MCP state service listening at http://${host}:${actual}/mcp`); });
const shutdown = async () => { listener.close(); await repository.close(); await coordination.close(); await fleet?.close(); };
process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
