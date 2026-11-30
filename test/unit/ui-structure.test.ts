import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { HANDOFF_KIND, LOOP_EVENT, LOOP_MODE, type TaskState, type WorkflowState } from "../../src/model.js";
import { AUTHORITY_DISPLAY, type UiAuthority } from "../../src/ui/authority.js";
import { authorityOf, createUiAuthority } from "../../src/ui/authority-factory.js";
import { clientConstantsScript } from "../../src/ui/client-constants.js";
import { daemonHealth, daemonHealthParseCount } from "../../src/ui/daemon-health.js";
import * as daemonFacade from "../../src/ui/daemon.js";
import { html, raw, SafeHtml } from "../../src/ui/html.js";
import { eventsLogPath } from "../../src/ui/options.js";
import { createUiHandler } from "../../src/ui/server.js";
import { LIVE_POLL, LOG_TAIL_KB, SETTING_KEY } from "../../src/ui/ui-constants.js";
import { SECURITY_HEADERS } from "../../src/ui/http.js";

const STAMP = "2026-01-01T00:00:00.000Z";

const makeTask = (id: string, overrides: Partial<TaskState> = {}): TaskState => ({
  id, title: `Task ${id}`, type: "infra", phase: "clarify", gate: "G0_confirm", status: "blocked_on_user", language: "en", risk: "normal",
  areas: ["root"], branch: "b", artifacts: {}, decisions: [], tasks: [], evidence: [],
  createdAt: STAMP, updatedAt: STAMP, ...overrides,
}) as TaskState;

/* ---------------------------------------------------------------------------
 * Authority registry
 * ------------------------------------------------------------------------- */

test("the authority registry builds the local and the fleet authority with display text and loop operations", () => {
  const local = createUiAuthority({ root: "/nonexistent-root", host: "127.0.0.1", port: 0, mode: LOOP_MODE.LOCAL });
  const fleet = createUiAuthority({ root: "/nonexistent-root", host: "127.0.0.1", port: 0, mode: LOOP_MODE.FLEET, reviewerToken: "t".repeat(32) });
  assert.equal(local.mode, LOOP_MODE.LOCAL);
  assert.equal(fleet.mode, LOOP_MODE.FLEET);
  assert.equal(local.remote, false);
  assert.equal(fleet.remote, true);
  assert.equal(fleet.canApprove, true);
  for (const [authority, mode] of [[local, LOOP_MODE.LOCAL], [fleet, LOOP_MODE.FLEET]] as const) {
    assert.equal(authority.label, mode);
    assert.equal(authority.description, AUTHORITY_DISPLAY[mode].description);
    assert.equal(authority.tone, AUTHORITY_DISPLAY[mode].tone);
    assert.equal(typeof authority.intake, "function");
    assert.equal(typeof authority.loopStatus, "function");
    assert.equal(typeof authority.daemon?.status, "function");
    assert.equal(typeof authority.daemon?.health, "function");
    assert.equal(typeof authority.daemon?.ensure, "function");
  }
  assert.notEqual(AUTHORITY_DISPLAY[LOOP_MODE.LOCAL].tone, AUTHORITY_DISPLAY[LOOP_MODE.FLEET].tone);
  assert.deepEqual(local.daemon?.status(), { running: false, pid: null, startedAt: null }, "no lock file: the daemon is stopped");
});

test("an unset or unknown mode falls back to the local authority, and a fleet without a credential cannot approve", () => {
  assert.equal(createUiAuthority({ root: "/nonexistent-root", host: "127.0.0.1", port: 0 }).mode, LOOP_MODE.LOCAL);
  assert.equal(createUiAuthority({ root: "/nonexistent-root", host: "127.0.0.1", port: 0, mode: "toString" as never }).mode, LOOP_MODE.LOCAL);
  assert.equal(createUiAuthority({ root: "/nonexistent-root", host: "127.0.0.1", port: 0, mode: LOOP_MODE.FLEET }).canApprove, false);
});

test("an authority that leaves out the display and loop members gets the local ones through authorityOf", () => {
  const bare: UiAuthority = {
    mode: LOOP_MODE.FLEET, remote: true, liveMaxAgeMs: 0, canApprove: false,
    readState: async () => ({ schemaVersion: 1, tasks: {}, archive: {} }) as unknown as WorkflowState,
    readTask: () => undefined, gate: async () => ({ ok: false }), approve: async () => ({}), feedback: async () => ({}), resume: async () => ({}),
  };
  const resolved = authorityOf({ root: "/nonexistent-root", host: "127.0.0.1", port: 0, authority: bare });
  assert.equal(resolved.label, LOOP_MODE.FLEET);
  assert.equal(resolved.tone, AUTHORITY_DISPLAY[LOOP_MODE.FLEET].tone);
  assert.equal(typeof resolved.intake, "function");
  assert.equal(resolved.mode, LOOP_MODE.FLEET);
});

test("the daemon module keeps exporting its whole public surface after the split", () => {
  for (const name of ["runNode", "childError", "daemonStatus", "daemonHealth", "pidAlive", "ensureDaemon", "stopDaemon", "intakeTask", "activateTask", "loopStatusJson", "approveGate", "feedbackGate"]) {
    assert.equal(typeof (daemonFacade as Record<string, unknown>)[name], "function", name);
  }
});

/* ---------------------------------------------------------------------------
 * Daemon health memo
 * ------------------------------------------------------------------------- */

test("daemon health parses an unchanged event log once and parses again when the log changes", () => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-health-"));
  try {
    const path = eventsLogPath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ type: LOOP_EVENT.DAEMON_TURN_ERROR, taskId: "task-a", message: "boom" })}\n`);
    const before = daemonHealthParseCount();
    const first = daemonHealth(root);
    assert.deepEqual(first, [{ taskId: "task-a", message: "boom" }]);
    assert.equal(daemonHealthParseCount(), before + 1);
    first[0]!.message = "mutated by a caller";
    assert.deepEqual(daemonHealth(root), [{ taskId: "task-a", message: "boom" }], "a caller cannot corrupt the memo");
    assert.equal(daemonHealthParseCount(), before + 1, "an unchanged log is not parsed again");
    appendFileSync(path, `${JSON.stringify({ type: LOOP_EVENT.DAEMON_TURN, taskId: "task-a" })}\n`);
    assert.deepEqual(daemonHealth(root), [], "the turn resolved the error");
    assert.equal(daemonHealthParseCount(), before + 2, "a changed log is parsed again");
    rmSync(path);
    assert.deepEqual(daemonHealth(root), [], "a missing log has no errors");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------------------
 * Client constants
 * ------------------------------------------------------------------------- */

const clientConstants = (): Record<string, any> => {
  const sandbox: { window: Record<string, any> } = { window: {} };
  vm.runInNewContext(clientConstantsScript(), sandbox);
  return sandbox.window["AIDLC"];
};

test("the generated client constants carry the poll intervals, log tail sizes and every setting key", () => {
  const constants = clientConstants();
  assert.deepEqual([...constants["LIVE_POLL"].CHOICES], [1500, 3000, 0]);
  assert.equal(constants["LIVE_POLL"].DEFAULT_MS, LIVE_POLL.DEFAULT_MS);
  assert.equal(constants["LIVE_POLL"].PAUSED_MS, LIVE_POLL.PAUSED_MS);
  assert.deepEqual([...constants["LOG_TAIL_KB"].CHOICES], [64, 256, 1024]);
  assert.equal(constants["LOG_TAIL_KB"].DEFAULT, LOG_TAIL_KB.DEFAULT);
  assert.deepEqual(Object.values(constants["SETTING_KEY"]).sort(), Object.values(SETTING_KEY).sort());
  assert.equal(Object.keys(SETTING_KEY).length, 9);
});

test("settings.js takes its defaults from the shared constants and defines every setting key", () => {
  const source = readFileSync(join(process.cwd(), "assets", "ui", "settings.js"), "utf8");
  assert.ok(!/\b(1500|3000|256|1024)\b/.test(source), "no poll interval or tail size literal is left in settings.js");
  for (const key of Object.keys(SETTING_KEY)) assert.match(source, new RegExp(`KEY\\.${key}\\b`), `${key} is used by settings.js`);
});

/* ---------------------------------------------------------------------------
 * HTTP surface: security headers and no inline styles
 * ------------------------------------------------------------------------- */

const withServer = async (tasks: Record<string, TaskState>, run: (base: string) => Promise<void>): Promise<void> => {
  const state = { schemaVersion: 1, tasks, archive: {} } as unknown as WorkflowState;
  const authority: UiAuthority = {
    mode: LOOP_MODE.LOCAL, remote: false, liveMaxAgeMs: 0, canApprove: true,
    readState: async () => state,
    readTask: (id, known) => known.tasks[id],
    gate: async () => ({ ok: false, error: "none" }),
    approve: async () => ({}), feedback: async () => ({}), resume: async () => ({}),
  };
  const server = createServer(createUiHandler({ root: "/nonexistent-root", host: "127.0.0.1", port: 0, authority }));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  try { await run(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`); }
  finally { await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }); }
};

const assertSecurityHeaders = (response: Response, label: string): void => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(response.headers.get(name), value, `${label}: ${name}`);
};

test("the container log and the event stream carry the same security headers as every other response", async () => {
  await withServer({ "task-a": makeTask("task-a") }, async (base) => {
    const log = await fetch(`${base}/api/tasks/task-a/containers/a1/log`);
    assert.equal(log.status, 404);
    assertSecurityHeaders(log, "container log");
    assert.equal(log.headers.get("cache-control"), "no-store");
    const controller = new AbortController();
    const stream = await fetch(`${base}/api/events`, { signal: controller.signal });
    assert.equal(stream.status, 200);
    assert.equal(stream.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assertSecurityHeaders(stream, "event stream");
    controller.abort();
  });
});

test("a rendered task page has no inline style attribute, for a gated task and for a handed-off one", async () => {
  const handedOff = makeTask("task-off", { status: "active", gate: "none", handoff: { kind: Object.values(HANDOFF_KIND)[0]!, reason: "stuck", source: "test", recordedAt: STAMP } });
  await withServer({ "task-gate": makeTask("task-gate"), "task-off": handedOff }, async (base) => {
    for (const id of ["task-gate", "task-off"]) {
      const page = await (await fetch(`${base}/tasks/${id}`)).text();
      assert.ok(page.includes(`data-key="${id === "task-off" ? "handoff" : "gate"}`) || page.includes("ad-panel"), `${id} rendered`);
      assert.ok(!/\sstyle\s*=/.test(page), `${id}: no inline style attribute`);
    }
    const offPage = await (await fetch(`${base}/tasks/task-off`)).text();
    assert.match(offPage, /ad-panel-danger/);
    const gatePage = await (await fetch(`${base}/tasks/task-gate`)).text();
    assert.match(gatePage, /ad-gap/);
  });
  const css = readFileSync(join(process.cwd(), "assets", "ui", "dashboard.css"), "utf8");
  assert.match(css, /\.ad-gap\s*\{/);
  assert.match(css, /\.ad-panel-danger\s*\{/);
});

/* ---------------------------------------------------------------------------
 * Auto-escaping html template
 * ------------------------------------------------------------------------- */

test("html escapes all five special characters in interpolated values but not in the literal parts", () => {
  assert.equal(html`<p title="${`<>&"'`}">x</p>`.value, '<p title="&lt;&gt;&amp;&quot;&#39;">x</p>');
  assert.equal(html`<b>${"a & b"}</b>`.toString(), "<b>a &amp; b</b>");
  assert.equal(String(html`${"<"}`), "&lt;");
});

test("raw marks trusted markup, and an html result nested in another html is not escaped twice", () => {
  assert.equal(html`<div>${raw("<i>ok</i>")}</div>`.value, "<div><i>ok</i></div>");
  const inner = html`<i>${"<x>"}</i>`;
  assert.equal(html`<div>${inner}</div>`.value, "<div><i>&lt;x&gt;</i></div>");
  assert.ok(inner instanceof SafeHtml);
  assert.ok(raw(5) instanceof SafeHtml);
  assert.equal(raw(5).value, "5");
});

test("html renders arrays without separators, numbers as text, and null, undefined and false as nothing", () => {
  assert.equal(html`<ul>${["a", "<b>", html`<li>${"c&"}</li>`].map((item) => html`<li>${item}</li>`)}</ul>`.value, "<ul><li>a</li><li>&lt;b&gt;</li><li><li>c&amp;</li></li></ul>");
  assert.equal(html`${[1, 2, 3]}`.value, "123");
  assert.equal(html`${[["a", "b"], ["<c>"]]}`.value, "ab&lt;c&gt;");
  assert.equal(html`${[]}`.value, "");
  assert.equal(html`n=${0} m=${42} b=${10n}`.value, "n=0 m=42 b=10");
  assert.equal(html`[${null}][${undefined}][${false}]`.value, "[][][]");
  assert.equal(html`${false && "x"}${true && html`<i></i>`}`.value, "<i></i>");
  assert.equal(html``.value, "");
});
