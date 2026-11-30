/**
 * The inline scripts of the document head. They run before first paint (saved view and theme), so they stay inline;
 * the Content-Security-Policy names each one by the hash of its exact source, which keeps every other inline script blocked.
 */
import { createHash } from "node:crypto";
import { STORAGE_KEY, THEME, VIEW_MODE } from "./ui-constants.js";

const CSP_HASH_ALGORITHM = "sha256";

/** Sources of the inline head scripts, in document order. */
export const HEAD_SCRIPTS: readonly string[] = Object.freeze([
  `try { document.documentElement.setAttribute("data-view", localStorage.getItem("${STORAGE_KEY.VIEW}") === "${VIEW_MODE.LIST}" ? "${VIEW_MODE.LIST}" : "${VIEW_MODE.KANBAN}"); } catch (error) { /* storage disabled */ }`,
  `try { const theme = JSON.parse(localStorage.getItem("${STORAGE_KEY.SETTINGS}") || "{}").theme; if (theme === "${THEME.LIGHT}" || theme === "${THEME.DARK}") document.documentElement.setAttribute("data-theme", theme); } catch (error) { /* storage disabled or malformed */ }`,
]);

/** `<script>` tags for the document head, one per `HEAD_SCRIPTS` entry. */
export const headScriptTags = (): string => HEAD_SCRIPTS.map((source) => `<script>${source}</script>`).join("\n");

/** CSP source expressions (`'sha256-…'`) that allow exactly the `HEAD_SCRIPTS`. */
export const HEAD_SCRIPT_CSP_SOURCES: readonly string[] = Object.freeze(
  HEAD_SCRIPTS.map((source) => `'${CSP_HASH_ALGORITHM}-${createHash(CSP_HASH_ALGORITHM).update(source).digest("base64")}'`)
);
