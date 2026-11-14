/** Route types and the path matchers the route table is built from (no handlers, no I/O). */
import type { IncomingMessage, ServerResponse } from "node:http";
import { ARTIFACTS } from "../model.js";
import type { UiOptions } from "./options.js";

/** Path parameters a route's matcher extracted (already URI-decoded). */
export type RouteParams = Record<string, string>;

export interface RouteContext {
  options: UiOptions;
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: RouteParams;
}

export interface Route {
  method: "GET" | "POST";
  /** Params when the path matches, else undefined. May throw `URIError` (answered with 400). */
  match: (path: string) => RouteParams | undefined;
  handle: (ctx: RouteContext) => unknown;
}

const API_TASKS_PREFIX = "/api/tasks/";
const GATE_SUFFIX = "/gate";

/** Exact path. */
export const exact = (route: string) => (path: string): RouteParams | undefined => path === route ? {} : undefined;

/** `<prefix><rest>`: `rest` is URI-decoded into `params[name]` (may be empty or contain `/`). */
export const prefixed = (prefix: string, name = "id") => (path: string): RouteParams | undefined =>
  path.startsWith(prefix) ? { [name]: decodeURIComponent(path.slice(prefix.length)) } : undefined;

/** `<prefix><id><suffix>` with a single non-empty path segment as `params.id` (URI-decoded). */
export const taskSubpath = (prefix: string, suffix: string) => (path: string): RouteParams | undefined => {
  if (!path.startsWith(prefix) || !path.endsWith(suffix) || path.length <= prefix.length + suffix.length) return undefined;
  const raw = path.slice(prefix.length, path.length - suffix.length);
  return raw.includes("/") ? undefined : { id: decodeURIComponent(raw) };
};

/**
 * `/api/tasks/<id>/gate`. Unlike `taskSubpath` it decodes before slicing, so the id may contain `/`
 * (and may be empty); kept as is because the status of such requests is part of the public behaviour.
 */
export const gateSubpath = (path: string): RouteParams | undefined => {
  if (!path.startsWith(API_TASKS_PREFIX) || !path.endsWith(GATE_SUFFIX)) return undefined;
  return { id: decodeURIComponent(path.slice(API_TASKS_PREFIX.length)).slice(0, -GATE_SUFFIX.length) };
};

/** `/api/tasks/<id>/artifact/<name>` for one of the known artifact names. */
export const artifactSubpath = (path: string): RouteParams | undefined => {
  const rest = prefixed(API_TASKS_PREFIX)(path)?.id;
  const artifact = rest === undefined ? null : new RegExp(`^(.+)/artifact/(${ARTIFACTS.join("|")})$`).exec(rest);
  return artifact ? { id: artifact[1] ?? "", name: artifact[2] ?? "" } : undefined;
};

const CONTAINER_LOG_PATH = /^\/api\/tasks\/([^/]+)\/containers\/([^/]+)\/log$/;

/** `/api/tasks/<id>/containers/<assignment>/log`. */
export const containerLogSubpath = (path: string): RouteParams | undefined => {
  const match = CONTAINER_LOG_PATH.exec(path);
  return match ? { id: decodeURIComponent(match[1] ?? ""), assignment: decodeURIComponent(match[2] ?? "") } : undefined;
};
