/**
 * The shared context of the MCP tool modules: the per-request dependencies plus the registration wrapper.
 * A tool module exports a list of definitions built once at module load; `registerTools` binds them to one server.
 */
import { randomUUID } from "node:crypto";
import { ForbiddenError } from "../errors.mjs";
import { workspaceNotAllowedMessage } from "../access.mjs";
import { COORDINATION_ROLE, LOOP_ROLE } from "../constants/index.mjs";
import { OUTCOME_OK, ROLE_SINGLE, outcomeOfCode } from "../metrics.mjs";
import { errorPayload, failure, isUnexpectedError, result, toolFailureEntry } from "./support.mjs";

const MS_PER_SECOND = 1000;
const NOT_AUTHORIZED_MESSAGE = "credential role is not authorized for this operation";

const COORDINATION_ROLE_BY_LOOP_ROLE = {
  [LOOP_ROLE.LEAD]: COORDINATION_ROLE.ADMIN,
  [LOOP_ROLE.WORKER]: COORDINATION_ROLE.COMMENTER,
  [LOOP_ROLE.REVIEWER]: COORDINATION_ROLE.READER,
};

/**
 * Build the context handed to every tool module for one server.
 * `deps` is { server, repository, coordination, fleet, identity, providers, notifier, signal, log, requestId, access }, where `access`
 * is { principal, allowedWorkspaces, waitGate }: the credential name, the workspaces it may use (null: every workspace) and the
 * concurrent-wait gate of the app (absent: no cap). `metrics` (optional) receives one record per finished tool call; `serviceVersion`
 * and `limits` ({ rateLimitPerMinute, maxConcurrentWaits }) are what service_info reports.
 * The `tool` wrapper checks the roles (when given), then the workspace allowlist for every tool that takes a `workspace` argument,
 * serialises the result and maps errors to failure payloads. `audit` ({ principal, requestId }) is what mutations record.
 */
export const createToolContext = (deps) => {
  const { server, identity, log, requestId, access = {}, metrics } = deps;
  const allowedWorkspaces = access.allowedWorkspaces ?? null;
  const audit = Object.freeze({ principal: access.principal ?? identity?.id, requestId });
  const requireRole = (...allowed) => {
    if (identity && !allowed.includes(identity.role)) throw new ForbiddenError(NOT_AUTHORIZED_MESSAGE);
  };
  const actorFor = (actor) => (identity ? { id: identity.id, role: COORDINATION_ROLE_BY_LOOP_ROLE[identity.role] } : actor);
  const requireWorkspace = (workspace) => {
    if (allowedWorkspaces && !allowedWorkspaces.includes(workspace)) throw new ForbiddenError(workspaceNotAllowedMessage(workspace));
  };
  const tool = (name, { description, inputSchema }, roles, handler) => {
    const takesWorkspace = inputSchema?.shape?.workspace !== undefined;
    const role = identity?.role ?? ROLE_SINGLE;
    const record = (outcome, started) => metrics?.recordToolCall({ tool: name, role, outcome, seconds: (performance.now() - started) / MS_PER_SECOND });
    return server.registerTool(name, { description, inputSchema }, async (args) => {
      const started = performance.now();
      try {
        if (roles) requireRole(...roles);
        if (takesWorkspace) requireWorkspace(args.workspace);
        const outcome = result(await handler(args));
        record(OUTCOME_OK, started);
        return outcome;
      } catch (error) {
        record(outcomeOfCode(errorPayload(error).code), started);
        // The id an agent can quote for an unexpected failure is the request id; a call made without one gets its own.
        const errorId = requestId ?? (isUnexpectedError(error) ? randomUUID() : undefined);
        log(toolFailureEntry(name, error, errorId));
        return failure(error, errorId);
      }
    });
  };
  return { ...deps, tool, requireRole, actorFor, audit };
};

/**
 * Register tool definitions in order. A definition is { name, description, inputSchema, roles, handler } where `handler(context)`
 * returns the async function that runs the tool; `roles` is the list of loop roles allowed to call it, or null for every role.
 */
export const registerTools = (context, definitions) => {
  for (const { name, description, inputSchema, roles, handler } of definitions) {
    context.tool(name, { description, inputSchema }, roles, handler({ ...context, audit: { ...context.audit, tool: name } }));
  }
};
