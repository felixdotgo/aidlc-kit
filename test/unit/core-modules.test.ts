import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const coreDir = join(process.cwd(), "assets/aidlc/scripts/lib/core");
const load = async (name: string): Promise<any> => import(pathToFileURL(join(coreDir, `${name}.mjs`)).href);

const localImports = (name: string): string[] => {
  const source = readFileSync(join(coreDir, `${name}.mjs`), "utf8");
  return [...source.matchAll(/from "\.\/([a-z-]+)\.mjs"/g)].map((match) => match[1]!);
};

test("core modules form an acyclic graph and never import the store barrel", () => {
  const names = readdirSync(coreDir).filter((file) => file.endsWith(".mjs")).map((file) => file.slice(0, -".mjs".length));
  assert.ok(names.length >= 10);
  const graph = new Map(names.map((name) => [name, localImports(name)]));
  for (const name of names) {
    assert.doesNotMatch(readFileSync(join(coreDir, `${name}.mjs`), "utf8"), /from "\.\.\/store\.mjs"/, `${name} imports the barrel`);
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (name: string, trail: string[]): void => {
    assert.notEqual(state.get(name), "visiting", `import cycle: ${[...trail, name].join(" -> ")}`);
    if (state.get(name) === "done") return;
    state.set(name, "visiting");
    for (const dep of graph.get(name) ?? []) visit(dep, [...trail, name]);
    state.set(name, "done");
  };
  for (const name of names) visit(name, []);
});

test("core paths are derived from one set of project-relative constants", async () => {
  const paths = await load("paths");
  assert.equal(paths.statePath("/p"), join("/p", paths.STATE_FILE_REL));
  assert.equal(paths.stateLockGuardPath("/p"), join("/p", paths.STATE_LOCK_GUARD_REL));
  assert.equal(paths.lessonIndexPath("/p"), join("/p", paths.LESSON_INDEX_REL));
});

test("rankLessons scores by query tokens and areas, honours the limit and returns all when nothing is asked", async () => {
  const { rankLessons } = await load("lessons");
  const lesson = (id: string, areas: string[], summary: string, recordedAt: string) =>
    ({ id, taskId: "t", areas, summary, prevention: "none", source: "s", recordedAt });
  const lessons = [
    lesson("a", ["api"], "cache invalidation bug", "2026-01-01T00:00:00.000Z"),
    lesson("b", ["ui"], "button focus ring", "2026-01-02T00:00:00.000Z")
  ];
  assert.deepEqual(rankLessons(lessons, "cache", [], 5).map((item: { id: string }) => item.id), ["a"]);
  assert.deepEqual(rankLessons(lessons, "", ["ui"], 5).map((item: { id: string }) => item.id), ["b"]);
  assert.deepEqual(rankLessons(lessons, "", [], 5).map((item: { id: string }) => item.id), ["b", "a"]);
  assert.equal(rankLessons(lessons, "", [], 1).length, 1);
  assert.deepEqual(rankLessons(lessons, "unrelated", [], 5), []);
});

test("missingHeadingDiagnostics reports each absent heading and ignores a missing document", async () => {
  const { missingHeadingDiagnostics } = await load("gates");
  assert.deepEqual(missingHeadingDiagnostics(undefined, ["## A"], "CODE", "Doc"), []);
  assert.deepEqual(missingHeadingDiagnostics("## A\n", ["## A", "## B"], "CODE", "Doc"), [
    { level: "ERROR", code: "CODE", message: "Doc is missing ## B" }
  ]);
});

test("nextBuildItem prefers an in-progress ready item and skips items waiting on dependencies", async () => {
  const { nextBuildItem } = await load("next-action");
  const task = {
    id: "t",
    tasks: [
      { id: "a", label: "A", status: "todo" },
      { id: "b", label: "B", status: "in_progress" },
      { id: "c", label: "C", status: "todo", dependsOn: ["a"] }
    ]
  };
  const result = nextBuildItem(task);
  assert.equal(result.item.id, "b");
  assert.equal(result.open.length, 3);
  assert.equal(nextBuildItem({ id: "t", tasks: [{ id: "x", label: "X", status: "done" }] }).item, undefined);
});

test("loopPartitionStrict is the only environment reader: the fleet flag forces strict, no root means lenient", async () => {
  const items = await load("items");
  const saved = process.env["MCP_FLEET_ENABLED"];
  try {
    delete process.env["MCP_FLEET_ENABLED"];
    assert.equal(items.loopPartitionStrict(undefined), false);
    process.env["MCP_FLEET_ENABLED"] = "1";
    assert.equal(items.loopPartitionStrict(undefined), true);
  } finally {
    if (saved === undefined) delete process.env["MCP_FLEET_ENABLED"];
    else process.env["MCP_FLEET_ENABLED"] = saved;
  }
});

test("shared helpers: invalidAreas and tokens", async () => {
  const shared = await load("shared");
  assert.equal(shared.invalidAreas(["root"]), false);
  assert.equal(shared.invalidAreas([]), true);
  assert.equal(shared.invalidAreas(["", "x"]), true);
  assert.deepEqual(shared.tokens("Hello, hello World a"), ["hello", "world"]);
});
