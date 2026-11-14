import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

const load = async (): Promise<any> => import(resolve("dist/assets/.agents/aidlc/scripts/lib/loop-local-docker.mjs"));

/** A fake `{ run }` docker that records argv and fails the commands named in `failing` (by first argument). */
const fakeDocker = (failing: string[] = []) => {
  const calls: string[][] = [];
  return {
    calls,
    docker: {
      run: (...args: string[]) => {
        calls.push(args);
        if (failing.includes(args[0] ?? ""))
          throw new Error(`${args[0]} failed`);
      },
    },
  };
};

test("removeWorkerContainer keeps its docker argv: rm -f, then info and inspect only after a failed removal", async () => {
  const { removeWorkerContainer } = await load();
  const ok = fakeDocker();
  removeWorkerContainer(ok.docker, "c1");
  assert.deepEqual(ok.calls, [["rm", "-f", "c1"]]);
  const gone = fakeDocker(["rm", "inspect"]);
  removeWorkerContainer(gone.docker, "c1");
  assert.deepEqual(gone.calls, [["rm", "-f", "c1"], ["info"], ["inspect", "c1"]]);
});

test("removeWorkerContainer throws cleanup-uncertain when the engine is down or the container remains", async () => {
  const { removeWorkerContainer } = await load();
  assert.throws(() => removeWorkerContainer(fakeDocker(["rm", "info"]).docker, "c1"), (error: any) => error.cleanupUncertain === true && /engine unavailable/.test(error.message));
  assert.throws(() => removeWorkerContainer(fakeDocker(["rm"]).docker, "c1"), (error: any) => error.cleanupUncertain === true && /container remains/.test(error.message));
});
