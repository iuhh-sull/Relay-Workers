import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

test('worker_run can authorize one user-supplied folder, start the isolated project, and make added files available on continue',async t=>{
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {localWorkspace} from './src/application/workspaces.ts';
  export {projectAlias,workspace} from './src/permissions/workspaces.ts';
  export {syncAuthorizedProject,workspaceSyncSummary} from './src/runtime/workspace-sync.ts';
  export {snapshot} from './src/state.ts';
 `);
 t.after(f.close);
 const {api}=f,folder=fs.mkdtempSync(path.join(import.meta.dirname,'delegated-project-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
 fs.writeFileSync(path.join(folder,'main.py'),'print("seed")');
 fs.writeFileSync(path.join(folder,'AGENTS.md'),'Follow the local project guidance.');
 fs.writeFileSync(path.join(folder,'auth.txt'),'-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----');
 const request={folder,task:'Check the project and its tests',operation_id:'one-click'};
 const result=api.prepareRun(request);
 assert.equal(result.skipped.unsafe,1);
 assert.equal(api.prepareRun(request).job_id,result.job_id);
 assert.throws(()=>api.prepareRun({...request,task:'different'}),/不一致/);
 assert.equal(result.project_configured,true);
 assert.equal(result.project_proposed,false);
 assert.equal(result.auto_start_requested,true);
 assert.ok(!JSON.stringify(result).includes(folder));
 const id=result.job_id,r=api.read(id),bundle=r.job.bundle,w=api.workspace(bundle);
 assert.equal(w.mode,'auto');
 assert.equal(w.access,'exec');
 assert.equal(w.trust_instructions,true);
 assert.equal(w.include_skills,true);
 assert.deepEqual([...api.snapshot(r).keys()].sort(),['AGENTS.md','main.py']);
 assert.equal(api.workspaceSyncSummary(r).available,true);
 fs.writeFileSync(path.join(folder,'new-source.txt'),'available next turn');
 const synced=api.syncAuthorizedProject(api.read(id),randomUUID(),r.event);
 assert.equal(synced.state,'done');
 assert.equal(synced.added,1);
 assert.equal(api.snapshot(api.read(id)).get('new-source.txt').toString(),'available next turn');
 assert.equal(api.snapshot(api.read(id)).get('main.py').toString(),'print("seed")');
});

test('首次派单固定清单和哈希，审查员权限不会扩大，重试不创建第二个任务',async t=>{
 const f=await fixture(`
  export {prepareRun} from './src/application/run.ts';
  export {config} from './src/task-policy.ts';
  export {workspace} from './src/permissions/workspaces.ts';
  export {snapshot} from './src/state.ts';
 `);
 t.after(f.close);
 const {api}=f,folder=fs.mkdtempSync(path.join(import.meta.dirname,'limited-project-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
 fs.writeFileSync(path.join(folder,'a.txt'),'hello');
 fs.writeFileSync(path.join(folder,'b.txt'),'outside');
 api.config.roles.reviewer='Review only';
 const request={folder,task:'Check the file',role:'reviewer',access:'exec',operation_id:'review-only'};
 assert.throws(()=>api.prepareRun({...request,selected_files:[{file:'a.txt',sha256:'0'.repeat(64)}]}),/变化/);
 const result=api.prepareRun({...request,selected_files:['a.txt']});
 const job=api.read(result.job_id),w=api.workspace(job.job.bundle);
 assert.equal(w.access,'read');
 assert.deepEqual(w.file_scope,['a.txt']);
 assert.deepEqual([...api.snapshot(job).keys()],['a.txt']);
 assert.equal(api.prepareRun({...request,selected_files:['a.txt']}).job_id,result.job_id);
});
