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
  changes: [CLIENT_SCRIPT.COMMON, CLIENT_SCRIPT.CHANGES, CLIENT_SCRIPT.LIVE_LOG],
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
