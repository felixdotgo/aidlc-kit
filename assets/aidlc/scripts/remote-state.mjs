#!/usr/bin/env node
// Fleet lead lifecycle entry point. It never reads or writes local lifecycle JSON.
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { createRemoteReviewerClient, createRemoteStateClient, featureConfig, remoteConfig, reviewerConfig } from "./lib/remote-state-client.mjs";
import { compileContext } from "./lib/context-runtime.mjs";
import { ARG_POLICY, EXIT_CODE, FAIL_FORMAT, fail, parseArguments } from "./lib/cli.mjs";
import { explainFleetConflict } from "./lib/loop-holder.mjs";
import { assertFeaturePrerequisites, checkGate, closeTask, createTask, handoffTask, ownEntry, recordLesson, recordNoLessons, recordTaskCommit, reopenTask, rewriteLocalCommandsInText, splitCsv, transitionTask, upsertFeatureMember } from "./lib/store.mjs";
import { createLifecycleStore } from "./lib/lifecycle-store.mjs";
import { remoteAction } from "./lib/lifecycle-store-remote.mjs";
import { assertNoSymlinkPath } from "./lib/fs-safe.mjs";
import { FEATURE_SCHEMA_VERSION } from "./lib/feature-store.mjs";
import { sharedHandlers } from "./lib/state-commands.mjs";
import { headCommit } from "./lib/repo-head.mjs";
import { CLI_ACTION, CLI_GROUP, CONTEXT_MODE, DEFAULT_LESSON_PROMOTION, DIAGNOSTIC_LEVEL, EVIDENCE_KIND, EVIDENCE_RESULT, FLEET_ERROR_CODE, GATE, LOOP_MODE, PHASE, REMOTE_LEASE_MS, TASK_COMMIT_FIELD, TASK_STATUS, TRANSITION_MODE, VERIFICATION_EVIDENCE_KINDS } from "./lib/constants/index.mjs";

const GIT_REMOTE_TIMEOUT_MS = 20000;
const GIT_MAX_BUFFER_BYTES = 65536;
const MAX_REVIEW_CHARS = 20000;
const MAX_UTF8_BYTES_PER_CHAR = 4;
const MAX_REVIEW_BYTES = MAX_REVIEW_CHARS * MAX_UTF8_BYTES_PER_CHAR;
const CHARS_PER_TOKEN = 4;
const DEFAULT_GIT_REMOTE = "origin";
const PARENT_SEGMENT = "..";
const MISSING_FILE_CODE = "ENOENT";
const REVIEW_TEXT_MESSAGE = `Review text must contain 1–${MAX_REVIEW_CHARS} characters`;
const FLEET_PHASE_WARNING = "Fleet lifecycle authority: use remote-state.mjs for task, evidence, decision, lesson, and gate commands. "
  + "Lead credentials cannot approve gates; only a reviewer using AIDLC_FLEET_REVIEWER_TOKEN may run gate approve after explicit user assent.\n\n";

/** Per-route option lists of the fleet lead CLI; `item` routes take a fourth positional id; `mutating` routes write canonical state. */
const routeSpec = (options, { mutating = true, item = false } = {}) => Object.freeze({ options: Object.freeze(options), mutating, item });
const ROUTES = Object.freeze({
  "task show": routeSpec([], { mutating: false }),
  "task next": routeSpec([], { mutating: false }),
  "task ready": routeSpec([], { mutating: false }),
  "gate check": routeSpec(["--gate"], { mutating: false }),
  "phase context": routeSpec(["--phase", "--mode", "--item"], { mutating: false }),
  "task create": routeSpec(["--title", "--type", "--language", "--risk", "--area", "--feature", "--base-commit", "--switch-from"]),
  "task status": routeSpec(["--status", "--mode", "--reason", "--source"]),
  "task item": routeSpec(["--status", "--label", "--depends-on", "--owns", "--requires"], { item: true }),
  "task transition": routeSpec(["--to", "--mode", "--reason", "--source", "--final-commit"]),
  "task handoff": routeSpec(["--kind", "--reason", "--source"]),
  "task close": routeSpec(["--reason", "--source"]),
  "task reopen": routeSpec(["--to", "--reason", "--source"]),
  "decision set": routeSpec(["--status", "--label", "--resolution"], { item: true }),
  "evidence add": routeSpec(["--kind", "--result", "--gate", "--area", "--source", "--detail"]),
  "lesson record": routeSpec(["--area", "--summary", "--prevention", "--example", "--promotion", "--source"], { item: true }),
  "lesson none": routeSpec(["--reason", "--source"]),
  "gate snapshot": routeSpec(["--gate", "--review-file"])
});
const FROZEN_OK_ROUTES = Object.freeze(["task handoff", "task close"]);

/** Wait for a read without letting its failure surface before earlier checks had a chance to throw their own error. */
const settle = async (read) => Promise.resolve().then(read).then((value) => ({ value }), (error) => ({ error }));
const unwrap = ({ value, error }) => {
  if (error) throw error;
  return value;
};

/** Read a `--review-file`: it must be a regular, symlink-free file below the project root, small enough, and is checked before reading. */
const readReviewFile = async (root, reviewFile) => {
  const path = resolve(reviewFile);
  const inside = relative(resolve(root), path);
  const refused = () => new Error(`--review-file must be a regular file inside the project: ${reviewFile}`);
  if (!inside || isAbsolute(inside) || inside.split(/[\\/]/)[0] === PARENT_SEGMENT) throw refused();
  assertNoSymlinkPath(root, inside, { message: refused().message });
  let info;
  try {
    info = await stat(path);
  } catch (error) {
    if (error?.code !== MISSING_FILE_CODE) throw error;
  }
  if (info && !info.isFile()) throw refused();
  if (info && info.size > MAX_REVIEW_BYTES) throw new Error(REVIEW_TEXT_MESSAGE);
  return readFile(path, "utf8");
};
const REVIEWER_ACTIONS = Object.freeze([CLI_ACTION.INBOX, CLI_ACTION.APPROVE]);
const FEATURE_ACTIONS = Object.freeze([CLI_ACTION.CREATE, CLI_ACTION.SHOW, CLI_ACTION.READY, CLI_ACTION.LINK]);
const LEASE_ACTIONS = Object.freeze([CLI_ACTION.CLAIM, CLI_ACTION.RELEASE]);

const parse = (argv) => {
  const { positionals, values } = parseArguments(argv, { policy: ARG_POLICY.LOOSE_INTERLEAVED });
  return { positionals, options: values, option: (name) => values.get(name) };
};

const required = (value, name) => { if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`); return value; };
const gateNames = new Set([GATE.G0_CONFIRM, GATE.G1_REVIEW, GATE.G2_CODEREVIEW]);
const now = () => new Date().toISOString();
const execFileAsync = promisify(execFile);
export const readIntegrationCommit = async ({ projectRoot, integrationBranch, gitRemote = DEFAULT_GIT_REMOTE }, run = execFileAsync) => {
  if (!projectRoot?.startsWith("/") || !integrationBranch || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(integrationBranch) || integrationBranch.includes("..") || integrationBranch.endsWith("/") || !gitRemote || gitRemote.startsWith("-")) throw new Error("Valid project root, integration branch, and Git remote are required for G2 approval");
  const ref = `refs/heads/${integrationBranch}`;
  let stdout;
  try { ({ stdout } = await run("git", ["ls-remote", "--exit-code", "--heads", gitRemote, ref], { cwd: projectRoot, timeout: GIT_REMOTE_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER_BYTES })); }
  catch (error) { throw new Error(`Cannot verify integration branch remote ref: ${error.message}`); }
  const rows = String(stdout).trim().split(/\r?\n/).filter(Boolean).map((line) => line.split("\t"));
  if (rows.length !== 1 || rows[0][1] !== ref || !/^[a-f0-9]{40}$/i.test(rows[0][0])) throw new Error("Integration branch remote ref is missing or ambiguous");
  return rows[0][0].toLowerCase();
};
export const runRemoteState = async (argv, client, root, git = {}) => {
  const { positionals: args, options, option } = parse(argv);
  const [group, action, id, extra] = args;
  const route = `${group ?? ""} ${action ?? ""}`;
  const spec = Object.hasOwn(ROUTES, route) ? ROUTES[route] : undefined;
  if (!spec) throw new Error(`Unsupported remote lifecycle command: ${route}. Gate approval is reviewer-only.`);
  required(id, "task id");
  for (const key of options.keys()) if (!spec.options.includes(key)) throw new Error(`Unsupported option for ${route}: ${key}`);
  if (extra && !spec.item) throw new Error(`Unexpected argument: ${extra}`);
  if (!extra && spec.item) throw new Error(`${route} requires an item/decision/lesson id`);

  const store = createLifecycleStore({ authority: LOOP_MODE.FLEET, client, root });
  const { state, revision } = await store.load();
  const previous = ownEntry(state.tasks, id);
  // --- Routes shared with the local CLI --------------------------------------
  const shared = sharedHandlers[route];
  if (shared) {
    const emit = (result, task, followUp) => ({ ok: true, result, ...(task ? { nextAction: followUp ?? store.nextAction(task) } : {}) });
    return shared({ root, store, args, id, option, now, emit });
  }
  // --- Read-only routes ------------------------------------------------------
  if (route === "task show") return { ok: true, result: previous ?? null };
  if (route === "phase context") {
    if (!previous) throw new Error(`Unknown task: ${id}`);
    const phase = option("--phase") ?? previous.phase;
    const packet = compileContext(root, previous, phase, { mode: option("--mode") ?? CONTEXT_MODE.STANDARD, itemId: option("--item") });
    const content = FLEET_PHASE_WARNING + rewriteLocalCommandsInText(packet.content);
    return { ok: true, result: { ...packet, content, chars: content.length, estimatedTokens: Math.ceil(content.length / CHARS_PER_TOKEN), canonicalRevision: revision } };
  }
  if (route === "gate check") {
    if (!previous) throw new Error(`Unknown task: ${id}`);
    const gate = option("--gate") ?? previous.gate;
    if (!gateNames.has(gate)) throw new Error("Gate must be G0_confirm, G1_review, or G2_codereview");
    const diagnostics = checkGate(root, state, id, gate);
    return { ok: !diagnostics.some((item) => item.level === DIAGNOSTIC_LEVEL.ERROR), result: { taskId: id, gate, diagnostics } };
  }
  if (route === "gate snapshot") {
    if (!previous) throw new Error(`Unknown task: ${id}`);
    const gate = required(option("--gate"), "--gate");
    if (!gateNames.has(gate) || previous.gate !== gate || previous.status !== TASK_STATUS.BLOCKED_ON_USER) throw new Error("Task is not waiting at the requested gate");
    const reviewFile = required(option("--review-file"), "--review-file");
    const reviewText = await readReviewFile(root, reviewFile);
    if (!reviewText.trim() || reviewText.length > MAX_REVIEW_CHARS) throw new Error(REVIEW_TEXT_MESSAGE);
    const readRemoteRef = git.readRemoteRef ?? readIntegrationCommit;
    const integrationCommit = gate === GATE.G2_CODEREVIEW
      ? await readRemoteRef({ projectRoot: root, integrationBranch: git.integrationBranch, gitRemote: git.gitRemote })
      : undefined;
    return { ok: true, result: await client.snapshot(revision, id, gate, reviewText, integrationCommit) };
  }

  // --- Mutating routes (per backend: their rules differ from the local CLI) ---
  let task;
  let acknowledged = [];
  if (route === "task create") {
    const title = required(option("--title"), "--title");
    const featureId = option("--feature");
    ({ task, acknowledged } = createTask(state, {
      id,
      title,
      type: option("--type"),
      language: option("--language"),
      risk: option("--risk"),
      areas: splitCsv(option("--area")),
      featureId,
      baseCommit: option("--base-commit") ?? headCommit(root),
      switchFrom: splitCsv(option("--switch-from"))
    }, now()));
    if (featureId) {
      const manifest = await client.featureGet(featureId);
      if (manifest?.feature && !manifest.feature.tasks.some((member) => member.id === id)) throw new Error(`Task ${id} is not declared in feature ${featureId}; run feature link first`);
    }
  } else {
    const working = store.beginUpdate(id, { allowFrozen: FROZEN_OK_ROUTES.includes(route) });
    const clone = working.state;
    task = working.task;
    if (route === "task handoff") {
      task = handoffTask(clone, id, required(option("--kind"), "--kind"), required(option("--reason"), "--reason"), required(option("--source"), "--source"));
    } else if (route === "task close") {
      task = closeTask(clone, id, required(option("--reason"), "--reason"), required(option("--source"), "--source"));
    } else if (route === "task reopen") {
      task = reopenTask(clone, id, required(option("--to"), "--to"), required(option("--reason"), "--reason"), required(option("--source"), "--source"));
    } else if (route === "task transition") {
      if (option("--mode") !== TRANSITION_MODE.AUDITED) throw new Error("Transition requires --mode audited");
      const reason = required(option("--reason"), "--reason"); const source = required(option("--source"), "--source");
      const target = required(option("--to"), "--to");
      if (target !== PHASE.DONE && option("--final-commit") !== undefined) throw new Error("--final-commit is only accepted with --to done");
      if (target === PHASE.DONE && task.featureId) assertFeaturePrerequisites(state, task, (await client.featureGet(task.featureId))?.feature);
      transitionTask(clone, id, target);
      task = ownEntry(clone.tasks, id);
      if (target === PHASE.DONE) { const finalCommit = option("--final-commit") ?? headCommit(root); if (finalCommit !== undefined) recordTaskCommit(task, TASK_COMMIT_FIELD.FINALCOMMIT, finalCommit); }
      task.evidence.push({ kind: EVIDENCE_KIND.DIAGNOSTIC, result: EVIDENCE_RESULT.PASS, source, detail: `Audited transition ${previous.phase} → ${target}: ${reason}`, recordedAt: now() });
    } else if (route === "lesson record") {
      recordLesson(task, { id: extra, areas: (option("--area") ?? task.areas.join(",")).split(",").map((entry) => entry.trim()).filter(Boolean), summary: option("--summary"), prevention: option("--prevention"), example: option("--example"), promotion: option("--promotion") ?? DEFAULT_LESSON_PROMOTION, source: required(option("--source"), "--source") });
    } else if (route === "lesson none") {
      recordNoLessons(task, required(option("--reason"), "--reason"), required(option("--source"), "--source"));
    }
  }
  const saved = await store.saveTasks([task, ...acknowledged], { touch: route !== "task create" });
  const output = saved.output();
  return { ok: true, result: output.result, nextAction: output.nextAction };
};

export const runRemoteReview = async (argv, client, git = {}) => {
  const { positionals: args, options, option } = parse(argv);
  const [group, action, taskId] = args;
  if (group !== CLI_GROUP.GATE || !REVIEWER_ACTIONS.includes(action)) throw new Error("Reviewer commands are gate inbox and gate approve");
  if (action === CLI_ACTION.INBOX) {
    if (taskId || options.size) throw new Error("gate inbox takes no arguments");
    return { ok: true, result: await client.inbox() };
  }
  required(taskId, "task id");
  if (args.length !== 3 || [...options.keys()].some((key) => !["--snapshot", "--source"].includes(key))) throw new Error("Usage: gate approve <task-id> --snapshot <id> --source <explicit user message>");
  const snapshotId = required(option("--snapshot"), "--snapshot");
  const source = required(option("--source"), "--source");
  const [currentRead, inboxRead] = await Promise.all([settle(() => client.get()), settle(() => client.inbox())]);
  const current = unwrap(currentRead);
  if (!Number.isSafeInteger(current?.revision) || !ownEntry(current.state?.tasks, taskId)) throw new Error("Task is absent from canonical remote state");
  const inbox = unwrap(inboxRead);
  if (!Array.isArray(inbox)) throw new Error("Remote gate inbox returned invalid data");
  const snapshot = inbox.find((entry) => entry.id === snapshotId && entry.taskId === taskId);
  if (!snapshot || ownEntry(current.state.tasks, taskId).gate !== snapshot.gate || ownEntry(current.state.tasks, taskId).status !== TASK_STATUS.BLOCKED_ON_USER) throw new Error("Gate snapshot is stale or does not match the waiting task");
  let integrationCommit;
  if (snapshot.gate === GATE.G2_CODEREVIEW) {
    if (!/^[a-f0-9]{40}$/i.test(snapshot.integrationCommit ?? "")) throw new Error("G2 snapshot has no valid integration commit");
    integrationCommit = await (git.readRemoteRef ?? readIntegrationCommit)({ projectRoot: git.projectRoot, integrationBranch: git.integrationBranch, gitRemote: git.gitRemote });
    if (integrationCommit !== snapshot.integrationCommit.toLowerCase()) throw new Error("Integration branch remote ref changed since G2 snapshot; review a fresh snapshot");
  }
  const saved = await client.approve(current.revision, taskId, snapshotId, source, integrationCommit);
  const task = ownEntry(saved?.state?.tasks, taskId);
  if (!Number.isSafeInteger(saved?.revision) || !task) throw new Error("Remote coordination did not confirm gate approval");
  return { ok: true, result: { task, revision: saved.revision }, nextAction: remoteAction(ownEntry(saved.nextActions, taskId)) };
};

export const runRemoteFeature = async (argv, client) => {
  const { positionals: args, options, option } = parse(argv);
  const [group, action, featureId, taskId] = args;
  if (group !== CLI_GROUP.FEATURE || !FEATURE_ACTIONS.includes(action)) throw new Error("Unsupported remote feature command");
  required(featureId, "feature id");
  if (taskId && action !== CLI_ACTION.LINK) throw new Error(`Unexpected task id for feature ${action}`);
  if (action === CLI_ACTION.LINK) required(taskId, "task id");
  const allowed = { create: ["--branch", "--tasks"], show: [], ready: [], link: ["--depends-on"] }[action];
  for (const key of options.keys()) if (!allowed.includes(key)) throw new Error(`Unsupported option: ${key}`);
  const writes = action === CLI_ACTION.CREATE || action === CLI_ACTION.LINK;
  const canonicalRead = writes ? settle(() => client.get()) : undefined;
  const current = await client.featureGet(featureId);
  if (!Number.isSafeInteger(current?.revision)) throw new Error("Remote feature service returned invalid revision");
  const feature = current.feature;
  if (action === CLI_ACTION.SHOW) return { ok: true, result: feature };
  if (action === CLI_ACTION.READY) {
    if (!feature) throw new Error(`Unknown feature: ${featureId}`);
    const ready = await client.featureReady(featureId);
    if (!Number.isSafeInteger(ready?.stateRevision) || !Array.isArray(ready.items)) throw new Error("Remote feature readiness unavailable");
    return { ok: true, result: { feature, ...ready } };
  }
  let next;
  if (action === CLI_ACTION.CREATE) {
    if (feature) throw new Error(`Feature already exists: ${featureId}`);
    const tasks = required(option("--tasks"), "--tasks").split(",").map((entry) => entry.trim()).filter(Boolean);
    if (!tasks.length || new Set(tasks).size !== tasks.length) throw new Error("Feature requires unique initial tasks");
    const canonical = unwrap(await canonicalRead);
    if (!canonical?.state?.tasks) throw new Error("Remote lifecycle state unavailable");
    for (const id of tasks) if (ownEntry(canonical.state.tasks, id)?.featureId !== featureId) throw new Error(`Create canonical task ${id} with --feature ${featureId} before feature create`);
    next = { schemaVersion: FEATURE_SCHEMA_VERSION, id: featureId, integrationBranch: required(option("--branch"), "--branch"), tasks: tasks.map((id) => ({ id, dependsOn: [] })) };
  } else {
    if (!feature) throw new Error(`Unknown feature: ${featureId}`);
    const canonical = unwrap(await canonicalRead);
    if (!canonical?.state?.tasks) throw new Error("Remote lifecycle state unavailable");
    if (ownEntry(canonical.state.tasks, taskId) && ownEntry(canonical.state.tasks, taskId).featureId !== featureId) throw new Error(`Declare feature membership before task creation: ${taskId}`);
    next = structuredClone(feature);
    const dependsOn = splitCsv(option("--depends-on")) ?? [];
    upsertFeatureMember(next, taskId, dependsOn);
  }
  const saved = await client.featureApply(current.revision, next);
  const canonical = ownEntry(saved?.fleet?.features, featureId);
  if (!canonical) throw new Error("Remote feature service did not confirm manifest mutation");
  return { ok: true, result: { feature: canonical, revision: saved.revision } };
};

export const runRemoteLease = async (argv, client) => {
  const { positionals: args, options, option } = parse(argv);
  const [group, action, taskId] = args;
  if (group !== CLI_GROUP.RUN || !LEASE_ACTIONS.includes(action) || args.length !== 3) throw new Error("Usage: run claim <task-id> [--lease-ms <ms>] | run release <task-id> --epoch <n>");
  required(taskId, "task id");
  const allowed = action === CLI_ACTION.CLAIM ? ["--lease-ms"] : ["--epoch"];
  for (const key of options.keys()) if (!allowed.includes(key)) throw new Error(`Unsupported option: ${key}`);
  const current = await client.fleetGet();
  if (!Number.isSafeInteger(current?.revision) || !current.fleet?.leads) throw new Error("Remote fleet state unavailable");
  if (action === CLI_ACTION.CLAIM) {
    const leaseMs = option("--lease-ms") === undefined ? REMOTE_LEASE_MS.DEFAULT : Number(option("--lease-ms"));
    if (!Number.isSafeInteger(leaseMs) || leaseMs < REMOTE_LEASE_MS.MIN || leaseMs > REMOTE_LEASE_MS.MAX) throw new Error("--lease-ms must be 60000..3600000");
    const saved = await client.runClaim(current.revision, taskId, leaseMs);
    const lease = ownEntry(saved?.fleet?.leads, taskId);
    if (!Number.isSafeInteger(lease?.epoch) || !lease.expiresAt) throw new Error("Remote fleet service did not confirm lead claim");
    return { ok: true, result: { taskId, epoch: lease.epoch, expiresAt: lease.expiresAt, fleetRevision: saved.revision } };
  }
  const epoch = Number(required(option("--epoch"), "--epoch"));
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error("--epoch must be a positive integer");
  const saved = await client.runRelease(current.revision, taskId, epoch);
  if (!Number.isSafeInteger(saved?.revision)) throw new Error("Remote fleet service did not confirm lead release");
  return { ok: true, result: { taskId, epoch, fleetRevision: saved.revision, released: true } };
};

const isEntry = process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url;
if (isEntry) {
  try {
    const argv = process.argv.slice(2);
    const isReview = argv[0] === CLI_GROUP.GATE && REVIEWER_ACTIONS.includes(argv[1]);
    const config = isReview ? reviewerConfig() : [CLI_GROUP.FEATURE, CLI_GROUP.RUN].includes(argv[0]) ? featureConfig() : remoteConfig();
    const result = isReview ? await runRemoteReview(argv, createRemoteReviewerClient(config), config) : argv[0] === CLI_GROUP.FEATURE ? await runRemoteFeature(argv, createRemoteStateClient(config)) : argv[0] === CLI_GROUP.RUN ? await runRemoteLease(argv, createRemoteStateClient(config)) : await runRemoteState(argv, createRemoteStateClient(config), config.projectRoot, config);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = EXIT_CODE.ERROR;
  } catch (error) {
    const message = error.code === FLEET_ERROR_CODE.FLEET_CONFLICT ? explainFleetConflict(error.message) : error.message;
    fail(error, { format: FAIL_FORMAT.JSON_STRING, message, extra: { code: error.code, currentRevision: error.current?.revision }, indent: 2 });
  }
}
