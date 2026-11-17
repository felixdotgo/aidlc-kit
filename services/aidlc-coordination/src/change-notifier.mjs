/**
 * In-process change notifier behind workspace_wait: the write facades report each committed write per workspace and scope,
 * and a waiter resolves as soon as the revision of its scope moves past the revision it already saw.
 * Writes made by another service instance on the same database are caught by a periodic re-read of the revision.
 */
import { EventEmitter } from "node:events";
import { WORKSPACE_WAIT_MS } from "./constants/index.mjs";

const CLOSED_EVENT = Symbol("closed");
const KEY_SEPARATOR = "\u0000";

const changeKey = (scope, workspace) => `${scope}${KEY_SEPARATOR}${workspace}`;

/**
 * Create a notifier. `recheckMs` is the periodic re-read interval (WORKSPACE_WAIT_MS.RECHECK by default).
 * notify(scope, workspace) wakes the waiters of that workspace and scope; close() releases every pending waiter with `changed: false`.
 */
export const createChangeNotifier = ({ recheckMs = WORKSPACE_WAIT_MS.RECHECK } = {}) => {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  let closed = false;

  const notify = (scope, workspace) => emitter.emit(changeKey(scope, workspace));

  const close = () => {
    closed = true;
    emitter.emit(CLOSED_EVENT);
  };

  /**
   * Resolve `{ revision, changed }` once `readRevision()` exceeds `sinceRevision`, or after `waitMs` (then `changed: false`
   * with the current revision). A notifier close or an aborted `signal` resolves at once with the last revision read.
   */
  const waitForRevision = async ({ scope, workspace, sinceRevision, waitMs, readRevision, signal }) => {
    const first = await readRevision();
    if (first > sinceRevision || closed || signal?.aborted) return { revision: first, changed: first > sinceRevision };
    return new Promise((resolve, reject) => {
      const key = changeKey(scope, workspace);
      let latest = first;
      let settled = false;
      let reading = false;
      let rereadRequested = false;

      const cleanup = () => {
        settled = true;
        clearTimeout(deadline);
        clearInterval(recheck);
        emitter.off(key, check);
        emitter.off(CLOSED_EVENT, release);
        signal?.removeEventListener("abort", release);
      };
      const finish = (revision) => {
        if (settled) return;
        cleanup();
        resolve({ revision, changed: revision > sinceRevision });
      };
      const fail = (error) => {
        if (settled) return;
        cleanup();
        reject(error);
      };
      const release = () => finish(latest);
      /** Re-read the revision; overlapping triggers coalesce into one more read after the current one. */
      async function check() {
        if (settled) return;
        if (reading) {
          rereadRequested = true;
          return;
        }
        reading = true;
        try {
          do {
            rereadRequested = false;
            latest = await readRevision();
            if (latest > sinceRevision) return finish(latest);
          } while (rereadRequested && !settled);
        } catch (error) {
          fail(error);
        } finally {
          reading = false;
        }
      }
      const expire = async () => {
        try {
          finish(await readRevision());
        } catch (error) {
          fail(error);
        }
      };

      const deadline = setTimeout(expire, waitMs);
      const recheck = setInterval(check, recheckMs);
      deadline.unref();
      recheck.unref();
      emitter.on(key, check);
      emitter.once(CLOSED_EVENT, release);
      signal?.addEventListener("abort", release, { once: true });
    });
  };

  return { notify, close, waitForRevision };
};
