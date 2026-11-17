/**
 * Graceful shutdown of the HTTP service: stop accepting connections, let in-flight requests finish, close the repositories,
 * with a forced-exit timer; a second signal exits immediately.
 */

/** Longest a graceful shutdown may take before the process is terminated. */
export const SHUTDOWN_TIMEOUT_MS = 10000;
/** Exit code after a forced or interrupted shutdown. */
export const SHUTDOWN_FAILURE_EXIT_CODE = 1;
const IDLE_SWEEP_INTERVAL_MS = 100;

/** Resolve once the listener has no open connections; idle keep-alive connections are closed so they cannot delay it. */
export const closeListener = (listener) =>
  new Promise((resolve, reject) => {
    const sweep = setInterval(() => listener.closeIdleConnections?.(), IDLE_SWEEP_INTERVAL_MS);
    sweep.unref();
    listener.close((error) => {
      clearInterval(sweep);
      if (error) reject(error);
      else resolve();
    });
    listener.closeIdleConnections?.();
  });

/**
 * Build the signal handler. `releasers` run first, before draining, to end long-held requests (pending workspace_wait calls);
 * `closers` are async functions run in order after the listener has drained.
 * `exit(code)` terminates the process; `log(entry)` writes one structured line; `setTimer`/`clearTimer` default to the global timers.
 */
export const createShutdownHandler = ({
  listener,
  releasers = [],
  closers,
  exit,
  log,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) => {
  let started = false;
  return async (signal) => {
    if (started) {
      log({ event: "shutdown_forced", signal });
      exit(SHUTDOWN_FAILURE_EXIT_CODE);
      return;
    }
    started = true;
    log({ event: "shutdown_started", signal });
    const timer = setTimer(() => {
      log({ event: "shutdown_timeout", timeoutMs });
      exit(SHUTDOWN_FAILURE_EXIT_CODE);
    }, timeoutMs);
    try {
      for (const release of releasers) release();
      await closeListener(listener);
      for (const close of closers) await close();
      clearTimer(timer);
      log({ event: "shutdown_complete" });
      exit(0);
    } catch (error) {
      clearTimer(timer);
      log({ event: "shutdown_failed", message: error instanceof Error ? error.message : String(error) });
      exit(SHUTDOWN_FAILURE_EXIT_CODE);
    }
  };
};
