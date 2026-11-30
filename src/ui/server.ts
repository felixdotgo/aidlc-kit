/**
 * Request routing and server start-up. Every request first passes the request
 * guards (Host pinning; Origin, Sec-Fetch-Site, and the custom header on every
 * state-changing request — see ./security.ts); routes are then tried in table
 * order (first match wins). The handlers live in ./handlers/.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { ENV, LOOP_MODE } from "../model.js";
import { approveAction, feedbackAction, resumeAction, startLoop, withTask } from "./handlers/actions.js";
import {
  artifactJson, changesJson, containerLogTail, containersJson, gateJson, instanceInfo, liveUpdate, loopStatus, markdownPreview, taskJson, taskList,
} from "./handlers/api.js";
import { assetPage, changesPage, dashboardPage, docsPage, matchAsset, matchDocs, taskFragment, taskPage } from "./handlers/pages.js";
import { createUiAuthority } from "./authority-factory.js";
import { BadRequest, HTTP_STATUS, SECURITY_HEADERS, sendJson } from "./http.js";
import { errorFields, LOG_LEVEL, logEvent, logServerError, noteResponseError } from "./log.js";
import { resolveUiMode, type UiOptions } from "./options.js";
import { artifactSubpath, containerLogSubpath, exact, gateSubpath, prefixed, taskSubpath, type Route } from "./routing.js";
import { createWriteToken, DEFAULT_BIND_HOST, requestAllowed, WRITE_TOKEN_PARAM, writeTokenAllowed, writeTokenCookie, writeTokenMatches } from "./security.js";
import { streamEvents } from "./sse.js";

export { exact, prefixed, taskSubpath, type Route, type RouteContext, type RouteParams } from "./routing.js";

/** Routes in match order. Add a more specific route before a broader prefix it overlaps
 * (e.g. `/tasks/:id/<page>` before `/tasks/`, `/api/tasks/:id/<api>` before `/api/tasks/`). */
export const ROUTES: Route[] = [
  // SSE first: the stream writes its headers synchronously and stays open.
  { method: "GET", match: exact("/api/events"), handle: ({ options, res, req, url }) => streamEvents(options, res, req, url) },
  { method: "GET", match: matchAsset, handle: assetPage },
  { method: "GET", match: exact("/"), handle: dashboardPage },
  // In-app guides: whitelisted packaged docs by slug (see ./docs.ts); `/docs` is the landing guide.
  { method: "GET", match: matchDocs, handle: docsPage },
  { method: "GET", match: exact("/api/instance"), handle: instanceInfo },
  { method: "GET", match: exact("/api/live"), handle: liveUpdate },
  // Code changes: only a task id and an item id come from the request; SHAs come from records.
  { method: "GET", match: taskSubpath("/tasks/", "/changes"), handle: changesPage },
  { method: "GET", match: taskSubpath("/api/tasks/", "/changes"), handle: changesJson },
  { method: "GET", match: taskSubpath("/api/tasks/", "/containers"), handle: containersJson },
  { method: "GET", match: containerLogSubpath, handle: containerLogTail },
  { method: "GET", match: prefixed("/partial/tasks/"), handle: taskFragment },
  { method: "GET", match: prefixed("/tasks/"), handle: taskPage },
  { method: "GET", match: exact("/api/tasks"), handle: taskList },
  { method: "GET", match: gateSubpath, handle: gateJson },
  { method: "GET", match: artifactSubpath, handle: artifactJson },
  { method: "GET", match: prefixed("/api/tasks/"), handle: taskJson },
  { method: "GET", match: exact("/api/loop/status"), handle: loopStatus },
  { method: "POST", match: exact("/api/markdown"), handle: markdownPreview },
  { method: "POST", match: exact("/api/loop/start"), handle: startLoop },
  { method: "POST", match: exact("/api/loop/resume"), handle: withTask(resumeAction) },
  { method: "POST", match: exact("/api/gate/feedback"), handle: withTask(feedbackAction) },
  { method: "POST", match: exact("/api/gate/approve"), handle: withTask(approveAction) },
];

/** Redirect after storing the write token: the browser re-requests the page with `GET` and without the token in the URL. */
const SEE_OTHER = 303;

/** Per-server secrets the handler needs beyond `UiOptions`. */
export interface UiHandlerSecrets {
  /** Required on state-changing requests when set (a dashboard bound beyond loopback); see ./security.ts. */
  writeToken?: string | undefined;
}

/**
 * Handles `?token=<value>` on a read request: a valid token is stored in a cookie and the browser is redirected to the
 * same URL without it; a wrong one is refused. Returns true when the response was sent.
 */
const acceptWriteToken = (token: string, url: URL, req: IncomingMessage, res: ServerResponse): boolean => {
  const presented = url.searchParams.get(WRITE_TOKEN_PARAM);
  if (presented === null) return false;
  if (!writeTokenMatches(token, presented)) {
    sendJson(res, HTTP_STATUS.FORBIDDEN, { ok: false, error: "Dashboard token is not valid" });
    return true;
  }
  url.searchParams.delete(WRITE_TOKEN_PARAM);
  res.writeHead(SEE_OTHER, { ...SECURITY_HEADERS, location: `${url.pathname}${url.search}`, "set-cookie": writeTokenCookie(token, req.socket?.localPort), "cache-control": "no-store" });
  res.end();
  return true;
};

/** Builds the request handler for the UI server (exported for unit tests). */
export const createUiHandler = (options: UiOptions, secrets: UiHandlerSecrets = {}): (req: IncomingMessage, res: ServerResponse) => void => {
  return (req, res) => {
    const url = new URL(req.url ?? "/", `http://${options.host || "localhost"}`);
    const method = req.method ?? "GET";
    const path = url.pathname;
    res.on("finish", () => { if (res.statusCode >= HTTP_STATUS.INTERNAL_ERROR) logServerError(res, method, path); });
    const guard = requestAllowed(options, req);
    if (!guard.ok) return sendJson(res, HTTP_STATUS.FORBIDDEN, { ok: false, error: guard.error });
    const tokenGuard = writeTokenAllowed(secrets.writeToken, req);
    if (!tokenGuard.ok) return sendJson(res, HTTP_STATUS.FORBIDDEN, { ok: false, error: tokenGuard.error });
    if (secrets.writeToken !== undefined && method === "GET" && acceptWriteToken(secrets.writeToken, url, req, res)) return;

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
        if (res.headersSent || res.destroyed) {
          logEvent(LOG_LEVEL.ERROR, "ui.request.aborted", { method, path, ...errorFields(error) });
          return;
        }
        if (error instanceof BadRequest || error instanceof URIError) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: error.message });
        noteResponseError(res, error);
        sendJson(res, HTTP_STATUS.INTERNAL_ERROR, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    })();
  };
};

/**
 * Starts the UI HTTP server and resolves once it is listening. `writeToken` is set when the dashboard is bound beyond
 * loopback: state-changing requests then need it, and the caller should show the user how to present it.
 */
export const startUiServer = (options: UiOptions): Promise<{ server: Server; port: number; writeToken?: string }> =>
  new Promise((resolveServer, reject) => {
    const mode = options.mode ?? resolveUiMode(options.root);
    const reviewerToken = options.reviewerToken ?? (mode === LOOP_MODE.FLEET ? process.env[ENV.AIDLC_FLEET_REVIEWER_TOKEN] || undefined : undefined);
    // An empty host would make `listen` bind every interface; the guards treat it as loopback, so bind loopback.
    const host = options.host || DEFAULT_BIND_HOST;
    const resolved: UiOptions = { ...options, host, mode, ...(reviewerToken ? { reviewerToken } : {}) };
    const writeToken = createWriteToken(host);
    const server = createServer(createUiHandler({ ...resolved, authority: createUiAuthority(resolved) }, { writeToken }));
    server.once("error", reject);
    server.listen(options.port, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : options.port;
      if (writeToken !== undefined) {
        // The launcher prints the dashboard URL; this line tells the user how to gain write access from a browser.
        process.stderr.write(`Dashboard is reachable from other machines: approving or starting work needs a token. Open the dashboard once with ?${WRITE_TOKEN_PARAM}=${writeToken}\n`);
      }
      resolveServer({ server, port, ...(writeToken === undefined ? {} : { writeToken }) });
    });
  });

/** After SIGINT/SIGTERM the process exits anyway once this much time has passed with connections still open. */
export const SHUTDOWN_FORCE_MS = 5000;

/**
 * Stops the listener and ends every open connection (SSE streams included); resolves when the server is closed.
 * If that has not happened within `forceMs` (a stuck connection), `onForce` runs (default: exit 0).
 */
export const closeUiServer = (server: Server, { forceMs = SHUTDOWN_FORCE_MS, onForce = () => process.exit(0) }: { forceMs?: number; onForce?: () => void } = {}): Promise<void> =>
  new Promise((resolveClose) => {
    const timer = setTimeout(() => {
      logEvent(LOG_LEVEL.WARN, "ui.shutdown.forced", { afterMs: forceMs });
      onForce();
    }, forceMs);
    timer.unref();
    server.close(() => {
      clearTimeout(timer);
      resolveClose();
    });
    server.closeAllConnections?.();
  });
