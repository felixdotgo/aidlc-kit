/** Request parsing shared by the route handlers: POST fields and the optional query parameters. */
import type { IncomingMessage } from "node:http";
import { readBody, readFields } from "./http.js";

/** Body cap for routes whose field is itself capped at 8192 bytes: JSON escaping can
 * double it (every newline is two bytes), so the envelope gets room to spare. */
export const TEXT_BODY_LIMIT = 64 * 1024;

/** A POST body's fields (JSON object or form-encoded, 8 KiB cap unless `limit` is given). */
export const fieldsOf = async (req: IncomingMessage, limit?: number): Promise<Record<string, string>> =>
  readFields(await readBody(req, limit), req.headers["content-type"]);

/** The optional `?item=` selector (empty means the whole task). */
export const itemParam = (url: URL): string | null => url.searchParams.get("item") || null;

/** The optional `?tail=<bytes>` of a log request: absent means the default; anything but digits is rejected downstream (NaN). */
export const tailParam = (url: URL): number | undefined => {
  const raw = url.searchParams.get("tail");
  if (raw === null || raw === "") return undefined;
  return /^\d{1,12}$/.test(raw) ? Number(raw) : Number.NaN;
};
