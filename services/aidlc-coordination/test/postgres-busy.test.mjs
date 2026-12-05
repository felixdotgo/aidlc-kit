import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import pg from "pg";
import { callTool } from "../src/mcp-client.mjs";
import { ServiceBusyError, SERVICE_BUSY_MESSAGE } from "../src/errors.mjs";
import { createChangeNotifier } from "../src/change-notifier.mjs";
import { createCoordinationRepository } from "../src/coordination.mjs";
import { createFleetRepository } from "../src/fleet.mjs";
import { createRepository } from "../src/repository.mjs";
import { createApp } from "../src/server.mjs";
import { createSharedPostgresPool } from "../src/store/backends.mjs";
import { createPostgresPool } from "../src/store/postgres-pool.mjs";
import { applyPostgresMigrations, postgresPendingVersions } from "../src/store/migration-runner.mjs";
import { createPostgresTransactionRunner, isPostgresBusy } from "../src/store/postgres-transaction.mjs";
import { PROJECT_ROOT, SINGLE_TOKEN, pre, upsert } from "./app-harness.mjs";

const POSTGRES_URL = process.env.TEST_POSTGRES_URL;
const FAKE_URL = "postgres://postgres:unused@127.0.0.1:1/unused";
const LOCK_STATEMENT_TIMEOUT_MS = 300;
const ACQUIRE_TIMEOUT_MS = 250;
const READY_TIMEOUT_MS = 400;
const WITHIN_MS = 3000;
const BUSY_CODES = ["57014", "40001", "40P01", "55P03"];
const ACQUIRE_TIMEOUT_TEXT = "timeout exceeded when trying to connect";
const HOST = "127.0.0.1";
const LOCK_WAIT_ATTEMPTS = 100;
const LOCK_WAIT_STEP_MS = 50;
const MIGRATION_LOCK_KEY = "7261038512";

const withDatabase = async (run) => {
  const admin = new pg.Pool({ connectionString: POSTGRES_URL });
  const name = `aidlc_busy_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(POSTGRES_URL);
  url.pathname = `/${name}`;
  try {
    await run(url.toString());
  } finally {
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await admin.end();
  }
};

/** The service over PostgreSQL with a small pool, listening on a free port. */
const withService = async (url, settings, run) => {
  const config = {
    database: "postgres",
    postgresUrl: url,
    postgresPoolMax: 1,
    postgresStatementTimeoutMs: LOCK_STATEMENT_TIMEOUT_MS,
    postgresAcquireTimeoutMs: 0,
    ...settings,
  };
  const shared = createSharedPostgresPool(config);
  const repository = createRepository(config, { pool: shared.pool });
  const coordination = createCoordinationRepository(config, { pool: shared.pool });
  const fleet = createFleetRepository(config, { pool: shared.pool });
  const notifier = createChangeNotifier();
  await repository.migrate();
  const app = createApp(
    { host: HOST, fleetEnabled: false, token: SINGLE_TOKEN, version: "9.9.9", log: settings.log ?? (() => {}), rateLimitPerMinute: 0, readyTimeoutMs: READY_TIMEOUT_MS },
    { repository, coordination, fleet, notifier },
  );
  const listener = app.listen(0, HOST);
  await new Promise((resolve) => listener.once("listening", resolve));
  const base = `http://${HOST}:${listener.address().port}`;
  try {
    await run({ base, url: `${base}/mcp`, pool: shared.pool, repository });
  } finally {
    notifier.close();
    listener.closeAllConnections?.();
    await new Promise((resolve) => listener.close(resolve));
    for (const repo of [repository, coordination, fleet]) await repo.close();
    await shared.close();
  }
};

const rawCall = async (url, name, args) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${SINGLE_TOKEN}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.text();
  const data = body.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice("data:".length).trim()).join("");
  return JSON.parse(JSON.parse(data).result.content[0].text);
};

const stateApplyArgs = (key, expectedRevision) => ({ ...pre("w", expectedRevision, key), clientProjectRoot: PROJECT_ROOT, command: upsert("T2") });

/** A transaction runner over a fake pool whose client fails with `failure` on the first statement after BEGIN. */
const fakeRunner = ({ connectFailure, failure, rollbackFails = false }) => {
  const calls = [];
  const client = Object.assign(new EventEmitter(), {
    query: async (sql) => {
      calls.push(sql);
      if (sql === "ROLLBACK" && rollbackFails) throw new Error("connection lost");
      if (failure && sql === "COMMIT") throw failure;
    },
    release: (destroy) => calls.push(`release:${Boolean(destroy)}`),
  });
  const pool = { connect: async () => (connectFailure ? Promise.reject(connectFailure) : client) };
  return { run: createPostgresTransactionRunner(pool, () => ({})), calls, client };
};

test("only an acquire timeout and the four retryable SQLSTATE codes are a busy database", () => {
  for (const code of BUSY_CODES) assert.equal(isPostgresBusy(Object.assign(new Error("x"), { code })), true, code);
  assert.equal(isPostgresBusy(new Error(ACQUIRE_TIMEOUT_TEXT)), true);
  for (const code of ["23505", "42P01", "08006", "VALIDATION_ERROR"]) assert.equal(isPostgresBusy(Object.assign(new Error("x"), { code })), false, code);
  assert.equal(isPostgresBusy(new Error("something else")), false);
});

test("the transaction runner rolls back and throws ServiceBusyError for each busy condition, and any other failure unchanged", async () => {
  for (const code of BUSY_CODES) {
    const { run, calls } = fakeRunner({ failure: Object.assign(new Error("db"), { code }) });
    const error = await run(async () => 1).then(() => assert.fail("expected a rejection"), (caught) => caught);
    assert.ok(error instanceof ServiceBusyError, code);
    assert.equal(error.message, SERVICE_BUSY_MESSAGE);
    assert.equal(error.cause.code, code);
    assert.deepEqual(calls, ["BEGIN", "COMMIT", "ROLLBACK", "release:false"], "the transaction is rolled back and the connection is reused");
  }
  const acquire = fakeRunner({ connectFailure: new Error(ACQUIRE_TIMEOUT_TEXT) });
  await assert.rejects(() => acquire.run(async () => 1), ServiceBusyError);
  const other = Object.assign(new Error("duplicate"), { code: "23505" });
  await assert.rejects(() => fakeRunner({ failure: other }).run(async () => 1), (caught) => caught === other);
});

test("a connection that cannot roll back is destroyed instead of returned to the pool", async () => {
  const { run, calls } = fakeRunner({ failure: Object.assign(new Error("db"), { code: "40001" }), rollbackFails: true });
  await assert.rejects(() => run(async () => 1), ServiceBusyError);
  assert.deepEqual(calls.slice(-2), ["ROLLBACK", "release:true"]);
});

test("the pool has an error listener, so an idle connection error is logged and does not end the process", () => {
  const pool = createPostgresPool({ connectionString: FAKE_URL, acquireTimeoutMs: ACQUIRE_TIMEOUT_MS });
  assert.ok(pool.listenerCount("error") >= 1);
  assert.equal(pool.options.connectionTimeoutMillis, ACQUIRE_TIMEOUT_MS);
  assert.doesNotThrow(() => pool.emit("error", new Error("terminating connection due to administrator command")));
  assert.equal(createPostgresPool({ connectionString: FAKE_URL, acquireTimeoutMs: 0 }).options.connectionTimeoutMillis, undefined, "0 leaves the driver's no-timeout default");
});

test("a row lock held past the statement timeout is UNAVAILABLE and nothing is applied; the retry with the same key commits once", { skip: !POSTGRES_URL }, async () => {
  await withDatabase((url) =>
    withService(url, {}, async ({ url: mcpUrl, pool, repository }) => {
      await repository.apply("w", 0, "seed", upsert("T1"), PROJECT_ROOT);
      const blocker = new pg.Client({ connectionString: url });
      await blocker.connect();
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM state_workspaces WHERE workspace = 'w' FOR UPDATE");
      try {
        const refused = await rawCall(mcpUrl, "state_apply", stateApplyArgs("busy-key", 1));
        assert.deepEqual(refused, { code: "UNAVAILABLE", message: "Service is busy; retry the request" });
        assert.equal(await repository.revision("w"), 1, "the refused request applied nothing");
        let waits = 0;
        const sleep = async () => {
          waits += 1;
          await blocker.query("ROLLBACK");
        };
        const value = await callTool({ url: mcpUrl, token: SINGLE_TOKEN, name: "state_apply", args: stateApplyArgs("busy-key", 1), sleep });
        assert.equal(waits, 1, "the client waited once, then the retry went through");
        assert.equal(value.revision, 2);
        assert.equal((await pool.query("SELECT count(*)::int AS n FROM state_events WHERE workspace = 'w'")).rows[0].n, 2, "the seed and the one retried write");
        const replay = await rawCall(mcpUrl, "state_apply", stateApplyArgs("busy-key", 1));
        assert.equal(replay.revision, 2, "the same key replays the committed result");
        assert.equal(await repository.revision("w"), 2);
      } finally {
        await blocker.query("ROLLBACK").catch(() => {});
        await blocker.end();
      }
    }),
  );
});

test("after the last retry the client gets the UNAVAILABLE error; a read is retried the same way", { skip: !POSTGRES_URL }, async () => {
  await withDatabase((url) =>
    withService(url, {}, async ({ url: mcpUrl, repository }) => {
      await repository.apply("w", 0, "seed", upsert("T1"), PROJECT_ROOT);
      const blocker = new pg.Client({ connectionString: url });
      await blocker.connect();
      await blocker.query("BEGIN");
      await blocker.query("LOCK TABLE state_workspaces IN ACCESS EXCLUSIVE MODE");
      try {
        let waits = 0;
        const sleep = async () => void (waits += 1);
        const error = await callTool({ url: mcpUrl, token: SINGLE_TOKEN, name: "state_get", args: { workspace: "w" }, sleep }).then(
          () => assert.fail("expected a rejection"),
          (caught) => caught,
        );
        assert.equal(error.code, "UNAVAILABLE");
        assert.equal(error.message, SERVICE_BUSY_MESSAGE);
        assert.equal(waits, 3);
      } finally {
        await blocker.query("ROLLBACK");
        await blocker.end();
      }
    }),
  );
});

test("an exhausted pool answers UNAVAILABLE within the acquire timeout and /readyz answers 503 quickly", { skip: !POSTGRES_URL }, async () => {
  await withDatabase((url) =>
    withService(url, { postgresAcquireTimeoutMs: ACQUIRE_TIMEOUT_MS, postgresStatementTimeoutMs: 0 }, async ({ base, url: mcpUrl, pool }) => {
      assert.equal((await fetch(`${base}/readyz`)).status, 200);
      const held = await pool.connect();
      try {
        const started = Date.now();
        const refused = await rawCall(mcpUrl, "state_get", { workspace: "w" });
        assert.deepEqual(refused, { code: "UNAVAILABLE", message: "Service is busy; retry the request" });
        assert.ok(Date.now() - started < WITHIN_MS, "refused in about the acquire timeout, not hanging");
        const readyStarted = Date.now();
        const ready = await fetch(`${base}/readyz`);
        assert.equal(ready.status, 503);
        assert.deepEqual(await ready.json(), { ready: false });
        assert.ok(Date.now() - readyStarted < WITHIN_MS);
      } finally {
        held.release();
      }
      assert.equal((await fetch(`${base}/readyz`)).status, 200, "ready again once a connection is free");
    }),
  );
});

test("an error event of a checked-out client fails that transaction, destroys the client and leaves no listener behind", async () => {
  const { run, calls, client } = fakeRunner({});
  const lost = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" });
  const error = await run(async () => {
    client.emit("error", lost);
    return 1;
  }).then(() => assert.fail("expected a rejection"), (caught) => caught);
  assert.equal(error, lost, "the transaction fails with the connection's own error, which is not a busy condition");
  assert.deepEqual(calls, ["BEGIN", "release:true"], "no commit or rollback is attempted on the lost connection");
  assert.equal(client.listenerCount("error"), 0);
  assert.equal((await fakeRunner({}).run(async () => 1)), 1);
});

const waitForLockedBackend = async (admin) => {
  for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS; attempt += 1) {
    await admin.query("SELECT pg_stat_clear_snapshot()"); // inside a transaction the activity view is otherwise cached from its first read
    const { rows } = await admin.query("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()");
    if (rows.length > 0) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_STEP_MS));
  }
  throw new Error("no backend is waiting for the lock");
};

test("a terminated backend of an in-flight tool transaction answers INTERNAL, the service keeps serving and a retry applies once", { skip: !POSTGRES_URL }, async () => {
  const crashes = [];
  const onCrash = (error) => crashes.push(error);
  process.on("uncaughtException", onCrash);
  process.on("unhandledRejection", onCrash);
  const logs = [];
  try {
    await withDatabase((url) =>
      withService(url, { postgresPoolMax: 4, postgresStatementTimeoutMs: 0, log: (entry) => logs.push(entry) }, async ({ url: mcpUrl, pool, repository }) => {
        await repository.apply("w", 0, "seed", upsert("T1"), PROJECT_ROOT);
        const blocker = new pg.Client({ connectionString: url });
        await blocker.connect();
        await blocker.query("BEGIN");
        await blocker.query("SELECT 1 FROM state_workspaces WHERE workspace = 'w' FOR UPDATE");
        try {
          const pending = rawCall(mcpUrl, "state_apply", stateApplyArgs("lost-key", 1));
          const pid = await waitForLockedBackend(blocker);
          await blocker.query("SELECT pg_terminate_backend($1)", [pid]);
          const refused = await pending;
          assert.equal(refused.code, "INTERNAL");
          assert.doesNotMatch(refused.message, /terminat/);
          const logged = logs.find((entry) => entry.event === "tool_failed" && entry.code === "INTERNAL");
          assert.match(logged?.message ?? "", /terminating connection due to administrator command/);
          await blocker.query("ROLLBACK");
          assert.equal((await rawCall(mcpUrl, "state_get", { workspace: "w" })).revision, 1, "the service keeps serving and nothing was applied");
          const retried = await rawCall(mcpUrl, "state_apply", stateApplyArgs("lost-key", 1));
          assert.equal(retried.revision, 2);
          const replay = await rawCall(mcpUrl, "state_apply", stateApplyArgs("lost-key", 1));
          assert.equal(replay.revision, 2, "the same key replays the one committed result");
          assert.equal((await pool.query("SELECT count(*)::int AS n FROM state_events WHERE workspace = 'w'")).rows[0].n, 2, "the seed and one applied write");
        } finally {
          await blocker.query("ROLLBACK").catch(() => {});
          await blocker.end();
        }
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_STEP_MS));
  } finally {
    process.off("uncaughtException", onCrash);
    process.off("unhandledRejection", onCrash);
  }
  assert.deepEqual(crashes, []);
});

test("a migration whose connection is terminated fails with that error and the process keeps running", { skip: !POSTGRES_URL }, async () => {
  const crashes = [];
  const onCrash = (error) => crashes.push(error);
  process.on("uncaughtException", onCrash);
  try {
    await withDatabase(async (url) => {
      const pool = new pg.Pool({ connectionString: url, max: 3 });
      pool.on("error", () => {});
      const blocker = await pool.connect();
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock($1::bigint)", [MIGRATION_LOCK_KEY]);
      try {
        const pending = applyPostgresMigrations(pool);
        const pid = await waitForLockedBackend(blocker);
        await blocker.query("SELECT pg_terminate_backend($1)", [pid]);
        await assert.rejects(pending, /terminating connection due to administrator command/);
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
      }
      assert.ok((await applyPostgresMigrations(pool)).length > 0, "nothing was left half applied: the next run applies everything");
      assert.deepEqual(await postgresPendingVersions(pool), []);
      await pool.end();
    });
    await new Promise((resolve) => setTimeout(resolve, LOCK_WAIT_STEP_MS));
  } finally {
    process.off("uncaughtException", onCrash);
  }
  assert.deepEqual(crashes, []);
});
