/** Security properties of the dashboard: link sanitising, response headers, artifact reads and the write token. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TaskState } from "../../src/model.js";
import { emptyState, saveState } from "../../src/state.js";
import { artifactPayload } from "../../src/ui/data.js";
import { HEAD_SCRIPT_CSP_SOURCES, HEAD_SCRIPTS } from "../../src/ui/head-scripts.js";
import { markdownToHtml } from "../../src/ui/markdown.js";
import {
  createWriteToken, isLoopbackBind, REQUEST_HEADER, WRITE_TOKEN_COOKIE, writeTokenCookieName, WRITE_TOKEN_HEADER, WRITE_TOKEN_PARAM, writeTokenAllowed,
} from "../../src/ui/security.js";
import { createUiHandler, startUiServer } from "../../src/ui/server.js";

const STAMP = "2026-01-01T00:00:00.000Z";
const TASK_ID = "task-a";
const OTHER_TASK_ID = "task-b";
const TOKEN = "write-token-0123456789abcdefghijklmnopqrstuv";
const WILDCARD_HOST = "0.0.0.0";
const LOOPBACK_HOST = "127.0.0.1";
const HTTP_OK = 200;
const HTTP_SEE_OTHER = 303;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

const artifactPathOf = (taskId: string, name: string): string => `.agents/data/tasks/${taskId}/${name}.md`;

const makeTask = (overrides: Partial<TaskState> = {}): TaskState => ({
  id: TASK_ID, title: "Task A", type: "infra", phase: "clarify", gate: "G0_confirm", status: "active", language: "en", risk: "normal",
  areas: ["root"], branch: "b", artifacts: { intent: artifactPathOf(TASK_ID, "intent") }, decisions: [], tasks: [], evidence: [],
  createdAt: STAMP, updatedAt: STAMP, ...overrides,
});

const withRoot = async (body: (root: string) => void | Promise<void>): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), "aidlc-ui-security-"));
  try { await body(root); } finally { rmSync(root, { recursive: true, force: true }); }
};

const writeArtifact = (root: string, taskId: string, name: string, content: string): void => {
  mkdirSync(join(root, ".agents/data/tasks", taskId), { recursive: true });
  writeFileSync(join(root, artifactPathOf(taskId, name)), content);
};

const hrefOf = (html: string): string | undefined => /<a href="([^"]*)"/.exec(html)?.[1];

// --- Markdown links -----------------------------------------------------------------------------------------------

test("markdown links: a control character before the scheme cannot smuggle javascript:", () => {
  for (const prefix of ["\u0001", "\u0000", "\u001f", "\u007f", "\u0001\u0002"]) {
    const html = markdownToHtml(`[x](${prefix}javascript:alert%281%29)`);
    assert.equal(hrefOf(html), "#", `prefix ${JSON.stringify(prefix)}`);
  }
  assert.equal(hrefOf(markdownToHtml("[x](java\u0001script:alert%281%29)")), "#", "control character inside the scheme");
  assert.equal(hrefOf(markdownToHtml("[x](JaVaScRiPt:alert%281%29)")), "#", "scheme match is case-insensitive");
  assert.equal(hrefOf(markdownToHtml("[x](data:text/html;base64,PHNjcmlwdD4=)")), "#");
  assert.equal(hrefOf(markdownToHtml("[x](vbscript:msgbox)")), "#");
});

test("markdown links: whitespace never yields an executable link", () => {
  for (const separator of ["\t", "\n", " "]) {
    assert.doesNotMatch(markdownToHtml(`[x](${separator}javascript:alert%281%29)`), /href="[^"]*javascript:/i);
    assert.doesNotMatch(markdownToHtml(`[x](java${separator}script:alert%281%29)`), /href="[^"]*javascript:/i);
  }
});

test("markdown links: allowed targets are kept and escaped exactly once", () => {
  assert.equal(hrefOf(markdownToHtml("[x](https://a.example/?a=1&b=2)")), "https://a.example/?a=1&amp;b=2");
  assert.equal(hrefOf(markdownToHtml("[x](http://a.example/path)")), "http://a.example/path");
  assert.equal(hrefOf(markdownToHtml("[x](mailto:someone@a.example)")), "mailto:someone@a.example");
  assert.equal(hrefOf(markdownToHtml("[x](/tasks/task-a#live-log)")), "/tasks/task-a#live-log");
  assert.equal(hrefOf(markdownToHtml("[x](docs/guide.md)")), "docs/guide.md");
  assert.equal(hrefOf(markdownToHtml('[x](https://a.example/?q="><b>)')), "https://a.example/?q=&quot;&gt;&lt;b&gt;", "quotes and tags stay escaped");
});

// --- Response headers ---------------------------------------------------------------------------------------------

const startLocal = async (root: string): Promise<{ base: string; close: () => Promise<void> }> => {
  const { server, port } = await startUiServer({ root, host: LOOPBACK_HOST, port: 0, mode: "local" });
  return { base: `http://${LOOPBACK_HOST}:${port}`, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections?.(); }) };
};

test("every response carries the security headers, and the CSP allows exactly the inline head scripts", async () => {
  await withRoot(async (root) => {
    saveState(root, emptyState());
    const server = await startLocal(root);
    try {
      const page = await fetch(`${server.base}/`);
      assert.equal(page.status, HTTP_OK);
      const html = await page.text();
      const policy = page.headers.get("content-security-policy") ?? "";
      for (const directive of ["default-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'"]) {
        assert.ok(policy.split("; ").includes(directive), `missing ${directive}`);
      }
      const scriptSources = policy.split("; ").find((directive) => directive.startsWith("script-src ")) ?? "";
      assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/, "neither scripts nor styles may be inline");
      assert.ok(policy.split("; ").includes("style-src 'self'"));
      assert.doesNotMatch(html, /\sstyle="/, "no inline style attribute, which the CSP would block");

      const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? "");
      assert.deepEqual(inline, [...HEAD_SCRIPTS], "the page has no inline script beyond the declared head scripts");
      for (const source of inline) {
        const expected = `'sha256-${createHash("sha256").update(source).digest("base64")}'`;
        assert.ok(scriptSources.split(" ").includes(expected), "each inline script is allowed by its hash");
      }
      assert.equal(HEAD_SCRIPT_CSP_SOURCES.length, HEAD_SCRIPTS.length);
      assert.doesNotMatch(html, /\son[a-z]+="/, "no inline event handlers, which the CSP would block");

      for (const path of ["/", "/api/instance", "/assets/dashboard.css", "/api/tasks/missing/artifact/intent", "/nope"]) {
        const res = await fetch(`${server.base}${path}`);
        await res.arrayBuffer();
        assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
        assert.equal(res.headers.get("referrer-policy"), "no-referrer", path);
        assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, path);
      }
    } finally { await server.close(); }
  });
});

// --- Artifact reads -----------------------------------------------------------------------------------------------

test("artifact read: a regular file inside the task directory is served", async () => {
  await withRoot((root) => {
    writeArtifact(root, TASK_ID, "intent", "# Intent");
    assert.deepEqual(artifactPayload(root, TASK_ID, "intent", makeTask()), { ok: true, name: "intent", content: "# Intent" });
  });
});

test("artifact read: a symlinked file or directory is refused instead of followed", async () => {
  await withRoot((root) => {
    const secret = join(root, "outside-secret.txt");
    writeFileSync(secret, "SECRET");
    mkdirSync(join(root, ".agents/data/tasks", TASK_ID), { recursive: true });
    symlinkSync(secret, join(root, artifactPathOf(TASK_ID, "intent")));
    const linkedFile = artifactPayload(root, TASK_ID, "intent", makeTask());
    assert.equal(linkedFile.ok, false);
    assert.equal(linkedFile.content, undefined);
  });
  await withRoot((root) => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "intent.md"), "SECRET");
    mkdirSync(join(root, ".agents/data/tasks"), { recursive: true });
    symlinkSync(elsewhere, join(root, ".agents/data/tasks", TASK_ID));
    assert.equal(artifactPayload(root, TASK_ID, "intent", makeTask()).ok, false, "symlinked task directory");
  });
});

test("artifact read: a path outside the task's own directory is refused without throwing", async () => {
  await withRoot((root) => {
    writeArtifact(root, OTHER_TASK_ID, "intent", "OTHER TASK");
    writeFileSync(join(root, "package.json"), "{}");
    for (const path of [artifactPathOf(OTHER_TASK_ID, "intent"), "../outside.md", "package.json", ".agents/data/tasks/../../../etc/passwd", "/etc/passwd"]) {
      const payload = artifactPayload(root, TASK_ID, "intent", makeTask({ artifacts: { intent: path } }));
      assert.equal(payload.ok, false, path);
      assert.equal(payload.content, undefined, path);
    }
  });
});

test("artifact route answers 404 for an unreadable artifact", async () => {
  await withRoot(async (root) => {
    const state = emptyState();
    state.tasks[TASK_ID] = makeTask({ artifacts: { intent: artifactPathOf(OTHER_TASK_ID, "intent") } });
    saveState(root, state);
    writeArtifact(root, OTHER_TASK_ID, "intent", "OTHER TASK");
    const server = await startLocal(root);
    try {
      const res = await fetch(`${server.base}/api/tasks/${TASK_ID}/artifact/intent`);
      assert.equal(res.status, HTTP_NOT_FOUND);
      assert.doesNotMatch(await res.text(), /OTHER TASK/);
    } finally { await server.close(); }
  });
});

// --- Write token --------------------------------------------------------------------------------------------------

const fakeRequest = (method: string, headers: Record<string, string> = {}): IncomingMessage => ({ method, headers } as unknown as IncomingMessage);

test("write token: created only for a bind beyond loopback", () => {
  for (const host of [LOOPBACK_HOST, "localhost", "::1", "[::1]", undefined, ""]) {
    assert.equal(isLoopbackBind(host), true, String(host));
    assert.equal(createWriteToken(host), undefined, String(host));
  }
  for (const host of [WILDCARD_HOST, "::", "192.168.1.20"]) {
    assert.equal(isLoopbackBind(host), false, host);
    const token = createWriteToken(host);
    assert.match(token ?? "", /^[A-Za-z0-9_-]{43}$/, host);
    assert.notEqual(token, createWriteToken(host), "a new token every time");
  }
});

test("write token: required on state-changing requests only, by cookie or header", () => {
  assert.equal(writeTokenAllowed(undefined, fakeRequest("POST")).ok, true, "no token configured (loopback)");
  assert.equal(writeTokenAllowed(TOKEN, fakeRequest("GET")).ok, true, "reads stay open");
  assert.equal(writeTokenAllowed(TOKEN, fakeRequest("POST")).ok, false, "missing");
  assert.equal(writeTokenAllowed(TOKEN, fakeRequest("POST", { cookie: `${WRITE_TOKEN_COOKIE}=${TOKEN}` })).ok, true);
  assert.equal(writeTokenAllowed(TOKEN, fakeRequest("POST", { cookie: `other=1; ${WRITE_TOKEN_COOKIE}=${TOKEN}; theme=dark` })).ok, true);
  assert.equal(writeTokenAllowed(TOKEN, fakeRequest("POST", { [WRITE_TOKEN_HEADER]: TOKEN })).ok, true);
  assert.equal(writeTokenAllowed(TOKEN, fakeRequest("POST", { cookie: `${WRITE_TOKEN_COOKIE}=${TOKEN}x` })).ok, false, "longer value");
  assert.equal(writeTokenAllowed(TOKEN, fakeRequest("POST", { cookie: `${WRITE_TOKEN_COOKIE}=${TOKEN.slice(0, -1)}y` })).ok, false, "same length, different");
  assert.equal(writeTokenAllowed(TOKEN, fakeRequest("DELETE", { [WRITE_TOKEN_HEADER]: "" })).ok, false);
});

const listenHandler = async (root: string, writeToken: string | undefined): Promise<{ server: Server; base: string; host: string }> => {
  const server = createServer(createUiHandler({ root, host: WILDCARD_HOST, port: 0, mode: "local" }, { writeToken }));
  await new Promise<void>((ready) => server.listen(0, LOOPBACK_HOST, ready));
  const host = `${LOOPBACK_HOST}:${(server.address() as AddressInfo).port}`;
  return { server, base: `http://${host}`, host };
};

test("write token over HTTP: wildcard bind refuses writes without it and accepts them with it", async () => {
  await withRoot(async (root) => {
    saveState(root, emptyState());
    const { server, base, host } = await listenHandler(root, TOKEN);
    const post = (headers: Record<string, string>): Promise<Response> => fetch(`${base}/api/markdown`, {
      method: "POST", body: JSON.stringify({ text: "**x**" }),
      headers: { "content-type": "application/json", origin: `http://${host}`, [REQUEST_HEADER]: "1", ...headers },
    });
    try {
      const refused = await post({});
      assert.equal(refused.status, HTTP_FORBIDDEN);
      assert.match(await refused.text(), /dashboard token/);
      const cookieName = writeTokenCookieName(Number(new URL(base).port));
      assert.equal((await post({ cookie: `${cookieName}=wrong` })).status, HTTP_FORBIDDEN);
      assert.notEqual((await post({ cookie: `${cookieName}=${TOKEN}` })).status, HTTP_FORBIDDEN);
      assert.notEqual((await post({ cookie: `${cookieName}=stale; ${cookieName}=${TOKEN}` })).status, HTTP_FORBIDDEN, "any matching pair is accepted");
      assert.equal((await post({ cookie: `${WRITE_TOKEN_COOKIE}=${TOKEN}` })).status, HTTP_FORBIDDEN, "a cookie for another port is not accepted");
      assert.notEqual((await post({ [WRITE_TOKEN_HEADER]: TOKEN })).status, HTTP_FORBIDDEN);

      assert.equal((await fetch(`${base}/api/instance`)).status, HTTP_OK, "reads need no token");

      const accepted = await fetch(`${base}/?${WRITE_TOKEN_PARAM}=${TOKEN}&view=list`, { redirect: "manual" });
      assert.equal(accepted.status, HTTP_SEE_OTHER);
      assert.equal(accepted.headers.get("location"), "/?view=list", "the token is removed from the URL");
      const cookie = accepted.headers.get("set-cookie") ?? "";
      assert.match(cookie, new RegExp(`^${cookieName}=${TOKEN}; `));
      assert.match(cookie, /HttpOnly/);
      assert.match(cookie, /SameSite=Strict/);

      const rejected = await fetch(`${base}/?${WRITE_TOKEN_PARAM}=wrong`, { redirect: "manual" });
      assert.equal(rejected.status, HTTP_FORBIDDEN);
      assert.equal(rejected.headers.get("set-cookie"), null);
    } finally { await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections?.(); }); }
  });
});

test("write token over HTTP: a handler without a token (loopback bind) keeps accepting writes", async () => {
  await withRoot(async (root) => {
    saveState(root, emptyState());
    const server = await startLocal(root);
    try {
      const host = new URL(server.base).host;
      const res = await fetch(`${server.base}/api/markdown`, {
        method: "POST", body: JSON.stringify({ text: "**x**" }),
        headers: { "content-type": "application/json", origin: `http://${host}`, [REQUEST_HEADER]: "1" },
      });
      assert.notEqual(res.status, HTTP_FORBIDDEN);
    } finally { await server.close(); }
  });
});

test("an empty host binds loopback only, never every interface", async () => {
  await withRoot(async (root) => {
    saveState(root, emptyState());
    const { server, writeToken } = await startUiServer({ root, host: "", port: 0, mode: "local" });
    try {
      assert.equal((server.address() as AddressInfo).address, LOOPBACK_HOST);
      assert.equal(writeToken, undefined, "a loopback bind needs no token");
    } finally { await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections?.(); }); }
  });
});
