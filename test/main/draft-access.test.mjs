import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

for(const requested of ['read','write','']){
 test('手选已有执行工作区保留普通草稿的权限 · '+(requested||'未指定'),async t=>{
  const f=await fixture(`
   export {localWorkspace} from './src/application/workspaces.ts';
   export {projectIntent,stageProposal} from './src/application/project-intent.ts';
   export {workspace} from './src/permissions/workspaces.ts';
   export {allowedTools} from './src/permissions/live-tools.ts';
  `);
  t.after(f.close);
  const a=f.api,provider='demo',bundle='studio',task='Check the seed';
  const folder=fs.mkdtempSync(path.join(import.meta.dirname,'draft-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  fs.writeFileSync(path.join(folder,'seed.txt'),'seed');

  // Another window authorizes this project while the original draft is open.
  const {job,proposal}=requested?a.projectIntent({folder,bundle,provider,task,access:requested}):{
   job:a.jobInput.parse({task,provider,approved_providers:[provider],classification:'approved-copy',workspace:'isolated-copy'})
  };
  const d=proposal?a.stageProposal(job,proposal):a.create(randomUUID(),job,provider,new Map());
  assert.equal(a.access(d.job),requested);
  assert.equal(a.snapshot(d).size,0);
  const {destination}=a.localWorkspace({op:'list'}).sites.find(s=>s.provider===provider);
  a.localWorkspace({op:'save',folder,bundle,provider,destination,access:'exec',mode:'auto',
   compute:{workspace_cli:true},persistent_default:true,expected_version:0,operation_id:randomUUID()});
  const grant=a.workspace(bundle);
  assert.equal(grant.compute.workspace_cli,true);
  const receipt=a.localWorkspace({op:'use',bundle,expected_version:grant.version,operation_id:randomUUID(),
   draft:{job_id:d.id,revision:d.revision,expected_version:d.event}});
  assert.equal(receipt.job_id,d.id);
  const bound=a.read(d.id),tools=a.allowedTools(bound);
  assert.equal(a.snapshot(bound).get('seed.txt').toString(),'seed');
  assert.deepEqual(a.workspace(bundle),grant);
  assert.equal(a.access(bound.job),requested||'exec');
  assert.equal(bound.job.tools.includes('shell'),!requested);
  assert.equal(bound.job.compute.workspace_cli,!requested);
  assert.equal(bound.compute.workspace_cli,!requested);
  assert.equal(!!bound.job.persistent,!requested);
  assert.equal(tools.read_file,true);
  assert.equal(tools.write_file,requested!=='read');
  assert.equal(tools.run,requested?'off':'allow');
 });
}
