import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import os from "node:os";
import { runInNewContext } from "node:vm";
import { createPersistentStore } from "../src/adapter/store-factory.js";
import { captureWorkspaceSnapshot, rollbackToSnapshot } from "../src/runtime/workspace-diff.js";
import { exportTaskPassport, importTaskPassport } from "../src/runtime/task-passport.js";
import { taskClear, taskRestore } from "../src/tools/handlers.js";
import { createAdminActions } from "../src/adapter/admin-actions.js";
import { afterTaskCreate } from "../src/adapter/lifecycle-actions.js";
import { runStagePreGate, successorCheckpoints } from "../src/adapter/stage-pipeline.js";
import { computeDiffFingerprint } from "../src/runtime/verification-intel.js";

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mentor-b1-"));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const ws = path.join(root, "ws"), stateDir = path.join(root, "state");
  await fs.mkdir(ws);
  await fs.mkdir(stateDir);
  const opts = {workspaceRoot:ws, stateDir, taskId:"b1"};
  const task = {id:"b1", workspaceRoot:ws, objective:"verify", phase:"active", revision:1,
    enabled:true, planVersion:1, approvedPlanVersion:1, stages:[], criteria:[], nodeRuns:[]};
  let current = task;
  const store = {get:()=>current, set:v=>current=v, restoreMemory:v=>current=v, settings:{stateDir}};
  const snap = () => captureWorkspaceSnapshot({...opts, saveBlobs:true});
  const write = (name,value) => fs.writeFile(path.join(ws,name),value);
  const pack = async () => {
    const out = await exportTaskPassport({task,stateDir});
    assert.ok(out.ok,out.message);
    return out.passport;
  };
  const load = (passport,extra={}) => importTaskPassport({...opts,passport,targetStore:store,targetSessionId:"dest",...extra});
  const change = () => createAdminActions({}).tryHandleMainOnlyAction("mentor_workspace_set",{workspaceRoot:ws},{store,task:store.get()});
  const policy = async data => {
    await fs.mkdir(path.join(ws,".mentor"),{recursive:true});
    await write(".mentor/policy.json",JSON.stringify(data));
  };
  return {ws,stateDir,task,store,snap,write,pack,load,change,policy,
    rollback:targetSnapshot=>rollbackToSnapshot({...opts,targetSnapshot,force:true})};
}

test("B1-01 changed ignore scope blocks forced rollback",async t=>{
  const f=await setup(t);
  await f.write("old","keep");
  const base=await f.snap();
  await f.write(".mentorignore","old");
  assert.equal((await f.rollback(base)).reason,"rollback-ignore-scope-changed");
  assert.equal(await fs.readFile(path.join(f.ws,"old"),"utf8"),"keep");
});

test("B1-02 failed restore retains every new file",async t=>{
  const f=await setup(t);
  await f.write("old","before");
  const base=await f.snap();
  await f.write("old","after");
  for(const n of ["new1","new2"]) await f.write(n,n);
  const rename=fs.rename;
  const mock=t.mock.method(fs,"rename",async (a,b)=>{
    if(b===path.join(f.ws,"old")) throw new Error("injected restore failure");
    return rename(a,b);
  });
  syncBuiltinESMExports();
  try {
    const r=await f.rollback(base);
    assert.equal(r.reason,"rollback-partial-failure");
    assert.deepEqual(r.deletedFiles,[]);
    for(const n of ["new1","new2"]) assert.equal(await fs.readFile(path.join(f.ws,n),"utf8"),n);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("B1-03 stale store cannot delete concurrent write",async t=>{
  const {task,stateDir}=await setup(t);
  const a=createPersistentStore(stateDir,null), b=createPersistentStore(stateDir,null);
  a.set(task);
  await a.flushStrict();
  await assert.rejects(b.removePersisted(),{code:"E_REVISION_CONFLICT"});
  assert.equal(JSON.parse(await fs.readFile(a.stateFile,"utf8")).id,task.id);
});

test("B1-04 same ID downgrade requires archive and explicit replacement",async t=>{
  const f=await setup(t), p=await f.pack();
  f.store.set({...f.task,revision:3,ownershipGeneration:4});
  for(const options of [{},{replaceActive:true}]) assert.equal((await f.load(p,options)).reason,"stale-passport");
  let archived;
  assert.ok((await f.load(p,{replaceActive:true,archiveExisting:s=>{archived=s.get();}})).ok);
  assert.equal(archived.revision,3);
  assert.equal(f.store.get().revision,4);
  assert.equal(f.store.get().ownershipGeneration,5);
});

test("B1-05 strict flush failure restores original memory",async t=>{
  const f=await setup(t);
  f.store.flushStrict=async()=>{throw Error("disk");};
  assert.equal((await f.load(await f.pack())).reason,"passport-write-failed");
  assert.equal(f.store.get(),f.task);
});

test("B1-06 workspace switch refuses accepted and reported work",async t=>{
  const f=await setup(t);
  f.task.workspaceRoot=f.stateDir;
  for(const run of [{status:"accepted"},{status:"rework",reports:[{}]}]){
    f.task.nodeRuns=[run];
    await assert.rejects(f.change(),{code:"E_ILLEGAL_TRANSITION"});
  }
  f.task.nodeRuns=[];
  f.task.stageCheckpoints={old:{}};
  f.task.lastDiffAudits={old:{}};
  assert.ok((await f.change()).ok);
  assert.deepEqual(Object.keys(f.store.get().stageCheckpoints),["__task__"]);
  assert.deepEqual(f.store.get().lastDiffAudits,{});
});

test("B1-07 passport retains and merges policy",async t=>{
  const f=await setup(t);
  f.task.repoPolicy={minRigor:"strict",requireApproval:true,protectedPaths:["a"]};
  const p=await f.pack();
  assert.deepEqual(p.task.repoPolicy,f.task.repoPolicy);
  await f.policy({minRigor:"standard",protectedPaths:["b"]});
  f.store.set(null);
  assert.ok((await f.load(p)).ok);
  const policy=f.store.get().repoPolicy;
  assert.equal(policy.minRigor,"strict");
  assert.equal(policy.requireApproval,true);
  assert.deepEqual(policy.protectedPaths.sort(),["a","b"]);
});

test("B1-08 initial and switched snapshots respect policy",async t=>{
  const f=await setup(t);
  await f.policy({ignorePaths:["cache"]});
  await afterTaskCreate({store:f.store,args:{},r:{value:{}},registry:{},ctx:{}});
  assert.deepEqual(f.store.get().stageCheckpoints.__task__.ignorePatterns,["cache"]);
  f.store.set({...f.task,workspaceRoot:f.stateDir});
  assert.ok((await f.change()).ok);
  assert.deepEqual(f.store.get().stageCheckpoints.__task__.ignorePatterns,["cache"]);
});

async function gate(f,id){
  return (await runStagePreGate({store:f.store,task:f.task,args:{stageId:id,attempt:2},human:false,cfg:{stateDir:f.stateDir}})).hostDiffResult;
}

test("B1-09 same display diff different snapshot passes zero delta guard",async t=>{
  const f=await setup(t);
  f.task.stages=[{id:"a",writePaths:["file.txt"]}];
  f.task.stageCheckpoints={a:await f.snap()};
  await f.write("file.txt","hello");
  const r=await gate(f,"a");
  const prev={diffFingerprint:computeDiffFingerprint(r.unifiedDiff,r.allChangedFiles),currentSnapshot:r.currentSnapshot};
  f.task.lastDiffAudits={a:prev};
  await assert.rejects(gate(f,"a"),{code:"E_PRECHECK_FAILED"});
  prev.currentSnapshot={...r.currentSnapshot,manifestDigest:"different"};
  assert.equal((await gate(f,"a")).unifiedDiff,r.unifiedDiff);
});

test("B1-10 obsolete draft excluded from evidence",async t=>{
  const f=await setup(t);
  await f.write("draft.txt","draft");
  await f.write("final.txt","final");
  f.task.nodeRuns=[{stageId:"a",status:"accepted",reports:["draft.txt","final.txt"].map(file=>({evidenceFiles:[{file}]}))}];
  await fs.unlink(path.join(f.ws,"draft.txt"));
  const p=await f.pack();
  assert.deepEqual(Object.keys(p.evidenceFingerprints),["final.txt"]);
  assert.ok((await f.load(p)).ok);
});

test("B1-11 archive passport restores paused state",async t=>{
  const f=await setup(t);
  Object.assign(f.task,{phase:"paused",pauseReason:"user",prePausePhase:"active"});
  assert.ok(taskClear(f.store,{}).ok);
  Object.assign(f.task,f.store.get());
  const p=await f.pack();
  f.store.set(null);
  assert.ok((await f.load(p)).ok);
  assert.equal(f.store.get().preArchivePhase,"paused");
  assert.equal(f.store.get().preArchivePauseReason,"user");
  assert.ok(taskRestore(f.store,{}).ok);
  assert.equal(f.store.get().phase,"paused");
  assert.equal(f.store.get().prePausePhase,"active");
});

test("B1-12 dependency baseline excludes independent sibling",async t=>{
  const f=await setup(t);
  f.task.stages=[{id:"a"},{id:"b"},{id:"c",dependsOn:["a"]},{id:"d",dependsOn:["a","b"]}];
  await f.write("a.txt","a");
  const a=await f.snap();
  await f.write("b.txt","b");
  const b=await f.snap();
  f.task.nodeRuns=["a","b"].map(stageId=>({stageId,status:"accepted"}));
  f.task.lastDiffAudits={a:{currentSnapshot:a},b:{currentSnapshot:b}};
  assert.deepEqual(successorCheckpoints(f.task,"a",a),{c:a});
  const r=await gate(f,"c");
  assert.equal(r.audit.baselineId,a.id);
  assert.deepEqual(r.allChangedFiles.map(x=>x.path),["b.txt"]);
});

async function fragment(name,start,end,context){
  const text=await fs.readFile(new URL("../src/client/"+name+".js",import.meta.url),"utf8");
  const i=text.indexOf(start),j=text.indexOf(end,i);
  assert.ok(i>=0 && j>i);
  return runInNewContext(text.slice(i,j)+"\n"+context.expression,context);
}

test("B1-13 quote selects only unique visible composer",async ()=>{
  class Area {
    value="draft";
    getClientRects(){return [1];}
    closest(){return null;}
    dispatchEvent(){}
  }
  for(const count of [0,1,2]){
    let copied;
    const areas=Array.from({length:count},()=>new Area());
    const r=await fragment("04-mindmap-studio","async function quoteTextToComposer","function MindMapView",{
      expression:'quoteTextToComposer("quote")',HTMLTextAreaElement:Area,Event,
      document:{querySelectorAll:()=>areas},getComputedStyle:()=>({visibility:"visible"}),
      navigator:{clipboard:{writeText:v=>{copied=v;}}}
    });
    assert.equal(r.mode,count===1?"composer":"clipboard");
    assert.equal(copied,count===1?undefined:"quote");
    for(const a of areas) assert.equal(a.value,count===1?"draft\nquote":"draft");
  }
});

test("B1-14 tab switch closes appearance before selection",async ()=>{
  const calls=[];
  await fragment("07-shell-and-entry","const setTab =","const [closingId",{
    expression:'setTab("issues")',setShowAppearance:v=>calls.push(v),selectTab:v=>calls.push(v)
  });
  assert.deepEqual(calls,[false,"issues"]);
});

test("B1-15 fit uses both axes without legacy floor",async ()=>{
  for(const [width,height,want] of [[1000,100,0.478],[100,1000,0.4],[100,100,1]]){
    assert.equal(await fragment("04-mindmap-studio","const autoZoom =","const zoom = manualZoom",{
      expression:"autoZoom",layout:{width,height},viewWidth:500,viewHeight:400
    }),want);
  }
});

