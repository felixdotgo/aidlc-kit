import { createHash } from "node:crypto";

const SHA256 = "sha256";
const HEX = "hex";

/** Hex SHA-256 digest of a string or Buffer. */
export const sha256 = (data) => createHash(SHA256).update(data).digest(HEX);

/** Hex SHA-256 digest of `JSON.stringify(value)` (key order is the insertion order; it is not canonicalised). */
export const digestJson = (value) => sha256(JSON.stringify(value));

/**
 * Sleep `ms`. Resolves early (never rejects) once any given signal aborts, and at once when one is already aborted.
 * Falsy signals are ignored.
 */
export const sleep = (ms, ...signals) => new Promise((resolve) => {
  const live = signals.filter(Boolean);
  if (live.some((signal) => signal.aborted)) {
    resolve();
    return;
  }
  const done = () => {
    clearTimeout(timer);
    for (const signal of live) signal.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  for (const signal of live) signal.addEventListener("abort", done, { once: true });
});
