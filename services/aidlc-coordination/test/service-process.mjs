/** Test helper: start src/main.mjs as a child process and resolve its listening port. */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const MAIN = fileURLToPath(new URL("../src/main.mjs", import.meta.url));
const LISTENING_PATTERN = /listening at http:\/\/[^:]+:(\d+)\/mcp/;
const START_TIMEOUT_MS = 10000;

/** Spawn the service (`entry` defaults to src/main.mjs) on an ephemeral port with a SQLite file in a temp dir; `env` overrides the defaults. */
export const startService = async (env = {}, entry = MAIN) => {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-svc-"));
  const child = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      MCP_STATE_DATABASE: "sqlite",
      MCP_STATE_SQLITE_PATH: join(dir, "state.db"),
      MCP_STATE_HOST: "127.0.0.1",
      MCP_STATE_PORT: "0",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for listening: ${stderr}`)), START_TIMEOUT_MS);
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = stderr.match(LISTENING_PATTERN);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`service exited ${code}: ${stderr}`));
    });
  });
  return {
    child,
    port,
    dir,
    exited,
    stderr: () => stderr,
    async stop() {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
};

/** Run src/main.mjs to completion (it must fail to start) and return { code, stderr }. */
export const runMainToExit = (env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [MAIN], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.once("exit", (code) => resolve({ code, stderr }));
  });
