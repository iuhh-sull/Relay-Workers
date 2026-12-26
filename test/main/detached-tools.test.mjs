import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

async function setup(t){
 const f=await fixture(`
  export {localWorkspace} from './src/application/workspaces.ts';
  export {projectIntent} from './src/application/project-intent.ts';
  export {inputs} from './src/policy.ts';
  export {workspace,writeWorkspace} from './src/permissions/workspaces.ts';
  export {allowedTools,automaticExecution,dynamicExecution} from './src/permissions/live-tools.ts';
  export {workspaceSyncSummary} from './src/runtime/workspace-sync.ts';
 `);
 t.after(f.close);
 const a=f.api,provider='demo';
 const {destination}=a.localWorkspace({op:'list'}).sites.find(s=>s.provider===provider);
 function project(bundle){
  const folder=fs.mkdtempSync(path.join(import.meta.dirname,'tools-'));
  t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
  fs.writeFileSync(path.join(folder,'seed.txt'),'seed');
  let version=0;
  const update=q=>{
   const result=a.localWorkspace({...q,bundle,expected_version:version,operation_id:randomUUID()});
   assert.equal(result.version,version+1);
   version=result.version;
  };
  const save=(access='exec',mode='auto')=>update({op:'save',provider,destination,folder,access,mode});
  const revoke=()=>update({op:'revoke'});
  function task(){
   const {job}=a.projectIntent({bundle,task:'Check the seed'});
   const r=a.create(randomUUID(),job,provider,a.inputs(job));
   r.status='answered';
   a.persist(r);
   return r;
  }
  save();
  return {save,revoke,task};
 }
 function rights(r){
  const tools=a.allowedTools(r);
  assert.equal(tools.read_file,true);
  assert.equal(tools.list_files,true);
  assert.equal(a.dynamicExecution(r,tools),tools.run==='allow');
  return {write:tools.write_file,run:tools.run,automatic:a.automaticExecution(r),sync:a.workspaceSyncSummary(r)?.available??false};
 }
 return {project,rights,read:a.read,api:a};
}

const full={write:true,run:'allow',automatic:true,sync:true};
const detached=(write,run)=>({write,run,automatic:false,sync:false});

for(const [access,mode,write,run] of [
 ['read','auto',false,'off'],
 ['write','auto',true,'off'],
 ['exec','commands',true,'confirm']
])test('旧副本保留收紧后的工具范围，撤权和同名重建不扩权 · '+access+'/'+mode,async t=>{
 const {project,rights,read}=await setup(t);
 const p=project('approved'),old=p.task();
 assert.deepEqual(rights(old),full);
 p.save(access,mode);
 const limited=detached(write,run);
 assert.deepEqual(rights(old),limited);
 p.revoke();
 const revoked=rights(old);
 p.save();
 assert.deepEqual(rights(p.task()),full);
 assert.deepEqual({revoked,rebuilt:rights(old),reloaded:rights(read(old.id))},
  {revoked:limited,rebuilt:limited,reloaded:limited});
});

test('两次撤权分别保留每代副本内的工具范围，不影响独立工作区',async t=>{
 const {project,rights,read}=await setup(t);
 const p=project('approved'),other=project('independent').task();
 const original=p.task();
 p.revoke();
 assert.deepEqual(rights(original),detached(true,'allow'));
 p.save();
 const second=p.task();
 p.save('read');
 assert.deepEqual(rights(second),detached(false,'off'));
 assert.deepEqual(rights(original),detached(true,'allow'));
 p.revoke();
 p.save();
 assert.deepEqual(rights(read(original.id)),detached(true,'allow'));
 assert.deepEqual(rights(read(second.id)),detached(false,'off'));
 assert.deepEqual(rights(p.task()),full);
 assert.deepEqual(rights(other),full);
});

test('两代任务各自保留不同的限制，未在撤权前检查工具也有效',async t=>{
 const {project,rights,read}=await setup(t);
 const p=project('approved'),first=p.task();
 p.save('read');
 p.revoke();
 p.save();
 const second=p.task();
 p.save('exec','commands');
 p.revoke();
 p.save();
 assert.deepEqual(rights(read(first.id)),detached(false,'off'));
 assert.deepEqual(rights(read(second.id)),detached(true,'confirm'));
 assert.deepEqual(rights(p.task()),full);
});

test('更换助手、站点或目的地不恢复旧任务权限，关闭再打开数据库仍有效',async t=>{
 const {project,rights,read,api}=await setup(t);
 const ids=[];
 for(const change of [{assistant_id:'other'},{provider:'other'},{destination:'f'.repeat(64)}]){
  const bundle='switch-'+ids.length,p=project(bundle);
  ids.push(p.task().id);
  p.save('read');
  const w=api.workspace(bundle);
  api.transaction(s=>api.writeWorkspace(s,{...w,...change,version:w.version+1,access:'exec'},w.version));
 }
 api.closeStorage();
 for(const id of ids)assert.deepEqual(rights(read(id)),detached(false,'off'));
});

test('同一次导入中切换助手再切回，撤权保留最后生效的限制',async t=>{
 const {project,rights,read,api}=await setup(t);
 for(const access of ['read','exec']){
  const bundle='roundtrip-'+access,p=project(bundle),old=p.task();
  p.save('exec','commands');
  const change=patch=>{
   const w=api.workspace(bundle);
   api.transaction(s=>api.writeWorkspace(s,{...w,...patch,version:w.version+1},w.version));
  };
  change({assistant_id:'other',mode:'auto'});
  assert.deepEqual(rights(old),detached(true,'confirm'));
  change({assistant_id:'default',access});
  const expected=access==='read'?detached(false,'off'):detached(true,'allow');
  assert.deepEqual(rights(old),expected);
  api.localWorkspace({op:'revoke',bundle,expected_version:4,operation_id:randomUUID()});
  api.closeStorage();
  assert.deepEqual(rights(read(old.id)),expected);
 }
});
