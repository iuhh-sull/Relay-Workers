import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';
import {parsePruneCli} from '../../src/interfaces/cli.ts';

test('diskUsage 与 pruneStorage 默认 Dry-Run，保护活跃/归档/被依赖任务，安全回收过期旧单和孤立素材',async t=>{
 const f=await fixture(`
  export {diskUsage,pruneStorage} from './src/application/disk.ts';
  export {deskAction} from './src/application/workbench.ts';
  export {localHistory} from './src/application/history.ts';
  export {recordState} from './src/storage/history.ts';
  export {dir} from './src/sessions/events.ts';
  export {prepareRun} from './src/application/run.ts';
  export {workspace} from './src/permissions/workspaces.ts';
 `);
 t.after(f.close);
 const {diskUsage,pruneStorage,deskAction,localHistory,recordState,dir,store,persist,prepareRun,workspace}=f.api;
 const make=f.make;
 const now=Date.now();
 const oldAt=now-20*86400_000;

 const makeJob=(status,updated,extra={})=>{
  const r=make();
  r.status=status;
  Object.assign(r,extra);
  persist(r);
  store().db.prepare('UPDATE tasks SET updated=? WHERE id=?').run(updated,r.id);
  const jobDir=dir(r.id);
  fs.mkdirSync(jobDir,{recursive:true});
  fs.writeFileSync(path.join(jobDir,'blob.bin'),Buffer.alloc(4096,1));
  return r;
 };

 // Protected tasks
 const liveRunning=makeJob('running',oldAt);
 const oldCompleted=makeJob('completed',oldAt);
 const oldArchived=makeJob('closed',oldAt);
 localHistory({op:'archive',job_id:oldArchived.id,record_version:recordState(store(),oldArchived.id).record_version});

 const dependedClosed=makeJob('closed',oldAt);
 const liveDependent=makeJob('queued',now,{schedule:{depends_on:[dependedClosed.id],requirement:'completed',priority:0}});
 assert.ok(liveDependent.id);

 // Fresh closed (kept by keep_latest=1 and within_retention_days)
 const freshClosed=makeJob('closed',now-1000);

 // Prunable old tasks
 const oldClosed=makeJob('closed',oldAt-1000);
 const oldFailed=makeJob('failed',oldAt-2000);
 const oldCancelled=makeJob('cancelled',oldAt-3000);

 // Assets: one referenced by oldCompleted, one genuine orphan older than 60s
 const assetsDir=path.join(f.api.state,'assets-v1');
 fs.mkdirSync(assetsDir,{recursive:true});
 const refKey='a'.repeat(64),orphanKey='b'.repeat(64);
 const refFile=path.join(assetsDir,refKey+'.bin');
 const orphanFile=path.join(assetsDir,orphanKey+'.bin');
 fs.writeFileSync(refFile,Buffer.alloc(2048,2));
 fs.writeFileSync(orphanFile,Buffer.alloc(3072,3));
 const past=new Date(now-120_000);
 fs.utimesSync(orphanFile,past,past);
 store().db.prepare('INSERT OR IGNORE INTO meta VALUES(?,?)').run(`asset:ref:${oldCompleted.id}:${refKey}`,'1');

 // 1. diskUsage read-only breakdown
 const usage=diskUsage();
 assert.equal(usage.jobs_count,9);
 assert.equal(usage.assets_count,2);
 assert.equal(usage.orphan_assets_count,1);
 assert.equal(usage.orphan_assets_bytes,3072);
 assert.ok(usage.jobs_bytes>=9*4096);
 assert.ok(usage.sqlite_bytes>0);

 // 2. Default dry-run removes nothing
 const dry=pruneStorage({days:14,keep_latest:1});
 assert.equal(dry.dry_run,true);
 assert.deepEqual(dry.pruned_jobs,[]);
 assert.equal(dry.orphan_assets_removed,0);
 assert.deepEqual(dry.candidate_jobs.map(j=>j.job_id).sort(),[oldClosed.id,oldFailed.id,oldCancelled.id].sort());
 assert.equal(dry.orphan_assets_skipped_reason,'active_tasks_present');
 assert.ok(fs.existsSync(dir(oldClosed.id)));
 assert.ok(fs.existsSync(orphanFile));

 // Verify skipped reasons include archive, keep_latest, depended-on
 const reasons=new Map(dry.skipped_jobs.map(s=>[s.job_id,s.reason]));
 assert.equal(reasons.get(freshClosed.id),'keep_latest');
 assert.equal(reasons.get(oldArchived.id),'archived');
 assert.equal(reasons.get(dependedClosed.id),'referenced_by_active_task');

 // 3. Apply while active tasks exist: prunes only eligible old closed/failed/cancelled, skips orphan asset sweep
 const firstApply=pruneStorage({days:14,keep_latest:1,apply:true});
 assert.equal(firstApply.dry_run,false);
 assert.deepEqual(firstApply.pruned_jobs.sort(),[oldClosed.id,oldFailed.id,oldCancelled.id].sort());
 assert.equal(firstApply.orphan_assets_removed,0);
 assert.equal(firstApply.orphan_assets_skipped_reason,'active_tasks_present');
 assert.equal(fs.existsSync(dir(oldClosed.id)),false);
 assert.equal(fs.existsSync(dir(oldFailed.id)),false);
 assert.equal(fs.existsSync(dir(oldCancelled.id)),false);
 // All protected jobs untouched
 for(const keep of [liveRunning,oldCompleted,oldArchived,dependedClosed,liveDependent,freshClosed]){
  assert.ok(fs.existsSync(dir(keep.id)),keep.status);
 }
 assert.ok(fs.existsSync(refFile));
 assert.ok(fs.existsSync(orphanFile));

 // 4. Once no active tasks remain, orphan asset sweep removes only unreferenced orphan .bin
 liveRunning.status='closed';persist(liveRunning);
 liveDependent.status='closed';persist(liveDependent);
 const secondApply=pruneStorage({days:365,keep_latest:50,apply:true});
 assert.equal(secondApply.orphan_assets_removed,1);
 assert.equal(fs.existsSync(orphanFile),false);
 assert.equal(fs.existsSync(refFile),true);

 // 5. Optional trust_instructions on worker_run
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'trust-test-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
 fs.writeFileSync(path.join(folder,'main.py'),'print(1)');
 const untrusted=prepareRun({folder,bundle:'untrusted_repo',task:'Review safely',trust_instructions:false});
 assert.ok(untrusted.job_id);
 assert.equal(workspace('untrusted_repo').trust_instructions,false);
 // Conflicting trust_instructions on existing workspace rejected; omitting or matching accepted
 assert.throws(()=>prepareRun({bundle:'untrusted_repo',task:'Expand trust',trust_instructions:true}),/信任项目说明/);
 assert.ok(prepareRun({bundle:'untrusted_repo',task:'Reuse same',trust_instructions:false}).job_id);
 assert.ok(prepareRun({bundle:'untrusted_repo',task:'Reuse default'}).job_id);
 // Default remains true for new workspaces
 const folder2=fs.mkdtempSync(path.join(import.meta.dirname,'trust-default-'));
 t.after(()=>fs.rmSync(folder2,{recursive:true,force:true}));
 fs.writeFileSync(path.join(folder2,'main.py'),'print(2)');
 prepareRun({folder:folder2,bundle:'trusted_default',task:'Default trust'});
 assert.equal(workspace('trusted_default').trust_instructions,true);

 // 6. CLI prune arg parsing & workbench local_disk route (stripping op before strict pruneSchema)
 const viaWorkbench=await deskAction({action:'local_disk',op:'prune',apply:false});
 assert.equal(viaWorkbench.dry_run,true);
 assert.ok(Array.isArray(viaWorkbench.candidate_jobs));
 const usageViaWorkbench=await deskAction({action:'local_disk',op:'usage'});
 assert.equal(typeof usageViaWorkbench.total_bytes,'number');
 assert.deepEqual(parsePruneCli(['--days','30','--keep-latest','5','--apply','--no-orphan-assets']),
  {days:30,keep_latest:5,apply:true,orphan_assets:false});
 assert.throws(()=>parsePruneCli(['--days','abc']));
 assert.throws(()=>parsePruneCli(['extra']));
});
