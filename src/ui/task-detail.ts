/**
 * Loads everything the task detail body shows (gate diagnostics, artifact contents, worker containers)
 * into one plain data object; no HTML is produced here (see ./views/task.ts and ./views/task-panels.ts).
 */
import { ARTIFACTS, EVIDENCE_KIND, EVIDENCE_RESULT, type TaskState, type WorkflowState } from "../model.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { taskContainers, type ContainerEntry } from "./containers.js";
import { authorityOf } from "./authority-factory.js";
import { artifactPayload, pendingFeedback, readUiTask, taskGatePayload, type FleetGate } from "./data.js";
import { gateLabel } from "./gate-info.js";
import { HTTP_STATUS } from "./http.js";
import { markdownToHtml } from "./markdown.js";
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

/** Entries each artifact memo keeps between polls; the least recently used entry goes first. */
export const ARTIFACT_MEMO_MAX_ENTRIES = 64;
const KEY_SEPARATOR = "\0";

/** A Map that holds at most ARTIFACT_MEMO_MAX_ENTRIES, evicting the least recently used. */
const createMemo = <V>(): { get: (key: string) => V | undefined; set: (key: string, value: V) => void } => {
  const entries = new Map<string, V>();
  return {
    get: (key) => {
      const value = entries.get(key);
      if (value !== undefined) { entries.delete(key); entries.set(key, value); }
      return value;
    },
    set: (key, value) => {
      entries.delete(key);
      entries.set(key, value);
      while (entries.size > ARTIFACT_MEMO_MAX_ENTRIES) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
  };
};

/** File content by (root, path, mtime, size): an unchanged file is not read again. */
const contentMemo = createMemo<string>();
/** Rendered HTML by path, valid while the content is the one rendered. */
const htmlMemo = createMemo<{ content: string; html: string }>();
let artifactRenders = 0;
/** Markdown renders performed so far (a memo hit does not count); for tests. */
export const artifactRenderCount = (): number => artifactRenders;

/** The artifact's content rendered to HTML; rendered once while its path and content stay the same. */
export const artifactHtml = (artifact: ArtifactDetail): string => {
  const content = artifact.content ?? "";
  const known = htmlMemo.get(artifact.path);
  if (known && known.content === content) return known.html;
  artifactRenders += 1;
  const html = markdownToHtml(content);
  htmlMemo.set(artifact.path, { content, html });
  return html;
};

/**
 * Memo key of a recorded artifact file: its root, task, path, mtime and size; undefined when it is not a regular file.
 * The task is part of the key because a path is only valid for the task that owns it, and `lstat` keeps a symlink from
 * ever matching an entry (the read itself refuses symlinks, see `artifactPayload`).
 */
const artifactStamp = (root: string, taskId: string, path: string): string | undefined => {
  try {
    const stat = lstatSync(join(root, path));
    return stat.isFile() ? [root, taskId, path, stat.mtimeMs, stat.size].join(KEY_SEPARATOR) : undefined;
  } catch { return undefined; }
};

/** Reads each recorded artifact; an unchanged file (same mtime and size) is served from the memo without a read. */
const loadArtifacts = (options: UiOptions, task: TaskState): ArtifactDetail[] => {
  const details: ArtifactDetail[] = [];
  for (const name of ARTIFACTS) {
    const path = task.artifacts?.[name];
    if (!path) continue;
    const stamp = artifactStamp(options.root, task.id, path);
    const known = stamp === undefined ? undefined : contentMemo.get(stamp);
    if (known !== undefined) { details.push({ name, path, content: known }); continue; }
    const payload = artifactPayload(options.root, task.id, name, task);
    if (payload.ok && payload.content !== undefined) {
      if (stamp !== undefined) contentMemo.set(stamp, payload.content);
      details.push({ name, path, content: payload.content });
    } else details.push({ name, path, error: payload.error ?? "unavailable" });
  }
  return details;
};


/** Worker containers (full page only): the task's runtime record; `docker ps` only refines `running`. */
const loadContainers = async (options: UiOptions, id: string, state: WorkflowState): Promise<ContainersDetail> => {
  const containers = await taskContainers(options, id, state);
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
  const containers = fragment ? undefined : await loadContainers(options, id, state);
  return { task, fragment, fleet, approvalUnavailable: !authority.canApprove, waiting, pending, gate, artifacts, containers };
};

/* ---------------------------------------------------------------------------
 * Timeline: task creation, evidence records and worker container turns in time order
 * ------------------------------------------------------------------------- */

export const TIMELINE_KIND = Object.freeze({
  CREATED: "created",
  GATE_APPROVED: "gate-approved",
  GATE_FEEDBACK: "gate-feedback",
  PLAN_REOPENED: "plan-reopened",
  VERIFICATION: "verification",
  CODE_REVIEW: "code-review",
  INTEGRATED: "item-integrated",
  PAUSED: "paused",
  NOTE: "note",
  WORKER_TURN: "worker-turn",
} as const);
export type TimelineKind = (typeof TIMELINE_KIND)[keyof typeof TIMELINE_KIND];

/** One moment of the task story. `elapsedMs` is the time since the previous entry (absent for the first or an undated one). */
export interface TimelineEntry {
  kind: TimelineKind;
  label: string;
  description: string;
  /** The recorded timestamp as stored (possibly invalid); undated entries sort last. */
  at: string;
  /** Evidence result or worker outcome pill; undefined when there is none. */
  result?: string;
  elapsedMs?: number;
}

const FEEDBACK_PREFIX = "Cancelled gate wait at ";
const PAUSE_PREFIX = "Paused while active: ";
const REOPEN_PREFIX = "Reopened G1: ";
const INTEGRATION_PREFIX = "Git integration ";
const GATE_END_MARK = ": ";

type EvidenceRecord = TaskState["evidence"][number];
type Classified = Pick<TimelineEntry, "kind" | "label" | "description" | "result">;

const textOf = (value: unknown): string => typeof value === "string" ? value : "";
const afterPrefix = (text: string, prefix: string): string | undefined => text.startsWith(prefix) ? text.slice(prefix.length) : undefined;

const feedbackEntry = (rest: string): Classified => {
  const end = rest.indexOf(GATE_END_MARK);
  const gate = end < 0 ? rest : rest.slice(0, end);
  return { kind: TIMELINE_KIND.GATE_FEEDBACK, label: `Feedback at ${gateLabel(gate)}`, description: end < 0 ? "" : rest.slice(end + GATE_END_MARK.length) };
};

const diagnosticEntry = (entry: EvidenceRecord): Classified => {
  const detail = textOf(entry.detail);
  const source = textOf(entry.source);
  const feedback = afterPrefix(detail, FEEDBACK_PREFIX);
  if (feedback !== undefined) return feedbackEntry(feedback);
  const paused = afterPrefix(detail, PAUSE_PREFIX);
  if (paused !== undefined) return { kind: TIMELINE_KIND.PAUSED, label: "Paused", description: paused };
  if (source.startsWith(INTEGRATION_PREFIX) || detail.startsWith(INTEGRATION_PREFIX)) {
    return { kind: TIMELINE_KIND.INTEGRATED, label: "Item integrated", description: detail || source, result: entry.result };
  }
  return { kind: TIMELINE_KIND.NOTE, label: "Diagnostic", description: detail || source, result: entry.result };
};

const approvalEntry = (entry: EvidenceRecord): Classified => {
  const detail = textOf(entry.detail);
  const gate = gateLabel(textOf(entry.gate));
  const reopened = afterPrefix(detail, REOPEN_PREFIX);
  if (reopened !== undefined) return { kind: TIMELINE_KIND.PLAN_REOPENED, label: "Plan reopened", description: reopened };
  if (entry.result === EVIDENCE_RESULT.PASS) return { kind: TIMELINE_KIND.GATE_APPROVED, label: `${gate} approved`, description: detail, result: entry.result };
  return { kind: TIMELINE_KIND.NOTE, label: `${gate} not approved`, description: detail || textOf(entry.source), result: entry.result };
};

const classifyEvidence = (entry: EvidenceRecord): Classified => {
  if (entry.kind === EVIDENCE_KIND.APPROVAL) return approvalEntry(entry);
  if (entry.kind === EVIDENCE_KIND.DIAGNOSTIC) return diagnosticEntry(entry);
  const detail = [textOf(entry.area), textOf(entry.detail) || textOf(entry.source)].filter(Boolean).join(" · ");
  if (entry.kind === EVIDENCE_KIND.REVIEW) return { kind: TIMELINE_KIND.CODE_REVIEW, label: "Review", description: detail, result: entry.result };
  return { kind: TIMELINE_KIND.VERIFICATION, label: `Verification (${textOf(entry.kind)})`, description: detail, result: entry.result };
};

const containerDescription = (entry: ContainerEntry, ended: string): string => [
  entry.itemId, entry.agent, entry.mode, entry.turn === undefined ? "" : `turn ${entry.turn}`, ended,
].filter((part) => typeof part === "string" && part !== "").join(" · ");

const containerEntry = (entry: ContainerEntry): TimelineEntry => {
  const exit = entry.exitCode === undefined || entry.exitCode === null ? "" : `exit ${entry.exitCode}`;
  const ended = entry.endedAt ? exit || "ended" : entry.running ? "running" : "";
  return { kind: TIMELINE_KIND.WORKER_TURN, label: "Worker turn", description: containerDescription(entry, ended), at: textOf(entry.startedAt) };
};

const timeOf = (at: string): number => Date.parse(at);

/**
 * Builds the timeline: task creation, each evidence record and each worker container turn,
 * ascending by time (stable on ties; undated entries last, without an elapsed time).
 * Pure and total: odd data never throws.
 */
export const buildTimeline = (task: Pick<TaskState, "createdAt" | "evidence">, containers: readonly ContainerEntry[] = []): TimelineEntry[] => {
  const entries: TimelineEntry[] = [{ kind: TIMELINE_KIND.CREATED, label: "Task created", description: "", at: textOf(task.createdAt) }];
  for (const entry of Array.isArray(task.evidence) ? task.evidence : []) {
    if (entry && typeof entry === "object") entries.push({ ...classifyEvidence(entry), at: textOf(entry.recordedAt) });
  }
  for (const entry of containers) entries.push(containerEntry(entry));
  const dated = (item: { entry: TimelineEntry }): boolean => !Number.isNaN(timeOf(item.entry.at));
  const indexed = entries.map((entry, index) => ({ entry, index }));
  const sorted = [...indexed.filter(dated).sort((a, b) => timeOf(a.entry.at) - timeOf(b.entry.at) || a.index - b.index), ...indexed.filter((item) => !dated(item))];
  return sorted.map(({ entry }, position) => {
    const previous = sorted[position - 1]?.entry;
    const known = previous !== undefined && !Number.isNaN(timeOf(previous.at)) && !Number.isNaN(timeOf(entry.at));
    return known ? { ...entry, elapsedMs: timeOf(entry.at) - timeOf(previous.at) } : entry;
  });
};
