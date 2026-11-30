/**
 * Loop daemon status/health and the thin facades that spawn installed workflow scripts.
 * The implementation lives in `daemon-process.ts` (child runner), `daemon-health.ts`
 * (lock and event-log health) and `daemon-actions.ts` (start/stop and script facades).
 */
export { childError, runNode } from "./daemon-process.js";
export { daemonHealth, daemonStatus, pidAlive, type DaemonError, type DaemonStatus } from "./daemon-health.js";
export { activateTask, approveGate, ensureDaemon, feedbackGate, intakeTask, loopStatusJson, stopDaemon, type StopResult } from "./daemon-actions.js";
