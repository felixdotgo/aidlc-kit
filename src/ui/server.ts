/**
 * Request routing and server start-up. Every request first passes the request
 * guards (Host pinning; Origin, Sec-Fetch-Site, and the custom header on every
 * state-changing request — see ./security.ts); routes are then tried in table
 * order (first match wins).
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { ENV, GATE, LOOP_MODE, TASK_STATUS, UI_BODY_LIMIT_BYTES } from "../model.js";
import { listTaskSummaries } from "../state.js";
import { staticAsset } from "./assets.js";
import { activateTask, approveGate, childError, daemonStatus, ensureDaemon, feedbackGate, intakeTask, loopStatusJson, runNode } from "./daemon.js";
import { taskChanges } from "./changes.js";
import { containerLog, taskContainers } from "./containers.js";
import { artifactPayload, readUiState, readUiTask, taskGatePayload } from "./data.js";
import { BadRequest, HTTP_STATUS, readBody, readFields, sendAsset, sendHtml, sendJson } from "./http.js";
import { livePayload } from "./live.js";
import { loopArgs, resolveUiMode, uiMode, type UiOptions } from "./options.js";
import { requestAllowed } from "./security.js";
import { streamEvents } from "./sse.js";
import { renderDashboard } from "./views/board.js";
import { renderChangesPage } from "./views/changes.js";
import { renderDocsPage } from "./views/docs.js";
import { DEFAULT_DOC } from "./docs.js";
import { markdownToHtml } from "./markdown.js";
import { gateLabel } from "./views/components.js";
import { renderTaskDetail } from "./views/task.js";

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

/** The optional `?item=` selector (empty means the whole task). */
const itemParam = (url: URL): string | null => url.searchParams.get("item") || null;
/** The optional `?tail=<bytes>` of a log request: absent means the default; anything but digits is rejected downstream (NaN). */
const tailParam = (url: URL): number | undefined => {
  const raw = url.searchParams.get("tail");
  if (raw === null || raw === "") return undefined;
  return /^\d{1,12}$/.test(raw) ? Number(raw) : Number.NaN;
};

/** A POST body's fields (JSON object or form-encoded, 8 KiB cap). */
const fieldsOf = async (req: IncomingMessage, limit?: number): Promise<Record<string, string>> => readFields(await readBody(req, limit), req.headers["content-type"]);
/** Body cap for routes whose field is itself capped at 8192 bytes: JSON escaping can
 * double it (every newline is two bytes), so the envelope gets room to spare. */
const TEXT_BODY_LIMIT = 64 * 1024;
/** Timeout of one fleet loop command spawned for a dashboard action. */
const LOOP_COMMAND_TIMEOUT_MS = 30000;

const NOT_FOUND = { ok: false, error: "Not found" };

/** Routes in match order. Add a more specific route before a broader prefix it overlaps
 * (e.g. `/tasks/:id/<page>` before `/tasks/`, `/api/tasks/:id/<api>` before `/api/tasks/`). */
export const ROUTES: Route[] = [
  // SSE first: the stream writes its headers synchronously and stays open.
  { method: "GET", match: exact("/api/events"), handle: ({ options, res, req, url }) => streamEvents(options, res, req, url) },
  {
    method: "GET",
    match: (path) => (path.startsWith("/assets/") && staticAsset(path) ? {} : undefined),
    handle: ({ res, url }) => { const asset = staticAsset(url.pathname)!; sendAsset(res, asset.contentType, asset.body); },
  },
  { method: "GET", match: exact("/"), handle: async ({ options, res }) => sendHtml(res, await renderDashboard(options)) },
  // In-app guides: whitelisted packaged docs by slug (see ./docs.ts); `/docs` is the landing guide.
  {
    method: "GET",
    match: (path) => (path === "/docs" || path === "/docs/" ? { slug: DEFAULT_DOC } : prefixed("/docs/", "slug")(path)),
    handle: async ({ options, res, params }) => {
      const page = await renderDocsPage(options, params.slug ?? "");
      if (page) sendHtml(res, page);
      else sendHtml(res, `<!doctype html><meta charset="utf-8"><title>Not found · Docs</title><p>No such guide. <a href="/docs">Back to the docs</a></p>`, HTTP_STATUS.NOT_FOUND);
    },
  },
  // Identity probe for the launcher's ui.json record; reveals nothing but a random id.
  { method: "GET", match: exact("/api/instance"), handle: ({ options, res }) => sendJson(res, HTTP_STATUS.OK, { ok: true, instance: options.instance ?? null }) },
  { method: "GET", match: exact("/api/live"), handle: async ({ options, res, url }) => sendJson(res, HTTP_STATUS.OK, await livePayload(options, url)) },
  // Code changes: only a task id and an item id come from the request; SHAs come from records.
  {
    method: "GET",
    match: taskSubpath("/tasks/", "/changes"),
    handle: async ({ options, res, url, params }) => { const page = await renderChangesPage(options, params.id ?? "", itemParam(url), { ws: url.searchParams.get("ws") }); sendHtml(res, page.html, page.status); },
  },
  {
    method: "GET",
    match: taskSubpath("/api/tasks/", "/changes"),
    handle: async ({ options, res, url, params }) => { const result = await taskChanges(options, params.id ?? "", itemParam(url), undefined, null, { ws: url.searchParams.get("ws") }); sendJson(res, result.status, result.payload); },
  },
  // Worker containers: the task's runtime record (`runtime/workers/`), enriched by `docker ps`.
  {
    method: "GET",
    match: taskSubpath("/api/tasks/", "/containers"),
    handle: async ({ options, res, params }) => { const result = await taskContainers(options, params.id ?? ""); sendJson(res, result.status, result.payload); },
  },
  // Raw log tail of one container assignment; `?tail=<bytes>` (default 64 KiB, clamped to 1 MiB).
  {
    method: "GET",
    match: (path) => {
      const match = /^\/api\/tasks\/([^/]+)\/containers\/([^/]+)\/log$/.exec(path);
      return match ? { id: decodeURIComponent(match[1] ?? ""), assignment: decodeURIComponent(match[2] ?? "") } : undefined;
    },
    handle: async ({ options, res, url, params }) => {
      const result = await containerLog(options, params.id ?? "", params.assignment ?? "", tailParam(url));
      res.writeHead(result.status, { "content-type": result.contentType, "cache-control": "no-store", "x-aidlc-log-size": String(result.size), "x-aidlc-log-truncated": result.truncated ? "1" : "0" });
      res.end(result.body);
    },
  },
  {
    method: "GET",
    match: prefixed("/partial/tasks/"),
    handle: async ({ options, res, params }) => params.id ? sendHtml(res, await renderTaskDetail(options, params.id, true)) : sendJson(res, HTTP_STATUS.NOT_FOUND, NOT_FOUND),
  },
  {
    method: "GET",
    match: prefixed("/tasks/"),
    handle: async ({ options, res, params }) => params.id ? sendHtml(res, await renderTaskDetail(options, params.id)) : sendJson(res, HTTP_STATUS.NOT_FOUND, NOT_FOUND),
  },
  {
    method: "GET",
    match: exact("/api/tasks"),
    handle: async ({ options, res, url }) => {
      const query = url.searchParams;
      const summary = listTaskSummaries(await readUiState(options), {
        includeArchive: query.get("archive") === "1",
        statuses: query.get("statuses") ? query.get("statuses")!.split(",").filter(Boolean) : undefined,
        query: query.get("query") ?? undefined,
        limit: query.get("limit") ? Number(query.get("limit")) : undefined,
        cursor: query.get("cursor") ? Number(query.get("cursor")) : undefined,
      });
      sendJson(res, HTTP_STATUS.OK, summary);
    },
  },
  {
    method: "GET",
    match: (path) => {
      if (!path.startsWith("/api/tasks/") || !path.endsWith("/gate")) return undefined;
      return { id: decodeURIComponent(path.slice("/api/tasks/".length)).slice(0, -"/gate".length) };
    },
    handle: async ({ options, res, params }) => {
      const payload = await taskGatePayload(options, params.id ?? "");
      sendJson(res, payload.ok ? HTTP_STATUS.OK : HTTP_STATUS.CONFLICT, payload);
    },
  },
  {
    method: "GET",
    match: (path) => {
      const rest = prefixed("/api/tasks/")(path)?.id;
      const artifact = rest === undefined ? null : /^(.+)\/artifact\/(intent|design|workplan)$/.exec(rest);
      return artifact ? { id: artifact[1] ?? "", name: artifact[2] ?? "" } : undefined;
    },
    handle: async ({ options, res, params }) => {
      const taskId = params.id ?? "";
      const payload = artifactPayload(options.root, taskId, params.name ?? "", readUiTask(options, taskId, await readUiState(options)));
      sendJson(res, payload.ok ? HTTP_STATUS.OK : HTTP_STATUS.NOT_FOUND, payload);
    },
  },
  {
    method: "GET",
    match: prefixed("/api/tasks/"),
    handle: async ({ options, res, params }) => {
      const id = params.id ?? "";
      const task = readUiTask(options, id, await readUiState(options));
      if (!task) return sendJson(res, HTTP_STATUS.NOT_FOUND, { ok: false, error: `Task not found: ${id}` });
      sendJson(res, HTTP_STATUS.OK, { ok: true, task });
    },
  },
  {
    method: "GET",
    match: exact("/api/loop/status"),
    handle: async ({ options, res, url }) => {
      const taskId = url.searchParams.get("task-id") ?? "";
      if (!taskId) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "task-id query parameter is required" });
      try { sendJson(res, HTTP_STATUS.OK, { ok: true, result: await loopStatusJson(options.root, taskId) }); }
      catch (error) { sendJson(res, HTTP_STATUS.BAD_GATEWAY, { ok: false, error: childError(error) }); }
    },
  },
  // Markdown preview for the New task editor: the same escaping renderer as artifacts.
  {
    method: "POST",
    match: exact("/api/markdown"),
    handle: async ({ req, res }) => {
      const markdown = (await fieldsOf(req, TEXT_BODY_LIMIT))["markdown"] ?? "";
      if (Buffer.byteLength(markdown) > UI_BODY_LIMIT_BYTES) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "markdown exceeds 8192 bytes" });
      sendJson(res, HTTP_STATUS.OK, { ok: true, html: markdownToHtml(markdown) });
    },
  },
  {
    method: "POST",
    match: exact("/api/loop/start"),
    handle: async ({ options, req, res }) => {
      const fields = await fieldsOf(req, TEXT_BODY_LIMIT);
      const requirement = fields["requirement"] ?? "";
      const rawTitle = fields["title"];
      if (rawTitle !== undefined && typeof rawTitle !== "string") return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "title must be a string" });
      const title = typeof rawTitle === "string" ? rawTitle.trim() : "";
      if (!requirement.trim()) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "requirement is required" });
      if (Buffer.byteLength(requirement) > UI_BODY_LIMIT_BYTES) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "requirement exceeds 8192 bytes" });
      let created: { taskId: string; title: string };
      try { created = await intakeTask(options.root, requirement, title || undefined); }
      catch (error) { return sendJson(res, HTTP_STATUS.CONFLICT, { ok: false, error: childError(error) }); }
      sendJson(res, HTTP_STATUS.CREATED, { ok: true, ...created, daemon: ensureDaemon(options.root) });
    },
  },
  {
    method: "POST",
    match: exact("/api/loop/resume"),
    handle: async ({ options, req, res }) => {
      const fields = await fieldsOf(req);
      const taskId = fields["taskId"] ?? "";
      if (!taskId.trim()) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "taskId is required" });
      const task = readUiTask(options, taskId, await readUiState(options));
      if (!task) return sendJson(res, HTTP_STATUS.NOT_FOUND, { ok: false, error: `Task not found: ${taskId}` });
      if (task.handoff) return sendJson(res, HTTP_STATUS.CONFLICT, { ok: false, error: "Task is handed off; follow its handoff actions (state.mjs task next) instead of resuming" });
      if (task.status === TASK_STATUS.BLOCKED_ON_USER) return sendJson(res, HTTP_STATUS.CONFLICT, { ok: false, error: "Task is waiting at a human gate; approve it on the task detail page" });
      if (task.status !== TASK_STATUS.PAUSED) return sendJson(res, HTTP_STATUS.CONFLICT, { ok: false, error: `Only a paused task can be resumed (status: ${task.status})` });
      try {
        const result = uiMode(options) === LOOP_MODE.FLEET ? JSON.parse(await runNode(options.root, loopArgs(options.root, "resume-task", taskId), { timeout: LOOP_COMMAND_TIMEOUT_MS })) as unknown : await activateTask(options.root, taskId);
        sendJson(res, HTTP_STATUS.OK, { ok: true, result, daemon: daemonStatus(options.root) });
      } catch (error) {
        sendJson(res, HTTP_STATUS.BAD_GATEWAY, { ok: false, error: childError(error) });
      }
    },
  },
  {
    method: "POST",
    match: exact("/api/gate/feedback"),
    handle: async ({ options, req, res }) => {
      const fields = await fieldsOf(req);
      const taskId = fields["taskId"] ?? "";
      const feedback = (fields["feedback"] ?? "").trim();
      const source = (fields["source"] ?? "").trim() || "Dashboard feedback";
      if (!taskId.trim()) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "taskId is required" });
      if (!feedback) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "feedback is required" });
      const task = readUiTask(options, taskId, await readUiState(options));
      if (!task) return sendJson(res, HTTP_STATUS.NOT_FOUND, { ok: false, error: `Task not found: ${taskId}` });
      if (task.status !== TASK_STATUS.BLOCKED_ON_USER || task.gate === GATE.NONE) return sendJson(res, HTTP_STATUS.CONFLICT, { ok: false, error: "Task is not waiting at a human gate" });
      try {
        // Feedback never approves, so it never needs the fleet reviewer credential.
        const result = uiMode(options) === LOOP_MODE.FLEET
          ? JSON.parse(await runNode(options.root, loopArgs(options.root, "feedback", taskId), { input: JSON.stringify({ reason: feedback, source }), timeout: LOOP_COMMAND_TIMEOUT_MS })) as unknown
          : await feedbackGate(options.root, taskId, feedback, source);
        sendJson(res, HTTP_STATUS.OK, { ok: true, result });
      } catch (error) {
        sendJson(res, HTTP_STATUS.BAD_GATEWAY, { ok: false, error: childError(error) });
      }
    },
  },
  {
    method: "POST",
    match: exact("/api/gate/approve"),
    handle: async ({ options, req, res }) => {
      const fields = await fieldsOf(req);
      const taskId = fields["taskId"] ?? "";
      const source = fields["source"] ?? "";
      if (!taskId.trim()) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "taskId is required" });
      if (!source.trim()) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "source (approval note) is required" });
      const task = readUiTask(options, taskId, await readUiState(options));
      if (!task) return sendJson(res, HTTP_STATUS.NOT_FOUND, { ok: false, error: `Task not found: ${taskId}` });
      if (task.status !== TASK_STATUS.BLOCKED_ON_USER || task.gate === GATE.NONE) return sendJson(res, HTTP_STATUS.CONFLICT, { ok: false, error: "Task is not waiting at a human gate" });
      const shownGate = (fields["gate"] ?? "").trim();
      if (shownGate && shownGate !== task.gate) return sendJson(res, HTTP_STATUS.CONFLICT, { ok: false, error: `The task moved on: it now waits at ${gateLabel(task.gate)} (${task.gate}), not ${shownGate}. Review it again before approving.` });
      if (uiMode(options) === LOOP_MODE.FLEET && !options.reviewerToken) return sendJson(res, HTTP_STATUS.FORBIDDEN, { ok: false, error: "Fleet approval needs the reviewer credential; restart aidlc-kit ui with AIDLC_FLEET_REVIEWER_TOKEN or --reviewer-token-file, or approve from a reviewer terminal" });
      try {
        // Fleet: the reviewer credential reaches only this single approve child process.
        const result = uiMode(options) === LOOP_MODE.FLEET
          ? JSON.parse(await runNode(options.root, loopArgs(options.root, "approve", taskId), { input: source, timeout: LOOP_COMMAND_TIMEOUT_MS, env: { [ENV.AIDLC_FLEET_REVIEWER_TOKEN]: options.reviewerToken ?? "" } })) as unknown
          : await approveGate(options.root, taskId, task.gate, source);
        sendJson(res, HTTP_STATUS.OK, { ok: true, result });
      } catch (error) {
        sendJson(res, HTTP_STATUS.BAD_GATEWAY, { ok: false, error: childError(error) });
      }
    },
  },
];

/** Builds the request handler for the UI server (exported for unit tests). */
export const createUiHandler = (options: UiOptions): (req: IncomingMessage, res: ServerResponse) => void => {
  return (req, res) => {
    const url = new URL(req.url ?? "/", `http://${options.host || "localhost"}`);
    const method = req.method ?? "GET";
    const path = url.pathname;
    const guard = requestAllowed(options, req);
    if (!guard.ok) return sendJson(res, HTTP_STATUS.FORBIDDEN, { ok: false, error: guard.error });

    void (async () => {
      try {
        for (const route of ROUTES) {
          if (route.method !== method) continue;
          const params = route.match(path);
          if (!params) continue;
          await route.handle({ options, req, res, url, params });
          return;
        }
        return sendJson(res, HTTP_STATUS.NOT_FOUND, { ok: false, error: `Not found: ${method} ${path}` });
      } catch (error) {
        if (res.headersSent || res.destroyed) return;
        if (error instanceof BadRequest || error instanceof URIError) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: error.message });
        sendJson(res, HTTP_STATUS.INTERNAL_ERROR, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    })();
  };
};

/** Starts the UI HTTP server and resolves once it is listening. */
export const startUiServer = (options: UiOptions): Promise<{ server: Server; port: number }> =>
  new Promise((resolveServer, reject) => {
    const mode = options.mode ?? resolveUiMode(options.root);
    const reviewerToken = options.reviewerToken ?? (mode === LOOP_MODE.FLEET ? process.env[ENV.AIDLC_FLEET_REVIEWER_TOKEN] || undefined : undefined);
    const server = createServer(createUiHandler({ ...options, mode, ...(reviewerToken ? { reviewerToken } : {}) }));
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : options.port;
      resolveServer({ server, port });
    });
  });
