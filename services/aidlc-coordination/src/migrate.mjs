#!/usr/bin/env node
/**
 * Admin process (`npm run migrate`): applies the pending schema migrations to the configured database and exits.
 * Reads only the database settings of the service environment (no bind address or token needed); prints `{ "applied": [versions] }` on stdout.
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createRepository } from "./repository.mjs";
import { ConfigError, loadMigrationConfig } from "./config.mjs";

const FAILURE_EXIT_CODE = 1;

/** Apply the pending migrations to the database described by `config`; returns the versions applied. */
export const runMigrations = async (config) => {
  const repository = createRepository(config);
  try {
    return await repository.migrate();
  } finally {
    await repository.close();
  }
};

const runCli = async () => {
  try {
    const applied = await runMigrations(loadMigrationConfig(process.env));
    process.stdout.write(JSON.stringify({ applied }) + "\n");
  } catch (error) {
    const problems = error instanceof ConfigError ? error.problems : [error instanceof Error ? error.message : String(error)];
    process.stderr.write(`aidlc migrate failed:\n${problems.map((problem) => `- ${problem}`).join("\n")}\n`);
    process.exitCode = FAILURE_EXIT_CODE;
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await runCli();
