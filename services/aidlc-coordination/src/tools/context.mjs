/**
 * The shared context of the MCP tool modules: the per-request dependencies plus the registration wrapper.
 * A tool module exports a list of definitions built once at module load; `registerTools` binds them to one server.
 */
import { COORDINATION_ROLE, LOOP_ROLE } from "../constants/index.mjs";
import { failure, result, toolFailureEntry } from "./support.mjs";

const NOT_AUTHORIZED_MESSAGE = "credential role is not authorized for this operation";

const COORDINATION_ROLE_BY_LOOP_ROLE = {
  [LOOP_ROLE.LEAD]: COORDINATION_ROLE.ADMIN,
  [LOOP_ROLE.WORKER]: COORDINATION_ROLE.COMMENTER,
  [LOOP_ROLE.REVIEWER]: COORDINATION_ROLE.READER,
};

/**
 * Build the context handed to every tool module for one server.
 * `deps` is { server, repository, coordination, fleet, identity, providers, notifier, signal, log, requestId }.
 * The `tool` wrapper checks the roles (when given), serialises the result and maps errors to failure payloads.
 */
export const createToolContext = (deps) => {
  const { server, identity, log, requestId } = deps;
  const requireRole = (...allowed) => {
    if (identity && !allowed.includes(identity.role)) throw new Error(NOT_AUTHORIZED_MESSAGE);
  };
  const actorFor = (actor) => (identity ? { id: identity.id, role: COORDINATION_ROLE_BY_LOOP_ROLE[identity.role] } : actor);
  const tool = (name, { description, inputSchema }, roles, handler) =>
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        if (roles) requireRole(...roles);
        return result(await handler(args));
      } catch (error) {
        log(toolFailureEntry(name, error, requestId));
        return failure(error);
      }
    });
  return { ...deps, tool, requireRole, actorFor };
};

/**
 * Register tool definitions in order. A definition is { name, description, inputSchema, roles, handler } where `handler(context)`
 * returns the async function that runs the tool; `roles` is the list of loop roles allowed to call it, or null for every role.
 */
export const registerTools = (context, definitions) => {
  for (const { name, description, inputSchema, roles, handler } of definitions) {
    context.tool(name, { description, inputSchema }, roles, handler(context));
  }
};
