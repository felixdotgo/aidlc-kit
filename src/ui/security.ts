/**
 * Request guards for a dashboard that has no session credential: the dashboard is meant for
 * trusted local/LAN networks, so what remains to defend against is a browser on the same
 * machine being used as a confused deputy (DNS rebinding, cross-site form posts, cross-site
 * `fetch`). Three request-shape checks cover that:
 *
 * - **Host** must name the bound address (any loopback name when bound to loopback). A DNS
 *   rebinding attack reaches the server with the attacker's hostname in `Host`, so it is
 *   rejected before any route runs. A wildcard bind cannot be pinned to one name, so it
 *   accepts only IP-literal or `localhost` Hosts (rebinding needs a DNS name) and otherwise
 *   relies on the remaining checks (the launcher warns when exposing it).
 * - **Origin** must be present and equal to `http://<Host>` (or one of the exact origins configured
 *   through `AIDLC_UI_ALLOWED_ORIGINS`, e.g. an https URL in front of a TLS proxy) on every state-changing request.
 *   Browsers always attach `Origin` to cross-site `POST`s (forms and `fetch` alike), so a
 *   foreign page can never make it match; a missing `Origin` is treated as foreign too.
 *   **Sec-Fetch-Site**, when the browser sends it, must say `same-origin` (or `none` for a
 *   direct navigation), which closes the same hole from the browser's own point of view.
 * - A custom **x-aidlc-request** header must be present. It is not a "simple" header, so a
 *   cross-site `fetch` cannot send it without a CORS preflight that this server never
 *   answers, and an HTML form cannot set headers at all. The client sends `x-aidlc-request: 1`
 *   on every `POST` (see `assets/ui/common.js` `post()`).
 *
 * `GET`/`HEAD`/`OPTIONS` are read-only and pass with just the Host check.
 *
 * Those checks only describe the shape of a request, so a machine on the same network can forge all of them. When the
 * dashboard is bound to anything but loopback it therefore also requires a **write token** on every state-changing
 * request: a random value created at start-up and printed once with the dashboard URL. Opening `/?token=<value>`
 * stores it in an `HttpOnly`, `SameSite=Strict` cookie; non-browser clients may send it in `x-aidlc-token` instead.
 * A loopback bind needs no token.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { UiOptions } from "./options.js";

/** Address the dashboard binds when no host is given; an empty host must never reach `listen`, which would bind every interface. */
export const DEFAULT_BIND_HOST = "127.0.0.1";
const LOOPBACK_HOSTS = [DEFAULT_BIND_HOST, "localhost", "[::1]"];
const LOOPBACK_BIND_HOSTS = new Set([...LOOPBACK_HOSTS, "::1"]);
const WRITE_TOKEN_BYTES = 32;
/** Query parameter that carries the write token on the first visit. */
export const WRITE_TOKEN_PARAM = "token";
/** Cookie that carries the write token afterwards; the bound port is appended (see `writeTokenCookieName`). */
export const WRITE_TOKEN_COOKIE = "aidlc_ui_token";
/** Header alternative to the cookie for non-browser clients. */
export const WRITE_TOKEN_HEADER = "x-aidlc-token";
/** Methods that never change state and therefore need only the Host check. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** `host:port` forms that are not DNS names: IPv4, bracketed IPv6, or `localhost`. */
const ADDRESS_HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:.]+\]|localhost):\d{1,5}$/;
/** Custom header every state-changing request must carry (any value). */
export const REQUEST_HEADER = "x-aidlc-request";

/** DNS-rebinding guard plus the request-shape CSRF guards described in the module doc. */
export const requestAllowed = (options: Pick<UiOptions, "host" | "allowedOrigins">, req: IncomingMessage): { ok: true } | { ok: false; error: string } => {
  const host = String(req.headers.host ?? "").toLowerCase();
  const port = req.socket?.localPort;
  const bind = (options.host || DEFAULT_BIND_HOST).toLowerCase();
  const wildcard = bind === "0.0.0.0" || bind === "::" || bind === "[::]";
  if (!wildcard) {
    const named = bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind;
    const loopback = LOOPBACK_HOSTS.includes(named) || named === "::1";
    const allowed = new Set([named, ...(loopback ? LOOPBACK_HOSTS : [])].map((name) => `${name}:${port}`));
    if (!allowed.has(host)) return { ok: false, error: "Host header does not match this dashboard; open it at its bound address" };
  } else if (!ADDRESS_HOST.test(host)) {
    // A wildcard bind cannot be pinned to one name, but DNS rebinding needs a DNS name:
    // accept only IP literals and `localhost` (with the bound port) so a rebound page is still refused.
    return { ok: false, error: "Host header must be an IP address or localhost on a wildcard bind" };
  }
  const method = (req.method ?? "GET").toUpperCase();
  if (READ_METHODS.has(method)) return { ok: true };
  const origin = req.headers.origin;
  const sameOrigin = typeof origin === "string" && (origin.toLowerCase() === `http://${host}` || (options.allowedOrigins ?? []).includes(origin.toLowerCase()));
  if (!sameOrigin) return { ok: false, error: "Cross-origin request rejected: Origin must match this dashboard" };
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") return { ok: false, error: "Cross-site request rejected" };
  if (req.headers[REQUEST_HEADER] === undefined) return { ok: false, error: `Request rejected: missing ${REQUEST_HEADER} header` };
  return { ok: true };
};

/** True when `host` (a bind address) is reachable only from this machine. */
export const isLoopbackBind = (host: string | undefined): boolean => LOOPBACK_BIND_HOSTS.has((host || DEFAULT_BIND_HOST).toLowerCase());

/** A new write token for a dashboard bound beyond loopback; `undefined` for a loopback bind, which needs none. */
export const createWriteToken = (host: string | undefined): string | undefined =>
  isLoopbackBind(host) ? undefined : randomBytes(WRITE_TOKEN_BYTES).toString("base64url");

const sameToken = (expected: string, candidate: string | undefined): boolean => {
  if (candidate === undefined) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(candidate);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** Every value sent for cookie `name` (a browser may send the name more than once). */
const cookieValues = (header: string | undefined, name: string): string[] => {
  const values: string[] = [];
  for (const pair of (header ?? "").split(";")) {
    const separator = pair.indexOf("=");
    if (separator > 0 && pair.slice(0, separator).trim() === name) values.push(pair.slice(separator + 1).trim());
  }
  return values;
};

/**
 * Cookie name for the dashboard on `port`. Cookies are shared by every port of a host, so the port is part of the
 * name: two dashboards on one machine keep separate tokens.
 */
export const writeTokenCookieName = (port: number | undefined): string => port === undefined ? WRITE_TOKEN_COOKIE : `${WRITE_TOKEN_COOKIE}_${port}`;

/** True when `candidate` is the dashboard's write token (constant-time comparison). */
export const writeTokenMatches = (token: string, candidate: string | null | undefined): boolean => sameToken(token, candidate ?? undefined);

/** `Set-Cookie` value that stores the write token for this browser. */
export const writeTokenCookie = (token: string, port: number | undefined): string => `${writeTokenCookieName(port)}=${token}; Path=/; HttpOnly; SameSite=Strict`;

/**
 * The write-token guard: with a token configured, every state-changing request must carry it (cookie or header).
 * Read-only methods and dashboards without a token (loopback bind) always pass.
 */
export const writeTokenAllowed = (token: string | undefined, req: IncomingMessage): { ok: true } | { ok: false; error: string } => {
  if (token === undefined || READ_METHODS.has((req.method ?? "GET").toUpperCase())) return { ok: true };
  const header = req.headers[WRITE_TOKEN_HEADER];
  const presented = typeof header === "string" ? [header] : cookieValues(req.headers.cookie, writeTokenCookieName(req.socket?.localPort));
  if (presented.some((candidate) => sameToken(token, candidate))) return { ok: true };
  return { ok: false, error: `Write access needs the dashboard token: open the dashboard once with ?${WRITE_TOKEN_PARAM}=<token> (printed at start-up)` };
};
