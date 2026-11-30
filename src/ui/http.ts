/** HTTP response helpers, HTML escaping, and request-body parsing. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { HTTP_STATUS, UI_BODY_LIMIT_BYTES } from "../model.js";
import { HEAD_SCRIPT_CSP_SOURCES } from "./head-scripts.js";

export { HTTP_STATUS };

/**
 * Content-Security-Policy of every response. Scripts come only from this server plus the hashed inline head scripts,
 * so markup injected into a rendered artifact cannot run code; `frame-ancestors 'none'` stops another site from
 * framing the dashboard to trick a click. Styles come only from this server's stylesheets: no view or client script
 * emits a `style` attribute (client scripts set individual CSSOM properties, which the policy does not restrict).
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' ${HEAD_SCRIPT_CSP_SOURCES.join(" ")}`,
  "style-src 'self'",
  "img-src 'self' data:",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

/** Headers sent with every dashboard response (documents, JSON and static assets alike). */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
});

const NO_STORE = "no-store";
const ASSET_CACHE_CONTROL = "public, max-age=3600";

/** Response headers for `contentType`, with the security headers always included. */
export const responseHeaders = (contentType: string, cacheControl: string = NO_STORE): Record<string, string> =>
  ({ ...SECURITY_HEADERS, "content-type": contentType, "cache-control": cacheControl });

export const sendJson = (res: ServerResponse, status: number, body: unknown, extraHeaders: Readonly<Record<string, string>> = {}): void => {
  res.writeHead(status, { ...responseHeaders("application/json; charset=utf-8"), ...extraHeaders });
  res.end(JSON.stringify(body));
};

export const sendHtml = (res: ServerResponse, body: string, status: number = HTTP_STATUS.OK): void => {
  res.writeHead(status, responseHeaders("text/html; charset=utf-8"));
  res.end(body);
};

/** Static assets (CSS, client JS) are cacheable; script URLs carry a content hash to bust upgrades. */
export const sendAsset = (res: ServerResponse, contentType: string, body: string): void => {
  res.writeHead(HTTP_STATUS.OK, responseHeaders(contentType, ASSET_CACHE_CONTROL));
  res.end(body);
};

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => {
  switch (char) {
    case "&": return "&amp;";
    case "<": return "&lt;";
    case ">": return "&gt;";
    case '"': return "&quot;";
    default: return "&#39;";
  }
});

/** A client error mapped to HTTP 400 by the request handler. */
export class BadRequest extends Error {}

/** Reads a request body up to `limit` bytes (default 8 KiB). Routes that carry an 8192-byte
 * text field pass a larger limit so JSON escaping does not count against the field. */
export const readBody = (req: IncomingMessage, limit = UI_BODY_LIMIT_BYTES): Promise<string> =>
  new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) { reject(new BadRequest(`Request body exceeds ${limit} bytes`)); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });

const decode = (value: string): string => { try { return decodeURIComponent(value.replace(/\+/g, " ")); } catch { return value; } };

const parseForm = (body: string): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const pair of body.split("&")) {
    if (!pair) continue;
    const [rawKey, rawValue = ""] = pair.split("=");
    const key = decode(rawKey ?? "");
    if (key) result[key] = decode(rawValue);
  }
  return result;
};

const isJson = (contentType: string | undefined): boolean => (contentType ?? "").includes("application/json");

export const readFields = (body: string, contentType: string | undefined): Record<string, string> => {
  if (isJson(contentType)) {
    let value: unknown;
    try { value = JSON.parse(body); } catch { throw new BadRequest("Request body is not valid JSON"); }
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new BadRequest("JSON body must be an object");
    const result: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value)) if (typeof entry === "string") result[key] = entry;
    return result;
  }
  return parseForm(body);
};
