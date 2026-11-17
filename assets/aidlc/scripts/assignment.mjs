#!/usr/bin/env node
import { resolve } from "node:path";
import { claimLocalAssignment, heartbeatLocalAssignment, reconcileLocalAssignments, releaseLocalAssignment, reportLocalAssignment, showLocalAssignments } from "./lib/assignment-store.mjs";
import { migrateTaskRuntimeBeforeRead } from "./lib/task-runtime-migrate.mjs";
import { requireLocalAuthority } from "./lib/authority.mjs";
import { ARG_POLICY, FAIL_FORMAT, fail, parseArguments } from "./lib/cli.mjs";
import { ASSIGNMENT_COMMAND, CLAIM_LEASE_MS } from "./lib/constants/index.mjs";

const ASSIGNMENT_OPTIONS = ["--root", "--worker", "--paths", "--lease-ms", "--base-commit", "--branch", "--session-id", "--checkpoint", "--commit", "--changed-paths"];

try {
  requireLocalAuthority();
  const parsed = parseArguments(process.argv.slice(2), { valueOptions: ASSIGNMENT_OPTIONS, policy: ARG_POLICY.LEADING_POSITIONALS });
  const [command, taskId, assignmentOrItem] = parsed.positionals;
  const options = parsed.values;
  const root = resolve(options.get("--root") ?? process.cwd());
  const number = (name, fallback) => options.has(name) ? Number(options.get(name)) : fallback;
  let result;
  if (command === ASSIGNMENT_COMMAND.SHOW && taskId && !assignmentOrItem) {
    migrateTaskRuntimeBeforeRead(root, taskId);
    result = showLocalAssignments(root, taskId);
  }
  else if (command === ASSIGNMENT_COMMAND.RECONCILE && taskId && !assignmentOrItem) result = reconcileLocalAssignments(root, taskId);
  else if (command === ASSIGNMENT_COMMAND.CLAIM && taskId && assignmentOrItem) result = claimLocalAssignment(root, {
    taskId, itemId: assignmentOrItem, workerId: options.get("--worker") ?? "", ownedPaths: (options.get("--paths") ?? "").split(","), leaseMs: number("--lease-ms", CLAIM_LEASE_MS.DEFAULT), baseCommit: options.get("--base-commit") ?? null, branch: options.get("--branch") ?? null, sessionId: options.get("--session-id") ?? null
  });
  else if (command === ASSIGNMENT_COMMAND.HEARTBEAT && taskId && assignmentOrItem) result = heartbeatLocalAssignment(root, taskId, assignmentOrItem, number("--lease-ms", CLAIM_LEASE_MS.DEFAULT), options.get("--session-id"));
  else if (command === ASSIGNMENT_COMMAND.REPORT && taskId && assignmentOrItem) result = reportLocalAssignment(root, taskId, assignmentOrItem, { checkpoint: options.get("--checkpoint") ?? null, commit: options.get("--commit") ?? null, changedPaths: options.has("--changed-paths") ? options.get("--changed-paths").split(",") : [] });
  else if (command === ASSIGNMENT_COMMAND.RELEASE && taskId && assignmentOrItem) result = releaseLocalAssignment(root, taskId, assignmentOrItem);
  else throw new Error("Usage: assignment.mjs show|reconcile <task-id> | claim <task-id> <item-id> --worker <id> --paths <comma-separated-paths> | heartbeat|report|release <task-id> <assignment-id>");
  console.log(JSON.stringify({ ok: true, result }, null, 2));
} catch (error) {
  fail(error, { format: FAIL_FORMAT.TEXT });
}
