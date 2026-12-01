/**
 * Credential identity shared by the configuration, the HTTP layer and the tools: the principal name of a credential and the
 * workspace allowlist rule. A principal is a name, never a secret.
 */

/** Principal name of the single bearer token (and of an unauthenticated local service) when fleet mode is off. */
export const SINGLE_TOKEN_PRINCIPAL = "single";

/** The workspaces a principal may use, or null when the service has no allowlist (every workspace is allowed). */
export const allowedWorkspacesOf = (allowlist, principalId) => (allowlist ? (allowlist[principalId] ?? []) : null);

/** Message of a refused workspace; it names the workspace the caller asked for, which the caller already knows. */
export const workspaceNotAllowedMessage = (workspace) => `Workspace ${workspace} is not allowed for this credential`;
