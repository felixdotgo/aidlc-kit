import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createContext, Script } from "node:vm";
import { scriptLoadOrder } from "../../src/ui/assets.js";
import { clientConstantsScript } from "../../src/ui/client-constants.js";
import { CLIENT_SCRIPT, CLIENT_SCRIPT_DEPENDENCIES, type ClientScriptName } from "../../src/ui/ui-constants.js";

/** The `pageScripts(...)` arguments of each page (src/ui/views/*.ts). */
const PAGES: Record<string, ClientScriptName[]> = {
  dashboard: [CLIENT_SCRIPT.COMMON, CLIENT_SCRIPT.DASHBOARD, CLIENT_SCRIPT.LIVE_LOG],
  detail: [CLIENT_SCRIPT.COMMON, CLIENT_SCRIPT.DETAIL, CLIENT_SCRIPT.LIVE_LOG],
  changes: [CLIENT_SCRIPT.COMMON, CLIENT_SCRIPT.CHANGES, CLIENT_SCRIPT.CHANGES_FEEDBACK, CLIENT_SCRIPT.LIVE_LOG],
  plain: [CLIENT_SCRIPT.COMMON],
  logOnly: [CLIENT_SCRIPT.LIVE_LOG]
};

/** The `AIDLC_UI` namespace each shared module publishes (page scripts and the bootstrap publish none). */
const NAMESPACE: Partial<Record<ClientScriptName, string>> = {
  [CLIENT_SCRIPT.SETTINGS]: "settings",
  [CLIENT_SCRIPT.HTTP]: "http",
  [CLIENT_SCRIPT.NOTIFY]: "notify",
  [CLIENT_SCRIPT.MODAL]: "modal",
  [CLIENT_SCRIPT.MORPH]: "morph",
  [CLIENT_SCRIPT.DRAWER]: "drawer",
  [CLIENT_SCRIPT.LIVE]: "live",
  [CLIENT_SCRIPT.CLIPBOARD]: "clipboard",
  [CLIENT_SCRIPT.SETTINGS_DIALOG]: "settingsDialog",
  [CLIENT_SCRIPT.EDITOR]: "editor"
};

const allScripts = Object.keys(CLIENT_SCRIPT_DEPENDENCIES) as ClientScriptName[];

test("every client script has a dependency entry and only depends on known scripts", () => {
  assert.deepEqual([...allScripts].sort(), Object.values(CLIENT_SCRIPT).sort());
  for (const [name, deps] of Object.entries(CLIENT_SCRIPT_DEPENDENCIES)) {
    for (const dep of deps) assert.ok(allScripts.includes(dep), `${name} depends on unknown ${dep}`);
    assert.ok(!deps.includes(name as ClientScriptName), `${name} does not depend on itself`);
  }
});

test("scriptLoadOrder: the dependency table is acyclic and constants always load first", () => {
  for (const name of allScripts) {
    const order = scriptLoadOrder([name]);
    assert.equal(order[0], CLIENT_SCRIPT.CONSTANTS);
    assert.equal(order.at(-1), name === CLIENT_SCRIPT.CONSTANTS ? CLIENT_SCRIPT.CONSTANTS : name, `${name} loads last in its own list`);
    assert.equal(new Set(order).size, order.length, "each script is listed once");
  }
});

test("scriptLoadOrder: every page's list lists each dependency before its dependent", () => {
  for (const [page, requested] of Object.entries(PAGES)) {
    const order = scriptLoadOrder(requested);
    order.forEach((name, index) => {
      for (const dep of CLIENT_SCRIPT_DEPENDENCIES[name]) {
        assert.ok(order.indexOf(dep) >= 0 && order.indexOf(dep) < index, `${page}: ${dep} loads before ${name}`);
      }
    });
    for (const name of requested) assert.ok(order.includes(name), `${page} includes ${name}`);
  }
  assert.deepEqual(scriptLoadOrder([CLIENT_SCRIPT.CONSTANTS, CLIENT_SCRIPT.HTTP, CLIENT_SCRIPT.HTTP]), ["constants", "http"], "duplicates collapse");
});

test("scriptLoadOrder reports a dependency cycle", () => {
  const cyclic = { ...CLIENT_SCRIPT_DEPENDENCIES, [CLIENT_SCRIPT.HTTP]: [CLIENT_SCRIPT.NOTIFY], [CLIENT_SCRIPT.NOTIFY]: [CLIENT_SCRIPT.HTTP] };
  assert.throws(() => scriptLoadOrder([CLIENT_SCRIPT.HTTP], cyclic), /dependency cycle/);
});

/** A minimal fake browser global: just what load-time code touches (listeners, storage, the root element). */
const fakeContext = (): Record<string, unknown> => {
  const sandbox: Record<string, unknown> = {
    document: {
      documentElement: { setAttribute: () => undefined, removeAttribute: () => undefined, classList: { add: () => undefined, remove: () => undefined } },
      body: { getAttribute: () => null },
      title: "Loop",
      hidden: false,
      addEventListener: () => undefined,
      querySelectorAll: () => [],
      querySelector: () => null,
      getElementById: () => null
    },
    localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    MutationObserver: class { observe(): void { /* no DOM */ } },
    queueMicrotask: () => undefined,
    location: { search: "", pathname: "/", hash: "" },
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    URLSearchParams,
    Element: class {},
    TextEncoder,
    console
  };
  sandbox.window = sandbox;
  sandbox.addEventListener = () => undefined;
  return sandbox;
};

for (const [page, requested] of Object.entries(PAGES)) {
  test(`page "${page}": its scripts load in emitted order without a duplicate declaration or a missing namespace`, () => {
    const context = createContext(fakeContext());
    // Each script runs as its own classic script in one shared global scope, like the browser's <script> tags.
    for (const name of scriptLoadOrder(requested)) {
      const code = name === CLIENT_SCRIPT.CONSTANTS ? clientConstantsScript() : readFileSync(`assets/ui/${name}.js`, "utf8");
      assert.doesNotThrow(() => new Script(code, { filename: `${name}.js` }).runInContext(context), `${name}.js loads`);
    }
    const ui = (context as { AIDLC_UI?: Record<string, unknown> }).AIDLC_UI ?? {};
    for (const name of scriptLoadOrder(requested)) {
      const namespace = NAMESPACE[name];
      if (namespace) assert.ok(namespace in ui, `${name}.js published AIDLC_UI.${namespace}`);
    }
  });
}

/** A fake DOM element: just enough for changes-feedback.js (attributes, delegated closest, after, remove, append). */
class FakeEl {
  value = "";
  disabled = false;
  textContent = "";
  className = "";
  rows = 0;
  type = "";
  children: FakeEl[] = [];
  parent: FakeEl | null = null;
  classList = { toggle: () => undefined, add: () => undefined, remove: () => undefined };
  constructor(public tag = "div", public attrs: Record<string, string> = {}) {}
  getAttribute(name: string): string | null { return name in this.attrs ? this.attrs[name]! : null; }
  setAttribute(name: string, value: string): void { this.attrs[name] = value; }
  closest(selector: string): FakeEl | null {
    const name = /^\[([\w-]+)\]$/.exec(selector)![1]!;
    for (let el: FakeEl | null = this; el; el = el.parent) if (name in el.attrs) return el;
    return null;
  }
  append(...kids: FakeEl[]): void { for (const kid of kids) { kid.parent = this; this.children.push(kid); } }
  after(node: FakeEl): void { node.parent = this.parent; this.parent?.children.splice(this.parent.children.indexOf(this) + 1, 0, node); }
  remove(): void { this.parent?.children.splice(this.parent.children.indexOf(this), 1); }
  focus(): void { /* no focus model */ }
  querySelector(selector: string): FakeEl | null {
    const name = /^\[([\w-]+)\]$/.exec(selector)![1]!;
    return this.children.find((kid) => name in kid.attrs) ?? null;
  }
}

interface Posted { url: string; body: { taskId: string; feedback: string } }

const feedbackHarness = (limit: number, respond: { status: number; body: unknown } = { status: 200, body: {} }) => {
  const bar = new FakeEl("div", { "data-feedback-bar": "", "data-task-id": "task-a", "data-body-limit": String(limit) });
  const count = new FakeEl("span", { "data-feedback-count": "" });
  const general = new FakeEl("textarea", { "data-feedback-general": "" });
  const status = new FakeEl("span", { "data-feedback-status": "" });
  const send = new FakeEl("button", { "data-feedback-send": "" });
  bar.append(count, general, status, send);
  const diff = new FakeEl("div", { "data-change-item": "item-a" });
  const listeners: Record<string, Array<(event: { target: FakeEl }) => void>> = {};
  const posted: Posted[] = [];
  const toasts: string[] = [];
  const sandbox = fakeContext();
  const doc = sandbox.document as Record<string, unknown>;
  doc.querySelector = (selector: string) => (selector === "[data-feedback-bar]" ? bar : null);
  doc.createElement = (tag: string) => new FakeEl(tag);
  doc.addEventListener = (type: string, fn: (event: { target: FakeEl }) => void) => { (listeners[type] ??= []).push(fn); };
  const context = createContext(sandbox);
  const run = (name: string): void => {
    const code = name === CLIENT_SCRIPT.CONSTANTS ? clientConstantsScript() : readFileSync(`assets/ui/${name}.js`, "utf8");
    new Script(code, { filename: `${name}.js` }).runInContext(context);
  };
  run(CLIENT_SCRIPT.CONSTANTS);
  (context as { AIDLC_UI?: unknown }).AIDLC_UI = {
    http: { post: async (url: string, body: Posted["body"]) => { posted.push({ url, body }); return respond; } },
    notify: {
      toast: (message: string) => toasts.push(message),
      failureToast: (res: { body: { error?: string } }) => toasts.push(`fail:${res.body.error}`),
      withLoading: async (_button: FakeEl, work: () => Promise<void>) => work(),
    },
  };
  run(CLIENT_SCRIPT.CHANGES_FEEDBACK);
  const fire = (type: string, target: FakeEl): void => listeners[type]?.forEach((fn) => fn({ target }));
  const note = (path: string, line: number, side: string, text: string): void => {
    const el = new FakeEl("div", { "data-path": path, "data-line": String(line), "data-side": side });
    const button = new FakeEl("button", { "data-diff-note": "" });
    el.append(button);
    diff.append(el);
    fire("click", button);
    const field = diff.children[diff.children.indexOf(el) + 1]!.children[0]!;
    field.value = text;
    fire("input", field);
  };
  return { count, general, status, send, diff, posted, toasts, fire, note };
};
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("changes-feedback: sending composes ordered path:line notes plus the general note and posts them to the gate feedback endpoint", async () => {
  const h = feedbackHarness(8192);
  h.note("src/b.ts", 4, "new", "second file");
  h.note("src/a.ts", 12, "new", "later line\nspans two lines");
  h.note("src/a.ts", 12, "old", "removed side");
  h.note("src/a.ts", 3, "new", "first");
  h.note("src/a.ts", 9, "new", "   ");
  h.general.value = "Overall: split the commit.";
  h.fire("input", h.general);
  assert.equal(h.count.textContent, "4 line notes", "blank notes are not counted");
  assert.equal(h.send.disabled, false);
  h.fire("click", h.send);
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(h.posted)), [{
    url: "/api/gate/feedback",
    body: {
      taskId: "task-a",
      feedback: ["src/a.ts:3 — first", "src/a.ts:-12 — removed side", "src/a.ts:12 — later line spans two lines", "src/b.ts:4 — second file", "", "Overall: split the commit."].join("\n"),
    },
  }]);
  assert.equal(h.count.textContent, "0 line notes", "drafts are cleared after success");
  assert.equal(h.general.value, "");
  assert.equal(h.diff.children.filter((el) => el.className === "ad-diff-note-box").length, 0);
  assert.match(h.toasts[0] ?? "", /^Feedback sent/);
});

test("changes-feedback: a general note alone is sent as is, and an empty draft cannot be sent", async () => {
  const h = feedbackHarness(8192);
  assert.equal(h.send.disabled, true);
  h.general.value = "Looks fine overall";
  h.fire("input", h.general);
  h.fire("click", h.send);
  await settle();
  assert.equal(h.posted[0]?.body.feedback, "Looks fine overall");
});

test("changes-feedback: a body over the byte limit is blocked with a visible message and nothing is posted", async () => {
  const h = feedbackHarness(120);
  h.note("src/a.ts", 1, "new", "é".repeat(60));
  h.fire("click", h.send);
  await settle();
  assert.equal(h.posted.length, 0);
  assert.match(h.status.textContent, /Too long to send: \d+ of 120 bytes/);
});

test("changes-feedback: an HTTP error shows the server's text and keeps the drafts", async () => {
  const h = feedbackHarness(8192, { status: 409, body: { error: "task is not waiting at a gate" } });
  h.note("src/a.ts", 1, "new", "keep me");
  h.fire("click", h.send);
  await settle();
  assert.equal(h.status.textContent, "task is not waiting at a gate");
  assert.equal(h.count.textContent, "1 line note");
  assert.deepEqual(h.toasts, ["fail:task is not waiting at a gate"]);
});
