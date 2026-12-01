import assert from "node:assert/strict";
import test from "node:test";
import { FleetConflict, PostgresFleetRepository, SqliteFleetRepository, applyFleetCommand, featureReady, validateCanonicalFeature, validateFeature } from "../src/fleet.mjs";
import { PostgresStateRepository, SqliteStateRepository } from "../src/repository.mjs";
import { callTool, createCallTool } from "../src/fleet-client.mjs";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { PostgresCoordinationRepository } from "../src/coordination.mjs";
import { migrated } from "./migrated.mjs";

const sha = "a".repeat(40);
const task = { id: "T1", title: "First", type: "infra", phase: "clarify", gate: "G0_confirm", status: "blocked_on_user", language: "en", risk: "normal", areas: ["root"], branch: "—", artifacts: { intent: ".agents/data/tasks/T1/intent.md", design: ".agents/data/tasks/T1/design.md", workplan: ".agents/data/tasks/T1/workplan.md" }, decisions: [], tasks: [], evidence: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };

test("feature graph rejects missing dependencies and cycles and derives ready work", () => {
  const manifest = validateFeature({ id: "F1", integrationBranch: "feature/one", tasks: [{ id: "T1", dependsOn: [] }, { id: "T2", dependsOn: ["T1"] }] });
  assert.deepEqual(featureReady(manifest, []).map((item) => item.ready), [true, false]);
  assert.deepEqual(featureReady(manifest, ["T1"]).map((item) => item.ready), [false, true]);
  assert.throws(() => validateFeature({ ...manifest, tasks: [{ id: "T1", dependsOn: ["T2"] }, { id: "T2", dependsOn: ["T1"] }] }), /cycle/);
  assert.throws(() => validateFeature({ ...manifest, tasks: [{ id: "T1", dependsOn: ["missing"] }] }), /unknown feature dependency/);
  assert.deepEqual(validateCanonicalFeature(manifest,{tasks:{T1:{featureId:"F1"},T2:{featureId:"F1"}}}),manifest);
  assert.throws(() => validateCanonicalFeature(manifest,{tasks:{T1:{featureId:"F1"}}}),/does not exist in canonical state/);
  assert.throws(() => validateCanonicalFeature(manifest,{tasks:{T1:{featureId:"F1"},T2:{featureId:"other"}}}),/another feature/);
});

test("fleet claims fence stale leads and workers, persist checkpoints, and replay idempotently", async () => {
  const repo = await migrated(new SqliteFleetRepository(":memory:"));
  try {
    const feature = await repo.apply("w", 0, "feature", "lead", "lead", { type: "feature_apply", feature: { id: "F1", integrationBranch: "feature/one", tasks: [{ id: "T1", dependsOn: [] }] } });
    assert.equal(feature.fleet.features.F1.revision, 1);
    const claimed = await repo.apply("w", 1, "lead-1", "lead", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 });
    assert.equal(claimed.fleet.leads.T1.epoch, 1);
    const retry = await repo.apply("w", 1, "lead-1", "lead", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 });
    assert.deepEqual(retry, claimed);
    await assert.rejects(() => repo.apply("w", 2, "wrong-lead", "other", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000 }), FleetConflict);
    const scheduled = await repo.apply("w", 2, "schedule", "lead", "lead", { type: "job_schedule", jobId: "J1", taskId: "T1", itemId: "I1", workerId: "worker1", agent: "codex", attempt: 1, leadEpoch: 1, ownedPaths: ["src/a.ts"], baseCommit: sha, branch: "worker/J1" });
    await assert.rejects(() => repo.apply("w", 3, "wrong-worker", "worker2", "worker", { type: "job_claim", jobId: "J1", leaseMs: 60000 }), /not assigned/);
    const worker = await repo.apply("w", 3, "worker-claim", "worker1", "worker", { type: "job_claim", jobId: "J1", leaseMs: 60000 });
    assert.equal(worker.fleet.jobs.J1.epoch, 1);
    const checkpoint = await repo.apply("w", 4, "checkpoint", "worker1", "worker", { type: "job_checkpoint", jobId: "J1", epoch: 1, sessionId: "session-1", checkpoint: "turn 2" });
    assert.equal(checkpoint.fleet.jobs.J1.sessionId, "session-1");
    await assert.rejects(() => repo.apply("w", 5, "changed-session", "worker1", "worker", { type: "job_checkpoint", jobId: "J1", epoch: 1, sessionId: "another-session", checkpoint: "turn 3" }), /session cannot change/);
    await assert.rejects(() => repo.apply("w", 5, "stale-worker", "worker1", "worker", { type: "job_report", jobId: "J1", epoch: 0, commitSha: sha, changedPaths: [] }), FleetConflict);
    const report = await repo.apply("w", 5, "report", "worker1", "worker", { type: "job_report", jobId: "J1", epoch: 1, commitSha: sha, changedPaths: ["src/a.ts"] });
    assert.equal(report.fleet.jobs.J1.state, "reported");
    await assert.rejects(() => repo.apply("w", 6, "duplicate-report", "worker1", "worker", { type: "job_report", jobId: "J1", epoch: 1, commitSha: sha, changedPaths: [] }), FleetConflict);
    assert.equal(scheduled.revision, 3);
  } finally { repo.close(); }
});

test("lead takeover makes every unfinished prior-epoch job uncertain and recovers a verified commit", () => {
  const time=Date.parse("2026-01-01T01:00:00.000Z");
  const base={schemaVersion:1,features:{},leads:{T1:{taskId:"T1",actor:"old",epoch:1,expiresAt:new Date(time-1).toISOString()}},jobs:{}};
  for(const [name,state] of [["ready","ready"],["leased","leased"],["reported","reported"],["integrated","integrated"]]) base.jobs[name]={schemaVersion:1,id:name,taskId:"T1",itemId:name,workerId:"worker1",agent:"codex",attempt:1,leadEpoch:1,epoch:1,ownedPaths:[`src/${name}.ts`],baseCommit:sha,branch:`worker/${name}`,state,expiresAt:new Date(time+1000).toISOString(),sessionId:"old-session",checkpoint:"old",report:state==="reported"||state==="integrated"?{commitSha:sha,changedPaths:[`src/${name}.ts`]}:null};
  const expiredWorker=structuredClone(base); expiredWorker.leads.T1.expiresAt=new Date(time+60000).toISOString(); expiredWorker.jobs.leased.expiresAt=new Date(time-1).toISOString();
  assert.throws(()=>applyFleetCommand(expiredWorker,{type:"job_claim",jobId:"leased",leaseMs:60000},"worker1","worker",time),/requires lead reconciliation/);
  const reconciled=applyFleetCommand(expiredWorker,{type:"job_reconcile",jobId:"leased",leadEpoch:1,state:"uncertain"},"old","lead",time);
  assert.equal(reconciled.jobs.leased.uncertainAt,new Date(time).toISOString());
  const taken=applyFleetCommand(base,{type:"run_claim",taskId:"T1",leaseMs:60000},"new","lead",time);
  assert.equal(taken.leads.T1.epoch,2);
  for(const name of ["ready","leased","reported"]) { assert.equal(taken.jobs[name].state,"uncertain"); assert.equal(taken.jobs[name].uncertainAt,new Date(time).toISOString()); }
  assert.equal(taken.jobs.integrated.state,"integrated");
  assert.throws(()=>applyFleetCommand(taken,{type:"job_report",jobId:"leased",epoch:1,commitSha:sha,changedPaths:["src/leased.ts"]},"worker1","worker",time+1),/stale or expired job claim/);
  const recovered=applyFleetCommand(taken,{type:"job_recover",jobId:"reported",leadEpoch:2,commitSha:sha,changedPaths:["src/reported.ts"]},"new","lead",time+1);
  assert.equal(recovered.jobs.reported.state,"reported"); assert.equal(recovered.jobs.reported.leadEpoch,2); assert.equal(recovered.jobs.reported.uncertainAt,null);
  const requeued=applyFleetCommand(taken,{type:"job_reconcile",jobId:"ready",leadEpoch:2,state:"ready"},"new","lead",time+1);
  assert.equal(requeued.jobs.ready.uncertainAt,null); assert.equal(requeued.jobs.ready.sessionId,null);
  const integrated=applyFleetCommand(recovered,{type:"job_reconcile",jobId:"reported",leadEpoch:2,state:"integrated"},"new","lead",time+2);
  assert.equal(integrated.jobs.reported.state,"integrated");
  assert.throws(()=>applyFleetCommand(taken,{type:"job_recover",jobId:"ready",leadEpoch:2,commitSha:sha,changedPaths:["other.ts"]},"new","lead",time+1),/out-of-scope/);
});

test("review snapshots require a ready wait and approval is atomic against its revision", async () => {
  const repo = await migrated(new SqliteStateRepository(":memory:"));
  try {
    const first = await repo.apply("w", 0, "create", { type: "upsertTask", taskId: "T1", task }, "/workspace/project");
    assert.equal(first.nextActions.T1.classification, "await_user");
    const snapshot = await repo.putGateSnapshot({ workspace: "w", expectedRevision: 1, idempotencyKey: "snapshot", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent" });
    assert.equal((await repo.gateInbox("w")).length, 1);
    const sibling={...task,id:"T2",title:"Sibling",status:"active",artifacts:{intent:".agents/data/tasks/T2/intent.md",design:".agents/data/tasks/T2/design.md",workplan:".agents/data/tasks/T2/workplan.md"}};
    await repo.apply("w",1,"sibling",{type:"upsertTask",taskId:"T2",task:sibling},"/workspace/project");
    assert.equal((await repo.gateInbox("w"))[0].currentRevision,2);
    await assert.rejects(() => repo.approveGate({ workspace: "w", expectedRevision: 0, idempotencyKey: "stale", taskId: "T1", gateSnapshotId: snapshot.id, source: "human approval", clientProjectRoot: "/workspace/project" }), /revision conflict/);
    const approval = await repo.approveGate({ workspace: "w", expectedRevision: 2, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human approval", clientProjectRoot: "/workspace/project" });
    assert.equal(approval.state.tasks.T1.phase, "plan");
    assert.equal(approval.state.tasks.T1.evidence.at(-1).kind, "approval");
    assert.deepEqual(await repo.gateInbox("w"), []);
    assert.deepEqual(await repo.approveGate({ workspace: "w", expectedRevision: 2, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human approval", clientProjectRoot: "/workspace/project" }), approval);
    await assert.rejects(() => repo.approveGate({ workspace: "w", expectedRevision: 3, idempotencyKey: "again", taskId: "T1", gateSnapshotId: snapshot.id, source: "human approval", clientProjectRoot: "/workspace/project" }), /stale gate snapshot/);
  } finally { repo.close(); }
});

test("reviewer rejection records feedback, returns the task to active, and marks the checkpoint rejected", async () => {
  const repo = await migrated(new SqliteStateRepository(":memory:"));
  try {
    const first = await repo.apply("w", 0, "create", { type: "upsertTask", taskId: "T1", task }, "/workspace/project");
    assert.equal(first.nextActions.T1.classification, "await_user");
    const snapshot = await repo.putGateSnapshot({ workspace: "w", expectedRevision: 1, idempotencyKey: "snapshot", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent", checkpoint: true });
    assert.equal((await repo.gateCheckpoint("w", "T1")).status, "pending");
    await assert.rejects(() => repo.rejectGate("w", 0, "stale", "T1", snapshot.id, "rewrite", "/workspace/project"), /revision conflict/);
    const rejected = await repo.rejectGate("w", 1, "reject", "T1", snapshot.id, "Please rewrite the problem statement", "/workspace/project");
    const after = rejected.state.tasks.T1;
    assert.equal(after.status, "active");
    assert.equal(after.phase, "clarify");
    assert.equal(after.gate, "G0_confirm");
    assert.equal(after.evidence.at(-1).kind, "diagnostic");
    assert.match(after.evidence.at(-1).detail, /^Cancelled gate wait at G0_confirm: Please rewrite the problem statement$/);
    assert.equal(rejected.nextActions.T1.classification, "run_phase");
    assert.equal((await repo.gateCheckpoint("w", "T1")).status, "rejected");
    await assert.rejects(() => repo.rejectGate("w", 2, "again", "T1", snapshot.id, "more feedback", "/workspace/project"), /stale gate snapshot/);
  } finally { repo.close(); }
});

test("G2 snapshot binds the reviewed integration commit through approval", async () => {
  const repo=await migrated(new SqliteStateRepository(":memory:"));
  try {
    const g2={...task,phase:"build",gate:"G2_codereview",evidence:[
      {kind:"approval",gate:"G1_review",result:"pass",source:"human",recordedAt:"2026-01-01T00:00:01.000Z"},
      {kind:"test",area:"root",result:"pass",source:"test",recordedAt:"2026-01-01T00:00:02.000Z"},
      {kind:"review",result:"pass",source:"review",recordedAt:"2026-01-01T00:00:03.000Z"}
    ]};
    const created=await repo.apply("g2",0,"create",{type:"upsertTask",taskId:"T1",task:g2},"/workspace/project");
    assert.equal(created.nextActions.T1.classification,"await_user");
    await assert.rejects(() => repo.putGateSnapshot({ workspace: "g2", expectedRevision: 1, idempotencyKey: "missing", taskId: "T1", gate: "G2_codereview", reviewText: "Review build" }),/integration commit SHA/);
    const snapshot=await repo.putGateSnapshot({ workspace: "g2", expectedRevision: 1, idempotencyKey: "snapshot", taskId: "T1", gate: "G2_codereview", reviewText: "Review build", integrationCommit: sha });
    assert.deepEqual(await repo.putGateSnapshot({ workspace: "g2", expectedRevision: 0, idempotencyKey: "snapshot", taskId: "T1", gate: "G2_codereview", reviewText: "Changed retry", integrationCommit: sha }),snapshot);
    assert.equal((await repo.gateInbox("g2"))[0].integrationCommit,sha);
    assert.match(snapshot.reviewText,new RegExp(`Integration commit: ${sha}`));
    await assert.rejects(() => repo.approveGate({ workspace: "g2", expectedRevision: 1, idempotencyKey: "wrong", taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: "/workspace/project", integrationCommit: "b".repeat(40) }),/does not match/);
    const approved=await repo.approveGate({ workspace: "g2", expectedRevision: 1, idempotencyKey: "approved", taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: "/workspace/project", integrationCommit: sha });
    assert.equal(approved.state.tasks.T1.phase,"wrap");
  } finally {repo.close();}
});

test("a fleet lifecycle mutation is fenced by the current lead epoch", async () => {
  const dir=mkdtempSync(join(tmpdir(),"aidlc-fleet-fence-")); const file=join(dir,"state.db");
  const fleet=await migrated(new SqliteFleetRepository(file)); const state=await migrated(new SqliteStateRepository(file));
  try {
    const lead=await fleet.apply("w",0,"claim","lead","lead",{type:"run_claim",taskId:"T1",leaseMs:60000});
    assert.equal(lead.fleet.leads.T1.epoch,1);
    await assert.rejects(() => state.apply("w",0,"wrong",{type:"upsertTask",taskId:"T1",task},"/workspace/project",0),/stale or expired lead epoch/);
    const activeT1={...task,status:"active"};
    const created=await state.apply("w",0,"create",{type:"upsertTask",taskId:"T1",task:activeT1},"/workspace/project",1);
    assert.equal(created.revision,1);
    assert.equal(created.nextActions.T1.classification,"run_phase");
    const forged={...activeT1,evidence:[{kind:"approval",gate:"G0_confirm",result:"pass",source:"forged by lead",recordedAt:"2026-01-01T00:00:01.000Z"}]};
    await assert.rejects(() => state.apply("w",1,"forged",{type:"upsertTask",taskId:"T1",task:forged},"/workspace/project",1),/lead credential cannot record human gate approval/);
    await fleet.apply("w",1,"claim-T2","lead","lead",{type:"run_claim",taskId:"T2",leaseMs:60000});
    const active={...task,id:"T2",title:"Active sibling",status:"active",artifacts:{intent:".agents/data/tasks/T2/intent.md",design:".agents/data/tasks/T2/design.md",workplan:".agents/data/tasks/T2/workplan.md"}};
    await state.apply("w",1,"create-T2",{type:"upsertTask",taskId:"T2",task:active},"/workspace/project",1);
    for(const [phase,gate,status] of [["plan","G1_review","active"],["build","G2_codereview","active"],["wrap","none","active"],["done","none","done"]]) {
      const skipped={...active,phase,gate,status,...(phase==="done"?{lessonDisposition:{status:"none",reason:"none",source:"lead",recordedAt:"2026-01-01T00:00:02.000Z"}}:{})};
      await assert.rejects(() => state.apply("w",2,`skip-${phase}`,{type:"upsertTask",taskId:"T2",task:skipped},"/workspace/project",1),/human gate approval is required/);
    }
    await assert.rejects(() => state.apply("w",2,"remove-active",{type:"removeTask",taskId:"T2"},"/workspace/project",1),/active fleet task cannot be removed/);
    await fleet.apply("w",2,"release","lead","lead",{type:"run_release",taskId:"T1",epoch:1});
    await assert.rejects(() => state.apply("w",2,"stale",{type:"upsertTask",taskId:"T1",task},"/workspace/project",1),/stale or expired lead epoch/);
  } finally {state.close();fleet.close();rmSync(dir,{recursive:true,force:true});}
});

test("fenced lead may complete the gateless wrap phase after lesson disposition", async () => {
  const dir=mkdtempSync(join(tmpdir(),"aidlc-fleet-wrap-")); const file=join(dir,"state.db");
  const fleet=await migrated(new SqliteFleetRepository(file)); const state=await migrated(new SqliteStateRepository(file));
  try {
    const wrapped={...task,phase:"wrap",gate:"none",status:"active",evidence:[
      {kind:"approval",gate:"G1_review",result:"pass",source:"human",recordedAt:"2026-01-01T00:00:00.000Z"},
      {kind:"approval",gate:"G2_codereview",result:"pass",source:"human",recordedAt:"2026-01-01T00:00:01.000Z"}
    ],lessonDisposition:{status:"none",reason:"none",source:"human",recordedAt:"2026-01-01T00:00:02.000Z"}};
    await state.apply("w",0,"seed",{type:"upsertTask",taskId:"T1",task:wrapped},"/workspace/project");
    await fleet.apply("w",0,"claim","lead","lead",{type:"run_claim",taskId:"T1",leaseMs:60000});
    const done=await state.apply("w",1,"complete",{type:"transition",taskId:"T1",target:"done"},"/workspace/project",1);
    assert.equal(done.state.tasks.T1.phase,"done");
    assert.equal(done.nextActions.T1.classification,"complete");
  } finally {state.close();fleet.close();rmSync(dir,{recursive:true,force:true});}
});

test("MCP client parses a stateless SSE tool response and rejects tool errors", async () => {
  const ok=await callTool({url:"http://localhost/mcp",token:"test",name:"fleet_get",args:{workspace:"w"},fetchImpl:async (_,options)=>{const body=JSON.parse(options.body);return new Response(`data: ${JSON.stringify({jsonrpc:"2.0",id:body.id,result:{content:[{type:"text",text:JSON.stringify({revision:1})}]}})}\n\n`,{status:200,headers:{"content-type":"text/event-stream"}});}});
  assert.equal(ok.revision,1);
  await assert.rejects(() => callTool({url:"http://localhost/mcp",token:"test",name:"x",fetchImpl:async (_,options)=>{const body=JSON.parse(options.body);return new Response(JSON.stringify({jsonrpc:"2.0",id:body.id,result:{isError:true,content:[{type:"text",text:JSON.stringify({code:"DENIED",message:"role denied"})}]}}),{status:200,headers:{"content-type":"application/json"}});}}),/role denied/);
});

test("installed project fleet wrapper resolves its runner assets", () => {
  const dir=mkdtempSync(join(tmpdir(),"aidlc-fleet-installed-"));
  try {
    const serviceSrc=join(dir,".agents","aidlc-coordination","src");
    mkdirSync(serviceSrc,{recursive:true});
    for(const file of ["fleet-run.mjs","fleet-client.mjs"]) cpSync(new URL(`../src/${file}`,import.meta.url),join(serviceSrc,file));
    cpSync(new URL("../../../assets/aidlc/scripts",import.meta.url),join(dir,".agents","aidlc","scripts"),{recursive:true});
    const run=spawnSync(process.execPath,[join(serviceSrc,"fleet-run.mjs")],{encoding:"utf8"});
    assert.equal(run.status,1);
    assert.match(`${run.stdout}\n${run.stderr}`,/Usage: aidlc-fleet coordinator/,JSON.stringify({stdout:run.stdout,stderr:run.stderr,error:run.error?.message}));
    assert.doesNotMatch(run.stderr,/Fleet runner assets are missing|ERR_MODULE_NOT_FOUND/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("fleet client honours AIDLC_MCP_TIMEOUT_MS and rejects an invalid value", async () => {
  const hangUntilAborted=(_,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener("abort",()=>reject(options.signal.reason)));
  const started=Date.now();
  await assert.rejects(() => createCallTool({AIDLC_MCP_TIMEOUT_MS:"1000"})({url:"http://localhost/mcp",token:"test",name:"fleet_get",args:{workspace:"w"},fetchImpl:hangUntilAborted}));
  const elapsed=Date.now()-started;
  assert.ok(elapsed>=900 && elapsed<10000,`aborted after the configured timeout, not the default (${elapsed} ms)`);
  assert.throws(() => createCallTool({AIDLC_MCP_TIMEOUT_MS:"5"}),/AIDLC_MCP_TIMEOUT_MS must be an integer from 1000 to 600000/);
});

test("fleet runner reports an unimportable client or an invalid timeout as one line without a stack trace", () => {
  const dir=mkdtempSync(join(tmpdir(),"aidlc-fleet-noclient-"));
  try {
    const serviceSrc=join(dir,".agents","aidlc-coordination","src");
    mkdirSync(serviceSrc,{recursive:true});
    cpSync(new URL("../src/fleet-run.mjs",import.meta.url),join(serviceSrc,"fleet-run.mjs"));
    cpSync(new URL("../../../assets/aidlc/scripts",import.meta.url),join(dir,".agents","aidlc","scripts"),{recursive:true});
    const run=spawnSync(process.execPath,[join(serviceSrc,"fleet-run.mjs"),"worker"],{encoding:"utf8"});
    assert.equal(run.status,1);
    assert.equal(run.stderr.trim().split("\n").length,1,run.stderr);
    assert.doesNotMatch(run.stderr,/\n\s+at |node:internal/);
    cpSync(new URL("../src/fleet-client.mjs",import.meta.url),join(serviceSrc,"fleet-client.mjs"));
    const bad=spawnSync(process.execPath,[join(serviceSrc,"fleet-run.mjs"),"worker"],{encoding:"utf8",env:{...process.env,AIDLC_MCP_TIMEOUT_MS:"5"}});
    assert.equal(bad.status,1);
    assert.match(bad.stderr,/^AIDLC_MCP_TIMEOUT_MS must be an integer from 1000 to 600000\n$/);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test("PostgreSQL board preserves the full task/comment projection across writes", { skip: !process.env.TEST_POSTGRES_URL }, async () => {
  const repo=await migrated(new PostgresCoordinationRepository(process.env.TEST_POSTGRES_URL)); const workspace=`test-${randomUUID()}`;
  try {
    await repo.apply(workspace,0,"create","human","writer",{type:"upsert_task",task:{id:"K1",title:"Work",status:"ready"}});
    await repo.apply(workspace,1,"comment","human","commenter",{type:"add_comment",taskId:"K1",authorType:"human",intent:"status",body:"Progress"});
    const board=await repo.get(workspace); const thread=await repo.thread(workspace,"K1");
    assert.deepEqual(board.board.tasks.map((item)=>item.id),["K1"]);
    assert.deepEqual(thread.comments.map((item)=>item.body),["Progress"]);
    const row=(await repo.pool.query("SELECT board FROM coordination_workspaces WHERE workspace=$1",[workspace])).rows[0];
    assert.equal(Array.isArray(row.board.tasks),false);
    assert.equal(row.board.comments.K1.length,1);
  } finally { await repo.pool.query("DELETE FROM coordination_events WHERE workspace=$1",[workspace]); await repo.pool.query("DELETE FROM coordination_idempotency WHERE workspace=$1",[workspace]); await repo.pool.query("DELETE FROM coordination_workspaces WHERE workspace=$1",[workspace]); await repo.close(); }
});

test("PostgreSQL fleet and canonical state enforce fencing and atomic reviewer approval", { skip: !process.env.TEST_POSTGRES_URL }, async () => {
  const fleet=await migrated(new PostgresFleetRepository(process.env.TEST_POSTGRES_URL)); const state=await migrated(new PostgresStateRepository(process.env.TEST_POSTGRES_URL)); const workspace=`test-${randomUUID()}`;
  try {
    const claim=await fleet.apply(workspace,0,"claim","lead","lead",{type:"run_claim",taskId:"T1",leaseMs:60000});
    assert.equal(claim.fleet.leads.T1.epoch,1);
    await assert.rejects(() => state.apply(workspace,0,"stale",{type:"upsertTask",taskId:"T1",task},"/workspace/project",0),/stale or expired lead epoch/);
    const activeTask={...task,status:"active"};
    const created=await state.apply(workspace,0,"create",{type:"upsertTask",taskId:"T1",task:activeTask},"/workspace/project",1);
    assert.equal(created.nextActions.T1.classification,"run_phase");
    for(const [phase,gate,status] of [["plan","G1_review","active"],["build","G2_codereview","active"],["wrap","none","active"],["done","none","done"]]) {
      const skipped={...activeTask,phase,gate,status,...(phase==="done"?{lessonDisposition:{status:"none",reason:"none",source:"lead",recordedAt:"2026-01-01T00:00:02.000Z"}}:{})};
      await assert.rejects(() => state.apply(workspace,1,`skip-${phase}`,{type:"upsertTask",taskId:"T1",task:skipped},"/workspace/project",1),/human gate approval is required/);
    }
    await state.apply(workspace,1,"wait",{type:"upsertTask",taskId:"T1",task},"/workspace/project",1);
    const snapshot=await state.putGateSnapshot({ workspace, expectedRevision: 2, idempotencyKey: "snapshot", taskId: "T1", gate: "G0_confirm", reviewText: "Review this intent", leadEpoch: 1 });
    assert.deepEqual(await state.putGateSnapshot({ workspace, expectedRevision: 0, idempotencyKey: "snapshot", taskId: "T1", gate: "G0_confirm", reviewText: "Changed retry", leadEpoch: 1 }),snapshot);
    const forged={...task,status:"active",evidence:[{kind:"approval",gate:"G0_confirm",result:"pass",source:"forged by lead",recordedAt:"2026-01-01T00:00:01.000Z"}]};
    await assert.rejects(() => state.apply(workspace,2,"forged",{type:"upsertTask",taskId:"T1",task:forged},"/workspace/project",1),/lead credential cannot record human gate approval/);
    const sibling={...task,id:"T2",title:"Sibling",status:"active",artifacts:{intent:".agents/data/tasks/T2/intent.md",design:".agents/data/tasks/T2/design.md",workplan:".agents/data/tasks/T2/workplan.md"}};
    await state.apply(workspace,2,"sibling",{type:"upsertTask",taskId:"T2",task:sibling},"/workspace/project");
    assert.equal((await state.gateInbox(workspace))[0].currentRevision,3);
    const approval=await state.approveGate({ workspace, expectedRevision: 3, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human approval", clientProjectRoot: "/workspace/project" });
    assert.equal(approval.state.tasks.T1.phase,"plan");
    await assert.rejects(() => state.approveGate({ workspace, expectedRevision: 4, idempotencyKey: "stale-snapshot", taskId: "T1", gateSnapshotId: snapshot.id, source: "human approval", clientProjectRoot: "/workspace/project" }),/stale gate snapshot/);
    const g2={...task,id:"T3",title:"G2 task",phase:"build",gate:"G2_codereview",artifacts:{intent:".agents/data/tasks/T3/intent.md",design:".agents/data/tasks/T3/design.md",workplan:".agents/data/tasks/T3/workplan.md"},evidence:[
      {kind:"approval",gate:"G1_review",result:"pass",source:"human",recordedAt:"2026-01-01T00:00:01.000Z"},
      {kind:"test",area:"root",result:"pass",source:"test",recordedAt:"2026-01-01T00:00:02.000Z"},
      {kind:"review",result:"pass",source:"review",recordedAt:"2026-01-01T00:00:03.000Z"}
    ]};
    await state.apply(workspace,4,"seed-g2",{type:"upsertTask",taskId:"T3",task:g2},"/workspace/project");
    const g2Snapshot=await state.putGateSnapshot({ workspace, expectedRevision: 5, idempotencyKey: "g2-snapshot", taskId: "T3", gate: "G2_codereview", reviewText: "Review integrated build", integrationCommit: sha });
    assert.equal((await state.gateInbox(workspace))[0].integrationCommit,sha);
    assert.match(g2Snapshot.reviewText,new RegExp(`Integration commit: ${sha}`));
    await assert.rejects(() => state.approveGate({ workspace, expectedRevision: 5, idempotencyKey: "g2-wrong", taskId: "T3", gateSnapshotId: g2Snapshot.id, source: "human approval", clientProjectRoot: "/workspace/project", integrationCommit: "b".repeat(40) }),/does not match/);
    const g2Approval=await state.approveGate({ workspace, expectedRevision: 5, idempotencyKey: "g2-approved", taskId: "T3", gateSnapshotId: g2Snapshot.id, source: "human approval", clientProjectRoot: "/workspace/project", integrationCommit: sha });
    assert.equal(g2Approval.state.tasks.T3.phase,"wrap");
    await fleet.apply(workspace,1,"schedule","lead","lead",{type:"job_schedule",jobId:"J1",taskId:"T1",itemId:"I1",workerId:"worker1",agent:"codex",attempt:1,leadEpoch:1,ownedPaths:["src/a.ts"],baseCommit:sha,branch:"worker/J1"});
    await fleet.apply(workspace,2,"worker-claim","worker1","worker",{type:"job_claim",jobId:"J1",leaseMs:60000});
    await fleet.apply(workspace,3,"worker-report","worker1","worker",{type:"job_report",jobId:"J1",epoch:1,commitSha:sha,changedPaths:["src/a.ts"]});
    await fleet.apply(workspace,4,"release","lead","lead",{type:"run_release",taskId:"T1",epoch:1});
    const takeover=await fleet.apply(workspace,5,"takeover","lead","lead",{type:"run_claim",taskId:"T1",leaseMs:60000});
    assert.equal(takeover.fleet.jobs.J1.state,"uncertain");
    assert.match(takeover.fleet.jobs.J1.uncertainAt,/^\d{4}-\d{2}-\d{2}T/);
    await assert.rejects(() => fleet.apply(workspace,6,"late-worker","worker1","worker",{type:"job_report",jobId:"J1",epoch:1,commitSha:sha,changedPaths:["src/a.ts"]}),/stale or expired job claim/);
    const recovered=await fleet.apply(workspace,6,"recover","lead","lead",{type:"job_recover",jobId:"J1",leadEpoch:2,commitSha:sha,changedPaths:["src/a.ts"]});
    assert.equal(recovered.fleet.jobs.J1.state,"reported"); assert.equal(recovered.fleet.jobs.J1.leadEpoch,2);
  } finally {
    for(const table of ["state_gate_snapshots","state_events","state_idempotency","state_workspaces","fleet_idempotency","fleet_workspaces"]) await state.pool.query(`DELETE FROM ${table} WHERE workspace=$1`,[workspace]);
    await state.close();await fleet.close();
  }
});

test("tokenized supervisor claim fences same-identity contenders and atomically checkpoints approval", async () => {
  const dir=mkdtempSync(join(tmpdir(),"aidlc-checkpoint-")); const file=join(dir,"state.db");
  const fleet=await migrated(new SqliteFleetRepository(file)); let state=await migrated(new SqliteStateRepository(file));
  const ownerToken="a".repeat(64);
  try {
    await state.apply("w",0,"seed",{type:"upsertTask",taskId:"T1",task},"/workspace/project");
    const claim=await fleet.apply("w",0,"claim-token","lead","lead",{type:"run_claim",taskId:"T1",leaseMs:60000,ownerToken});
    assert.equal(JSON.stringify(claim).includes(ownerToken),false);
    await assert.rejects(() => fleet.apply("w",1,"bad-heartbeat","lead","lead",{type:"run_heartbeat",taskId:"T1",epoch:1,leaseMs:60000,ownerToken:"b".repeat(64)}),/stale or expired/);
    await assert.rejects(() => state.putGateSnapshot({ workspace: "w", expectedRevision: 1, idempotencyKey: "bad-snapshot", taskId: "T1", gate: "G0_confirm", reviewText: "Review", leadEpoch: 1, leadOwnerToken: "b".repeat(64), checkpoint: true }),/stale or expired/);
    const snap=await state.putGateSnapshot({ workspace: "w", expectedRevision: 1, idempotencyKey: "snapshot-token", taskId: "T1", gate: "G0_confirm", reviewText: "Review", leadEpoch: 1, leadOwnerToken: ownerToken, checkpoint: true });
    assert.equal((await state.gateCheckpoint("w","T1")).status,"pending");
    await assert.rejects(() => state.approveGate({ workspace: "w", expectedRevision: 0, idempotencyKey: "bad-approval", taskId: "T1", gateSnapshotId: snap.id, source: "human", clientProjectRoot: "/workspace/project" }),/revision conflict/);
    assert.equal((await state.gateCheckpoint("w","T1")).status,"pending");
    const approved=await state.approveGate({ workspace: "w", expectedRevision: 1, idempotencyKey: "approve-token", taskId: "T1", gateSnapshotId: snap.id, source: "human", clientProjectRoot: "/workspace/project" });
    state.close(); state=await migrated(new SqliteStateRepository(file));
    const checkpoint=await state.gateCheckpoint("w","T1");
    assert.equal(checkpoint.status,"approved"); assert.equal(checkpoint.approvalRevision,approved.revision); assert.equal(checkpoint.snapshotId,snap.id);
    assert.deepEqual(await state.approveGate({ workspace: "w", expectedRevision: 1, idempotencyKey: "approve-token", taskId: "T1", gateSnapshotId: snap.id, source: "human", clientProjectRoot: "/workspace/project" }),approved);
    await fleet.apply("w",1,"release-token","lead","lead",{type:"run_release",taskId:"T1",epoch:1,ownerToken});
    await assert.rejects(() => state.apply("w",approved.revision,"stale-token",{type:"upsertTask",taskId:"T1",task:approved.state.tasks.T1},"/workspace/project",1,ownerToken),/stale or expired/);
  } finally {state.close();fleet.close();rmSync(dir,{recursive:true,force:true});}
});

test("PostgreSQL tokenized checkpoint survives approval and rejects stale owners", { skip: !process.env.TEST_POSTGRES_URL }, async () => {
  const workspace = `test-${randomUUID()}`;
  const fleet = await migrated(new PostgresFleetRepository(process.env.TEST_POSTGRES_URL));
  const state = await migrated(new PostgresStateRepository(process.env.TEST_POSTGRES_URL));
  const ownerToken = "c".repeat(64);
  try {
    await state.apply(workspace, 0, "seed", { type: "upsertTask", taskId: "T1", task }, "/workspace/project");
    await fleet.apply(workspace, 0, "claim", "lead", "lead", { type: "run_claim", taskId: "T1", leaseMs: 60000, ownerToken });
    await assert.rejects(() => state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "bad", taskId: "T1", gate: "G0_confirm", reviewText: "Review", leadEpoch: 1, leadOwnerToken: "d".repeat(64), checkpoint: true }), /stale or expired/);
    const snapshot = await state.putGateSnapshot({ workspace, expectedRevision: 1, idempotencyKey: "snapshot", taskId: "T1", gate: "G0_confirm", reviewText: "Review", leadEpoch: 1, leadOwnerToken: ownerToken, checkpoint: true });
    assert.equal((await state.gateCheckpoint(workspace, "T1")).status, "pending");
    const approved = await state.approveGate({ workspace, expectedRevision: 1, idempotencyKey: "approve", taskId: "T1", gateSnapshotId: snapshot.id, source: "human", clientProjectRoot: "/workspace/project" });
    const checkpoint = await state.gateCheckpoint(workspace, "T1");
    assert.equal(checkpoint.status, "approved");
    assert.equal(Number(checkpoint.approvalRevision), approved.revision);
    assert.equal(checkpoint.snapshotId, snapshot.id);
    await fleet.apply(workspace, 1, "release", "lead", "lead", { type: "run_release", taskId: "T1", epoch: 1, ownerToken });
    await assert.rejects(() => state.apply(workspace, approved.revision, "stale", { type: "upsertTask", taskId: "T1", task: approved.state.tasks.T1 }, "/workspace/project", 1, ownerToken), /stale or expired/);
  } finally {
    for (const table of ["state_gate_checkpoints", "state_gate_snapshots", "state_events", "state_idempotency", "state_workspaces", "fleet_idempotency", "fleet_workspaces"]) await state.pool.query(`DELETE FROM ${table} WHERE workspace=$1`, [workspace]);
    await state.close(); await fleet.close();
  }
});

test('supervised restart atomically validates approval checkpoint before claiming and consumes on fenced write', async () => {
  const dir=mkdtempSync(join(tmpdir(),'fleet-restart-')), file=join(dir,'state.db');
  const fleet=await migrated(new SqliteFleetRepository(file)), state=await migrated(new SqliteStateRepository(file)), supervisor='s'.repeat(64), run='r'.repeat(64);
  try {
    const active={...task,status:'active'};
    await state.apply('w',0,'seed',{type:'upsertTask',taskId:'T1',task:active},'/workspace/project');
    await fleet.apply('w',0,'super','lead','lead',{type:'supervisor_claim',taskId:'T1',leaseMs:60000,ownerToken:supervisor});
    const digest=(value)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const initial={type:'run_claim',taskId:'T1',leaseMs:60000,ownerToken:run,supervisorEpoch:1,supervisorOwnerToken:supervisor,expectedStateRevision:1,expectedTaskDigest:digest((await state.get('w')).state.tasks.T1)};
    await assert.rejects(fleet.apply('w',1,'bad-digest','lead','lead',{...initial,expectedTaskDigest:'0'.repeat(64)}),/changed or is not runnable/);
    await fleet.apply('w',1,'run','lead','lead',initial);
    await state.apply('w',1,'wait',{type:'upsertTask',taskId:'T1',task},'/workspace/project',1,run,'lead');
    const snapshot=await state.putGateSnapshot({ workspace: 'w', expectedRevision: 2, idempotencyKey: 'snap', taskId: 'T1', gate: 'G0_confirm', reviewText: 'Review', leadEpoch: 1, leadOwnerToken: run, checkpoint: true, principal: 'lead' });
    await assert.rejects(state.putGateSnapshot({ workspace: 'w', expectedRevision: 2, idempotencyKey: 'snap', taskId: 'T1', gate: 'G0_confirm', reviewText: 'Changed review', leadEpoch: 1, leadOwnerToken: run, checkpoint: true, principal: 'lead' }),/idempotency payload/);
    await fleet.apply('w',2,'release-run','lead','lead',{type:'run_release',taskId:'T1',epoch:1,ownerToken:run});
    const approved=await state.approveGate({ workspace: 'w', expectedRevision: 2, idempotencyKey: 'approval', taskId: 'T1', gateSnapshotId: snapshot.id, source: 'human', clientProjectRoot: '/workspace/project', principal: 'reviewer' });
    await assert.rejects(state.approveGate({ workspace: 'w', expectedRevision: 2, idempotencyKey: 'approval', taskId: 'T1', gateSnapshotId: snapshot.id, source: 'changed', clientProjectRoot: '/workspace/project', principal: 'reviewer' }),/idempotency payload/);
    const restart={...initial,expectedStateRevision:approved.revision,expectedTaskDigest:digest(approved.state.tasks.T1),checkpointSnapshotId:snapshot.id,checkpointApprovalRevision:approved.revision};
    await assert.rejects(fleet.apply('w',3,'bad-restart','lead','lead',{...restart,checkpointSnapshotId:'wrong'}),/checkpoint/);
    await fleet.apply('w',3,'restart','lead','lead',restart);
    assert.equal((await state.gateCheckpoint('w','T1')).status,'approved');
    await state.apply('w',approved.revision,'progress',{type:'upsertTask',taskId:'T1',task:approved.state.tasks.T1},'/workspace/project',2,run,'lead');
    assert.equal((await state.gateCheckpoint('w','T1')).status,'consumed');
    await fleet.apply('w',4,'release-super','lead','lead',{type:'supervisor_release',taskId:'T1',epoch:1,ownerToken:supervisor});
    await assert.rejects(state.apply('w',approved.revision,'progress',{type:'upsertTask',taskId:'T1',task:approved.state.tasks.T1},'/workspace/project',2,run,'lead'),/supervisor/);
  } finally {state.close();fleet.close();rmSync(dir,{recursive:true,force:true});}
});

test('PostgreSQL supervised restart validates and consumes checkpoint', { skip: !process.env.TEST_POSTGRES_URL }, async () => {
  const fleet=await migrated(new PostgresFleetRepository(process.env.TEST_POSTGRES_URL)), state=await migrated(new PostgresStateRepository(process.env.TEST_POSTGRES_URL)), supervisor='s'.repeat(64), run='r'.repeat(64);
  const workspace=`restart-${randomUUID()}`;
  try {
    const active={...task,status:'active'};
    await state.apply(workspace,0,'seed',{type:'upsertTask',taskId:'T1',task:active},'/workspace/project');
    await fleet.apply(workspace,0,'super','lead','lead',{type:'supervisor_claim',taskId:'T1',leaseMs:60000,ownerToken:supervisor});
    const digest=(value)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const initial={type:'run_claim',taskId:'T1',leaseMs:60000,ownerToken:run,supervisorEpoch:1,supervisorOwnerToken:supervisor,expectedStateRevision:1,expectedTaskDigest:digest((await state.get(workspace)).state.tasks.T1)};
    await assert.rejects(fleet.apply(workspace,1,'bad-digest','lead','lead',{...initial,expectedTaskDigest:'0'.repeat(64)}),/changed or is not runnable/);
    await fleet.apply(workspace,1,'run','lead','lead',initial);
    await state.apply(workspace,1,'wait',{type:'upsertTask',taskId:'T1',task},'/workspace/project',1,run,'lead');
    const snapshot=await state.putGateSnapshot({ workspace, expectedRevision: 2, idempotencyKey: 'snap', taskId: 'T1', gate: 'G0_confirm', reviewText: 'Review', leadEpoch: 1, leadOwnerToken: run, checkpoint: true, principal: 'lead' });
    await assert.rejects(state.putGateSnapshot({ workspace, expectedRevision: 2, idempotencyKey: 'snap', taskId: 'T1', gate: 'G0_confirm', reviewText: 'Changed review', leadEpoch: 1, leadOwnerToken: run, checkpoint: true, principal: 'lead' }),/idempotency payload/);
    await fleet.apply(workspace,2,'release-run','lead','lead',{type:'run_release',taskId:'T1',epoch:1,ownerToken:run});
    const approved=await state.approveGate({ workspace, expectedRevision: 2, idempotencyKey: 'approval', taskId: 'T1', gateSnapshotId: snapshot.id, source: 'human', clientProjectRoot: '/workspace/project', principal: 'reviewer' });
    await assert.rejects(state.approveGate({ workspace, expectedRevision: 2, idempotencyKey: 'approval', taskId: 'T1', gateSnapshotId: snapshot.id, source: 'changed', clientProjectRoot: '/workspace/project', principal: 'reviewer' }),/idempotency payload/);
    const restart={...initial,expectedStateRevision:approved.revision,expectedTaskDigest:digest((await state.get(workspace)).state.tasks.T1),checkpointSnapshotId:snapshot.id,checkpointApprovalRevision:approved.revision};
    await assert.rejects(fleet.apply(workspace,3,'bad-restart','lead','lead',{...restart,checkpointSnapshotId:'wrong'}),/checkpoint/);
    await fleet.apply(workspace,3,'restart','lead','lead',restart);
    assert.equal((await state.gateCheckpoint(workspace,'T1')).status,'approved');
    await state.apply(workspace,approved.revision,'progress',{type:'upsertTask',taskId:'T1',task:approved.state.tasks.T1},'/workspace/project',2,run,'lead');
    assert.equal((await state.gateCheckpoint(workspace,'T1')).status,'consumed');
    const intent={workspace,taskId:'T1',epoch:2,ownerToken:run,operationId:'git-op',ref:'refs/heads/main',oldOid:'a'.repeat(40),newOid:'b'.repeat(40)};
    assert.equal((await fleet.prepareGitOperation(intent)).status,'pending');
    await assert.rejects(fleet.withGitFence(intent,async()=>{throw new Error('uncertain');}),/uncertain/);
    assert.equal((await fleet.getGitOperation(intent)).status,'pending');
    await fleet.withGitFence(intent,async ({assertValid,complete})=>{await assertValid();await complete();});
    assert.equal((await fleet.getGitOperation(intent)).status,'complete');
    await fleet.apply(workspace,4,'release-super','lead','lead',{type:'supervisor_release',taskId:'T1',epoch:1,ownerToken:supervisor});
    await assert.rejects(state.apply(workspace,approved.revision,'progress',{type:'upsertTask',taskId:'T1',task:approved.state.tasks.T1},'/workspace/project',2,run,'lead'),/supervisor/);
  } finally {for(const table of ['state_request_fingerprints','state_gate_checkpoints','state_gate_snapshots','state_events','state_idempotency','state_workspaces','fleet_git_operations','fleet_idempotency','fleet_workspaces']) await state.pool.query(`DELETE FROM ${table} WHERE workspace=$1`,[workspace]); await state.close();await fleet.close();}
});
