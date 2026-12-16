import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {sandbox,desk,until} from './helpers.mjs';

const provider='xingchi',project='demo1';
const bytes=Buffer.from('不要修改规则。\r\n只做文字统计。\r\n');
const data=bytes.toString('base64'),sha256=createHash('sha256').update(bytes).digest('hex');
const resource='docs/notes.md';
const uploads=[{file:'notes.md',relative_path:resource,data},{file:'notes.md',relative_path:'src/notes.md',data:Buffer.from('原始文件').toString('base64')}];
const pending={task:'检查案例',access:'read',provider,project_id:project,files:uploads};
const chosen={...pending,instruction_ids:['check']};

async function setup(t,demo=false){
 const home=sandbox(t),app=await desk(t,home,demo);
 const {post}=app;
 const write=(action,op,expectedVersion,args)=>post('action',{action,op,assistant_id:'default',expectedVersion,operationId:randomUUID(),...args});
 const {item}=await write('local_extensions','stage',0,{manifest:{kind:'skill',id:'check',description:'示例规范',source:'project',
  files:[resource],sha256,permissions:['read'],version:'1.0.0'}});
 await write('local_extensions','enable',1,{id:'check'});
 const scope={project,provider,resource,tool:'check',digest:item.digest,purpose:'task-instructions',source:'project',operation:'read'};
 const {item:{id}}=await write('local_permissions','request',0,{scope,expiresAt:Date.now()+60000});
 await write('local_permissions','approve',1,{id});
 const revoke=()=>write('local_permissions','revoke',2,{id});
 const detail=id=>post('detail',{id});
 return {...app,detail,revoke,home};
}
test('项目编号只归组，选中说明才注入，两个同名副本保留目录且不打开项目目录',async t=>{
 const {post,state,detail}=await setup(t);
 const pathToInbox=path.join(state,'inbox',project);
 fs.mkdirSync(pathToInbox,{recursive:true});
 fs.writeFileSync(path.join(pathToInbox,'unrelated.txt'),'只在原目录出现');
 const first=await post('new',pending);
 const unselected=await detail(first.id);
 assert.doesNotMatch(unselected.preview,/只做文字统计|unrelated/);
 assert.equal(unselected.project,project);
 assert.equal(unselected.extension_receipts,undefined);
 const request={...chosen,operation_id:randomUUID()};
 const receipt=await post('new',request);
 assert.deepEqual(await post('new',request),receipt);
 await post('new',{...request,instruction_ids:undefined},400);
 await post('new',{...request,project_id:'unrelated'},400);
 const d=await detail(receipt.id);
 assert.equal(d.project,project);
 assert.equal(d.inputs.length,2);
 assert.deepEqual(d.inputs.map(x=>x.file),[resource,'src/notes.md']);
 assert.deepEqual(d.instruction_files,[resource]);
 assert.equal(d.inputs[0].sha256,sha256);
 assert.equal(d.extension_receipts[0].sha256,sha256);
 assert.match(d.preview,/只做文字统计/);
 assert.doesNotMatch(d.preview,/只在原目录出现|unrelated|原始文件/);
 assert.equal(d.usage.turns,0);
 assert.ok((await post('list')).jobs.every(j=>j.project===project));
});
test('工作台相对路径、材料和说明版本必须匹配，拒绝时不创建半份任务',async t=>{
 const {post}=await setup(t);
 const note=uploads[0];
 for(const fields of [
  {project_id:'other'},{project_id:'../other'},{project_id:undefined},{instruction_ids:['other']},
  {instruction_ids:['check','check']},{provider:'keyruo'},
  {files:[{...note,data:Buffer.from('替换').toString('base64')}]},
  {files:[{...note,relative_path:'../notes.md'}]},{files:[{...note,relative_path:'docs/other.md'}]},
  {files:[{...note,relative_path:'/docs/notes.md'}]},{files:[{...note,relative_path:'a\\notes.md'}]},
  {files:[note,{file:'docs',data}]},{files:[{file:'docs',data},note]},
  {files:[note,{...note,relative_path:'DOCS/notes.md'}]}
 ])await post('new',{...chosen,...fields},400);
 assert.equal((await post('list')).jobs.length,0);
});
test('已撤销的说明不可发送或重放，排队保留等待原因，移除关联副本后可继续确认',async t=>{
 const {post,revoke,detail}=await setup(t);
 const first=await post('new',chosen);
 const second=await post('new',{...chosen,schedule:{depends_on:[first.id]}});
 const d=await detail(first.id);
 await revoke();
 await post('confirm',{id:first.id,revision:d.revision},400);
 const waiting=(await post('action',{action:'worker_queue',op:'jobs'})).jobs.find(x=>x.job_id===second.id);
 assert.ok(waiting.wait_reasons.includes('project_instructions'));
 for(const id of [first.id,second.id]){
  const blocked=await detail(id);
  assert.match(blocked.scope_conflict,/项目说明/);
  assert.equal(blocked.preview,undefined);
  const narrow={action:'local_task_scope',op:'narrow',job_id:id,revision:blocked.revision,expected_version:blocked.event,
   level:'read',files:['src/notes.md'],search:false,operation_id:randomUUID()};
  await post('action',{...narrow,files:[resource]},400);
  const ack=await post('action',narrow);
  const fresh=await detail(id);
  assert.deepEqual(ack.files,['src/notes.md']);
  assert.equal(fresh.scope_conflict,undefined);
  assert.equal(fresh.extension_receipts,undefined);
  assert.equal(fresh.project,project);
  assert.doesNotMatch(fresh.preview??'',/docs|只做文字统计/);
  assert.deepEqual(fresh.inputs.map(x=>x.file),['src/notes.md']);
  assert.equal(fresh.usage.turns,0);
 }
});
test('在线撤销项目说明后可取回上轮结果，禁止直发、队首投递与终端按键',async t=>{
 const {post,revoke,detail}=await setup(t,true);
 const {id}=await post('new',{...chosen,access:'write'});
 await post('confirm',{id,revision:1});
 const d=await until(async()=>{const d=await detail(id);return d.status==='answered'&&d});
 await revoke();
 const blocked=await until(async()=>{const d=await detail(id);return d.scope_conflict&&d.event>0&&d});
 assert.equal(blocked.status,'answered');
 assert.equal(blocked.live,true);
 assert.equal(blocked.reply,1);
 assert.equal(blocked.answer,d.answer);
 const item=d.files.find(f=>f.file==='summary.md');
 const file=await post('artifact',{id,reply:d.reply,file:item.file,sha256:item.sha256});
 assert.ok(file.length>0);
 const args={id,text:'新要求',expected_version:blocked.event,operation_id:randomUUID()};
 await post('draft',args,400);
 const latest=await detail(id);
 const queued=await post('action',{action:'worker_enqueue',job_id:id,message:'新要求',expected_version:latest.event,operation_id:randomUUID()});
 await post('draft',{...args,messageId:queued.message_id,operation_id:randomUUID(),expected_version:queued.version},400);
 const owner=randomUUID();
 const {generation}=await post('control',{id,op:'acquire',owner});
 await post('keys',{id,owner,generation,input:'x'},400);
 await post('control',{id,op:'release',owner,generation});
 const end=await detail(id);
 assert.equal(end.queue.length,1);
 assert.equal(end.usage.attempts,d.usage.attempts);
 assert.equal(end.live,true);
});
