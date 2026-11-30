/**
 * The fleet authority: every read and action is a `loop-entry.mjs` child process (the only place that
 * speaks to the coordination service). The reviewer credential reaches only the approve child, through
 * its environment: never argv, never logged.
 */
import { COMMAND_TIMEOUT_MS, ENV, LOOP_ACTION, LOOP_MODE, STATE_SCHEMA_VERSION } from "../model.js";
import type { TaskState, WorkflowState } from "../model.js";
import { AUTHORITY_DISPLAY, type FleetGate, type GatePayload, type ResolvedAuthority } from "./authority.js";
import { runNode } from "./daemon.js";
import { localLoopOperations } from "./authority-local.js";
import { loopArgs } from "./options.js";

/** How stale a fleet read on the live-update path may be. Mutations always read fresh. */
export const LIVE_FLEET_MAX_AGE_MS = 1000;
/** Timeout of one fleet read spawned through the loop entry. */
const FLEET_READ_TIMEOUT_MS = 15000;

/* Fleet reads spawn `loop-entry.mjs`; live polling (every ~1.5s per open tab)
 * shares one in-flight or recent result per key instead of spawning per request. */
const fleetReads = new Map<string, { at: number; value: Promise<unknown> }>();
const sharedFleetRead = <T>(key: string, maxAgeMs: number, read: () => Promise<T>): Promise<T> => {
  if (maxAgeMs <= 0) return read();
  const now = Date.now();
  const cached = fleetReads.get(key);
  if (cached && now - cached.at < maxAgeMs) return cached.value as Promise<T>;
  const value = read();
  fleetReads.set(key, { at: now, value });
  value.catch(() => { if (fleetReads.get(key)?.value === value) fleetReads.delete(key); });
  return value;
};

/** Builds the authority over the project at `root`; `reviewerToken` enables `approve`. */
export const createFleetAuthority = (root: string, reviewerToken: string | undefined): ResolvedAuthority => {
  const readGate = (id: string, maxAgeMs: number): Promise<FleetGate> =>
    sharedFleetRead(`${root}\0gate\0${id}`, maxAgeMs, async () => {
      const output = await runNode(root, loopArgs(root, "gate", id), { timeout: FLEET_READ_TIMEOUT_MS });
      return JSON.parse(output) as FleetGate;
    });
  return {
    mode: LOOP_MODE.FLEET,
    label: LOOP_MODE.FLEET,
    ...AUTHORITY_DISPLAY[LOOP_MODE.FLEET],
    ...localLoopOperations(root),
    remote: true,
    liveMaxAgeMs: LIVE_FLEET_MAX_AGE_MS,
    canApprove: Boolean(reviewerToken),
    readState: (maxAgeMs = 0): Promise<WorkflowState> => sharedFleetRead(`${root}\0tasks`, maxAgeMs, async () => {
      const parsed = JSON.parse(await runNode(root, loopArgs(root, "tasks"), { timeout: FLEET_READ_TIMEOUT_MS })) as { tasks?: TaskState[] };
      if (!Array.isArray(parsed.tasks)) throw new Error("Fleet task list is unavailable");
      return { schemaVersion: STATE_SCHEMA_VERSION, tasks: Object.fromEntries(parsed.tasks.map((task) => [task.id, task])), archive: {} } as WorkflowState;
    }),
    readTask: (id: string, state: WorkflowState): TaskState | undefined => state.tasks[id],
    gate: async (task: TaskState, _state: WorkflowState, maxAgeMs: number): Promise<GatePayload> => {
      const gate = await readGate(task.id, maxAgeMs);
      return gate.snapshot ? { ok: true, gate: task.gate, snapshot: gate.snapshot } : { ok: false, error: "No current review snapshot for this gate yet" };
    },
    approve: async (taskId: string, _gate: string, source: string): Promise<unknown> =>
      JSON.parse(await runNode(root, loopArgs(root, "approve", taskId), {
        input: source,
        timeout: COMMAND_TIMEOUT_MS,
        env: { [ENV.AIDLC_FLEET_REVIEWER_TOKEN]: reviewerToken ?? "" },
      })) as unknown,
    feedback: async (taskId: string, reason: string, source: string): Promise<unknown> =>
      JSON.parse(await runNode(root, loopArgs(root, "feedback", taskId), {
        input: JSON.stringify({ reason, source }),
        timeout: COMMAND_TIMEOUT_MS,
      })) as unknown,
    resume: async (taskId: string): Promise<unknown> =>
      JSON.parse(await runNode(root, loopArgs(root, LOOP_ACTION.RESUME_TASK, taskId), { timeout: COMMAND_TIMEOUT_MS })) as unknown,
    integrationCommit: async (taskId: string): Promise<unknown> => (await readGate(taskId, 0)).snapshot?.integrationCommit,
  };
};
