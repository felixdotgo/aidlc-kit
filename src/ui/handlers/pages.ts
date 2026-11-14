/** Handlers of the HTML routes: dashboard, guides, task pages and static assets. */
import { staticAsset } from "../assets.js";
import { DEFAULT_DOC } from "../docs.js";
import { HTTP_STATUS, sendAsset, sendHtml, sendJson } from "../http.js";
import { itemParam } from "../request.js";
import { prefixed, type RouteContext, type RouteParams } from "../routing.js";
import { renderDashboard } from "../views/board.js";
import { renderChangesPage } from "../views/changes.js";
import { renderDocsPage } from "../views/docs.js";
import { renderTaskDetail } from "../views/task.js";

const NOT_FOUND = { ok: false, error: "Not found" };
const DOCS_ROOT_PATHS = ["/docs", "/docs/"];
const DOCS_PREFIX = "/docs/";
const ASSETS_PREFIX = "/assets/";
const DOCS_NOT_FOUND_PAGE = `<!doctype html><meta charset="utf-8"><title>Not found · Docs</title><p>No such guide. <a href="/docs">Back to the docs</a></p>`;

/** Matches `/assets/...` paths that name a packaged static asset. */
export const matchAsset = (path: string): RouteParams | undefined => (path.startsWith(ASSETS_PREFIX) && staticAsset(path) ? {} : undefined);

/** Matches `/docs`, `/docs/` (the landing guide) and `/docs/<slug>`. */
export const matchDocs = (path: string): RouteParams | undefined =>
  (DOCS_ROOT_PATHS.includes(path) ? { slug: DEFAULT_DOC } : prefixed(DOCS_PREFIX, "slug")(path));

/** A packaged static asset (CSS, client script). */
export const assetPage = ({ res, url }: RouteContext): void => {
  const asset = staticAsset(url.pathname)!;
  sendAsset(res, asset.contentType, asset.body);
};

/** The dashboard board. */
export const dashboardPage = async ({ options, res }: RouteContext): Promise<void> => sendHtml(res, await renderDashboard(options));

/** An in-app guide by slug (whitelisted packaged docs). */
export const docsPage = async ({ options, res, params }: RouteContext): Promise<void> => {
  const page = await renderDocsPage(options, params.slug ?? "");
  if (page) sendHtml(res, page);
  else sendHtml(res, DOCS_NOT_FOUND_PAGE, HTTP_STATUS.NOT_FOUND);
};

/** The code changes page of a task. */
export const changesPage = async ({ options, res, url, params }: RouteContext): Promise<void> => {
  const page = await renderChangesPage(options, params.id ?? "", itemParam(url), { ws: url.searchParams.get("ws") });
  sendHtml(res, page.html, page.status);
};

/** The task detail side-panel fragment. */
export const taskFragment = async ({ options, res, params }: RouteContext): Promise<void> => {
  if (!params.id) return sendJson(res, HTTP_STATUS.NOT_FOUND, NOT_FOUND);
  sendHtml(res, await renderTaskDetail(options, params.id, true));
};

/** The full task detail page. */
export const taskPage = async ({ options, res, params }: RouteContext): Promise<void> => {
  if (!params.id) return sendJson(res, HTTP_STATUS.NOT_FOUND, NOT_FOUND);
  sendHtml(res, await renderTaskDetail(options, params.id));
};
