/**
 * Loads everything the task detail body shows (gate diagnostics, artifact contents, worker containers)
 * into one plain data object; no HTML is produced here (see ./views/task.ts and ./views/task-panels.ts).
 */
import { ARTIFACTS, type TaskState, type WorkflowState } from "../model.js";
import { taskContainers, type ContainerEntry } from "./containers.js";
import { authorityOf } from "./authority-factory.js";
import { artifactPayload, pendingFeedback, readUiTask, taskGatePayload, type FleetGate } from "./data.js";
import { HTTP_STATUS } from "./http.js";
import type { UiOptions } from "./options.js";
import { isWaitingAtGate } from "./task-state.js";

/** What the gate panel shows: the structured view, the fleet review snapshot, a notice, or the failing checks. */
export type GateDetail =
  | { kind: "none" }
  | { kind: "view"; view: unknown }
  | { kind: "snapshot"; snapshot: NonNullable<FleetGate["snapshot"]> }
  | { kind: "unavailable"; error?: string }
  | { kind: "failing"; problems: string[] };

/** One recorded artifact: its content, or why it cannot be shown. */
export interface ArtifactDetail {
  name: string;
  path: string;
  content?: string;
  error?: string;
}

/** The task's recorded worker containers and whether `docker ps` answered. */
export interface ContainersDetail {
  entries: ContainerEntry[];
  docker: "ok" | "unavailable";
}

export interface FeedbackEntry {
  gate: string;
  text: string;
  recordedAt: string;
}

/** Everything the detail body renders, resolved up front so the panel functions stay pure. */
export interface TaskDetailModel {
  task: TaskState;
  /** The side-panel fragment (read-only, no containers or action panels) rather than the full page. */
  fragment: boolean;
  /** The dashboard reads the fleet authority. */
  fleet: boolean;
  /** Fleet mode without a reviewer credential: approval is not offered. */
  approvalUnavailable: boolean;
  waiting: boolean;
  pending: FeedbackEntry[];
  gate: GateDetail;
  artifacts: ArtifactDetail[];
  /** Undefined for the fragment, which has no containers panel. */
  containers: ContainersDetail | undefined;
}

/** A gate whose structural checks now fail makes `gateView` throw; the model carries the diagnostics instead of a 500. */
const loadGateDetail = async (options: UiOptions, state: WorkflowState, task: TaskState, fleet: boolean, maxAgeMs: number): Promise<GateDetail> => {
  try {
    const gate = await taskGatePayload(options, task.id, state, maxAgeMs);
    if (gate.ok && gate.view) return { kind: "view", view: gate.view };
    if (gate.ok && gate.snapshot) return { kind: "snapshot", snapshot: gate.snapshot };
    if (fleet) return { kind: "unavailable", ...(gate.error === undefined ? {} : { error: gate.error }) };
    return { kind: "none" };
  } catch (error) {
    const problems = (error instanceof Error ? error.message : String(error)).split("; ").filter(Boolean);
    return { kind: "failing", problems };
  }
};

const loadArtifacts = (options: UiOptions, task: TaskState): ArtifactDetail[] => {
  const details: ArtifactDetail[] = [];
  for (const name of ARTIFACTS) {
    const path = task.artifacts?.[name];
    if (!path) continue;
    const payload = artifactPayload(options.root, task.id, name, task);
    if (payload.ok && payload.content !== undefined) details.push({ name, path, content: payload.content });
    else details.push({ name, path, error: payload.error ?? "unavailable" });
  }
  return details;
};

/** Worker containers (full page only): the task's runtime record; `docker ps` only refines `running`. */
const loadContainers = async (options: UiOptions, id: string): Promise<ContainersDetail> => {
  const containers = await taskContainers(options, id);
  if (containers.status === HTTP_STATUS.OK) return { entries: containers.payload.containers, docker: containers.payload.docker };
  return { entries: [], docker: "unavailable" };
};

/**
 * Reads the task and everything its detail body shows. Undefined when the task does not exist.
 * `maxAgeMs` is how stale a fleet read may be (live polling shares one read between tabs).
 */
export const loadTaskDetail = async (
  options: UiOptions,
  state: WorkflowState,
  id: string,
  fragment: boolean,
  maxAgeMs = 0,
): Promise<TaskDetailModel | undefined> => {
  const task = readUiTask(options, id, state);
  const authority = authorityOf(options);
  const fleet = authority.remote;
  if (!task) return undefined;
  const waiting = isWaitingAtGate(task);
  const gate: GateDetail = waiting ? await loadGateDetail(options, state, task, fleet, maxAgeMs) : { kind: "none" };
  const pending = pendingFeedback(task);
  const artifacts = loadArtifacts(options, task);
  const containers = fragment ? undefined : await loadContainers(options, id);
  return { task, fragment, fleet, approvalUnavailable: !authority.canApprove, waiting, pending, gate, artifacts, containers };
};
