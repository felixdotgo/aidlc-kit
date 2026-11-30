/** Handlers of the read-only JSON routes (plus the markdown preview, which reads nothing). */
import { UI_BODY_LIMIT_BYTES } from "../../model.js";
import { listTaskSummaries } from "../../state.js";
import { taskChanges } from "../changes.js";
import { containerLog, taskContainers } from "../containers.js";
import { authorityOf } from "../authority-factory.js";
import { childError } from "../daemon.js";
import { artifactPayload, readUiState, readUiTask, taskGatePayload } from "../data.js";
import { HTTP_STATUS, SECURITY_HEADERS, sendJson } from "../http.js";
import { livePayload } from "../live.js";
import { noteResponseError } from "../log.js";
import { markdownToHtml } from "../markdown.js";
import { fieldsOf, itemParam, tailParam, TEXT_BODY_LIMIT } from "../request.js";
import type { RouteContext } from "../routing.js";

/** Identity probe for the launcher's ui.json record; reveals nothing but a random id. */
export const instanceInfo = ({ options, res }: RouteContext): void =>
  sendJson(res, HTTP_STATUS.OK, { ok: true, instance: options.instance ?? null });

/** The live-update payload (changed regions plus the review list). */
export const liveUpdate = async ({ options, res, url }: RouteContext): Promise<void> =>
  sendJson(res, HTTP_STATUS.OK, await livePayload(options, url));

/** Code changes of one task (only a task id and an item id come from the request; SHAs come from records). */
export const changesJson = async ({ options, res, url, params }: RouteContext): Promise<void> => {
  const result = await taskChanges(options, params.id ?? "", itemParam(url), undefined, null, { ws: url.searchParams.get("ws") });
  sendJson(res, result.status, result.payload);
};

/** Worker containers: the task's runtime record (`runtime/workers/`), enriched by `docker ps`. */
export const containersJson = async ({ options, res, params }: RouteContext): Promise<void> => {
  const result = await taskContainers(options, params.id ?? "");
  sendJson(res, result.status, result.payload);
};

/** Raw log tail of one container assignment; `?tail=<bytes>` (default 64 KiB, clamped to 1 MiB). */
export const containerLogTail = async ({ options, res, url, params }: RouteContext): Promise<void> => {
  const result = await containerLog(options, params.id ?? "", params.assignment ?? "", tailParam(url));
  res.writeHead(result.status, {
    ...SECURITY_HEADERS,
    "content-type": result.contentType,
    "cache-control": "no-store",
    "x-aidlc-log-size": String(result.size),
    "x-aidlc-log-truncated": result.truncated ? "1" : "0",
  });
  res.end(result.body);
};

/** The task list summary with the optional archive, status, query and paging filters. */
export const taskList = async ({ options, res, url }: RouteContext): Promise<void> => {
  const query = url.searchParams;
  const summary = listTaskSummaries(await readUiState(options), {
    includeArchive: query.get("archive") === "1",
    statuses: query.get("statuses") ? query.get("statuses")!.split(",").filter(Boolean) : undefined,
    query: query.get("query") ?? undefined,
    limit: query.get("limit") ? Number(query.get("limit")) : undefined,
    cursor: query.get("cursor") ? Number(query.get("cursor")) : undefined,
  });
  sendJson(res, HTTP_STATUS.OK, summary);
};

/** The gate view of a task waiting at a human gate. */
export const gateJson = async ({ options, res, params }: RouteContext): Promise<void> => {
  const payload = await taskGatePayload(options, params.id ?? "");
  sendJson(res, payload.ok ? HTTP_STATUS.OK : HTTP_STATUS.CONFLICT, payload);
};

/** One artifact's content. */
export const artifactJson = async ({ options, res, params }: RouteContext): Promise<void> => {
  const taskId = params.id ?? "";
  const payload = artifactPayload(options.root, taskId, params.name ?? "", readUiTask(options, taskId, await readUiState(options)));
  sendJson(res, payload.ok ? HTTP_STATUS.OK : HTTP_STATUS.NOT_FOUND, payload);
};

/** One task's canonical state. */
export const taskJson = async ({ options, res, params }: RouteContext): Promise<void> => {
  const id = params.id ?? "";
  const task = readUiTask(options, id, await readUiState(options));
  if (!task) return sendJson(res, HTTP_STATUS.NOT_FOUND, { ok: false, error: `Task not found: ${id}` });
  sendJson(res, HTTP_STATUS.OK, { ok: true, task });
};

/** The loop status of a task (`?task-id=`). */
export const loopStatus = async ({ options, res, url }: RouteContext): Promise<void> => {
  const taskId = url.searchParams.get("task-id") ?? "";
  if (!taskId) return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "task-id query parameter is required" });
  try {
    sendJson(res, HTTP_STATUS.OK, { ok: true, result: await authorityOf(options).loopStatus(taskId) });
  } catch (error) {
    noteResponseError(res, error);
    sendJson(res, HTTP_STATUS.BAD_GATEWAY, { ok: false, error: childError(error) });
  }
};

/** Markdown preview for the New task editor: the same escaping renderer as artifacts. */
export const markdownPreview = async ({ req, res }: RouteContext): Promise<void> => {
  const markdown = (await fieldsOf(req, TEXT_BODY_LIMIT))["markdown"] ?? "";
  if (Buffer.byteLength(markdown) > UI_BODY_LIMIT_BYTES) {
    return sendJson(res, HTTP_STATUS.BAD_REQUEST, { ok: false, error: "markdown exceeds 8192 bytes" });
  }
  sendJson(res, HTTP_STATUS.OK, { ok: true, html: markdownToHtml(markdown) });
};
