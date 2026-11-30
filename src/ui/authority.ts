/**
 * The dashboard's view of "who owns the canonical lifecycle state": one small interface with a local
 * and a fleet implementation (see ./authority-local.ts, ./authority-fleet.ts), chosen once in
 * ./authority-factory.ts. Callers use these operations and never compare the authority mode.
 */
import { LOOP_MODE, type TaskState, type WorkflowState } from "../model.js";
import type { DaemonError, DaemonStatus } from "./daemon-health.js";

export type UiAuthorityMode = typeof LOOP_MODE.LOCAL | typeof LOOP_MODE.FLEET;

/** Header badge of each authority mode: where the canonical state lives, and the badge colour (Bulma class). */
export const AUTHORITY_DISPLAY: Readonly<Record<UiAuthorityMode, { description: string; tone: string }>> = {
  [LOOP_MODE.LOCAL]: { description: "Canonical state lives in this checkout", tone: "is-ghost" },
  [LOOP_MODE.FLEET]: { description: "Canonical state lives in the coordination service", tone: "is-link" },
};

/** The current review snapshot the coordination service holds for a gate. */
export interface ReviewSnapshot {
  id?: string;
  reviewText?: string;
  integrationCommit?: string | null;
}

/** The raw answer of the fleet `gate` read. */
export interface FleetGate {
  ok?: boolean;
  gate?: string;
  status?: string;
  checkpoint?: { snapshotId?: string; status?: string } | null;
  snapshot?: ReviewSnapshot | null;
}

/** What the gate panel can show for a task waiting at a gate: a structured view, a snapshot, or why neither exists. */
export interface GatePayload {
  ok: boolean;
  error?: string;
  gate?: string;
  view?: unknown;
  snapshot?: ReviewSnapshot | null;
}

/** The loop daemon next to this dashboard (the daemon always runs on this machine, in every authority mode). */
export interface UiDaemon {
  /** Running or stopped, from the singleton lock. */
  status(): DaemonStatus;
  /** Unresolved daemon errors from the event-log tail. */
  health(): DaemonError[];
  /** Starts the daemon unless a live one already holds the lock. */
  ensure(): { pid: number | null; started: boolean };
}

/** The members every authority the dashboard uses has; `authorityOf` fills in the ones an implementation leaves out. */
export type ResolvedAuthority = UiAuthority & Required<Pick<UiAuthority, "label" | "description" | "tone" | "daemon" | "intake" | "loopStatus">>;

/** The operations the dashboard performs against the loop's canonical state. */
export interface UiAuthority {
  /** Which authority this is; used only for display. */
  readonly mode: UiAuthorityMode;
  /** Display name of the authority in the header badge. */
  readonly label?: string;
  /** Tooltip of the header badge: where the canonical state lives. */
  readonly description?: string;
  /** Bulma colour class of the header badge. */
  readonly tone?: string;
  /** The loop daemon this dashboard shows and starts. */
  readonly daemon?: UiDaemon;
  /** The canonical state lives outside this checkout (reads go through a service). */
  readonly remote: boolean;
  /** How stale a read on the live-update path may be, in milliseconds (0: always fresh). */
  readonly liveMaxAgeMs: number;
  /** This dashboard holds the credential needed to approve a gate. */
  readonly canApprove: boolean;
  /** Reads the workflow state; `maxAgeMs` lets live polling share one recent read. */
  readState(maxAgeMs?: number): Promise<WorkflowState>;
  /** One task of a state read by `readState`. */
  readTask(id: string, state: WorkflowState): TaskState | undefined;
  /** The gate payload of a task known to wait at a human gate. May throw (failing structural checks, unreachable service). */
  gate(task: TaskState, state: WorkflowState, maxAgeMs: number): Promise<GatePayload>;
  /** Approves the gate `gate` of the task. */
  approve(taskId: string, gate: string, source: string): Promise<unknown>;
  /** Records human feedback; the task stays at its gate. */
  feedback(taskId: string, reason: string, source: string): Promise<unknown>;
  /** Resumes a paused task. */
  resume(taskId: string): Promise<unknown>;
  /** Creates a task from a requirement (the loop derives its id and title unless `title` is given). */
  intake?(requirement: string, title?: string): Promise<{ taskId: string; title: string }>;
  /** The loop status of a task. */
  loopStatus?(taskId: string): Promise<unknown>;
  /**
   * Optional capability: the integration commit recorded in the current review snapshot (the code
   * changes source of an authority that reviews a remote snapshot). Throws when the snapshot is unavailable.
   */
  integrationCommit?(taskId: string): Promise<unknown>;
}
