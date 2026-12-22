import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readdirSync} from 'node:fs';
import path from 'node:path';
import {desk,sandbox,until} from './helpers.mjs';

const base={task:'核对所选数字',provider:'xingchi',access:'exec'};
const file=(name,value)=>({file:name,data:Buffer.from(value).toString('base64')});
const files=[file('public.csv','11,23'),file('optional.txt','42')];
const lookup=operation_id=>({action:'local_submission_receipt',operation_id});

test('本机演练按确认时选择的语言生成答复与下载，不影响另一任务',async t=>{
 const env=sandbox(t);
 let {post,stop}=await desk(t,env);
 for(const en of [true,false]){
  const {id}=await post('new',{...base,task:'11 + 17 + 29',role:'general'});
  const details=()=>post('detail',{id});
  const {revision}=await details();
  await post('confirm',{id,revision,...(en?{demo_locale:'en'}:{})});
  const result=await until(async()=>{const d=await details();return d.status==='answered'&&d});
  assert.match(result.answer,en?/Total 57\./:/合计 57/);
  if(en)assert.doesNotMatch(result.answer,/\p{Script=Han}/u);
  const {sha256}=result.files.find(x=>x.file==='summary.md');
  const file=await post('artifact',{id,reply:1,file:'summary.md',sha256});
  assert.equal(file.toString('utf8'),'# '+result.answer+'\n');
  if(en){
   const message='3 + 5';
   const sent=await post('action',{action:'worker_enqueue',job_id:id,message,operation_id:randomUUID(),expected_version:result.event});
   await stop();
   ({post,stop}=await desk(t,env));
   const before=await details();
   await post('draft',{id,text:message,messageId:sent.message_id,operation_id:randomUUID(),expected_version:before.event});
   const next=await until(async()=>{const d=await details();return d.reply===2&&d.status==='answered'&&d});
   assert.match(next.answer,/Total 8\./);
   assert.doesNotMatch(next.answer,/\p{Script=Han}/u);
  }
  await post('close',{id});
  await until(async()=>(await details()).status==='completed');
 }
});

test('工作台创建回执绑定操作、选定副本和调度参数，多页重试与重启均无重复',async t=>{
 const env=sandbox(t),first=await desk(t,env,false);
 const operation_id=randomUUID(),q={...base,files,operation_id};
 assert.deepEqual(await first.post('action',lookup(operation_id)),{operation_id,state:'unknown'});
 const results=await Promise.all(Array.from({length:5},()=>first.post('new',q)));
 const [receipt]=results;
 assert.ok(receipt.id);
 assert.ok(results.every(r=>r.id===receipt.id&&r.operation_id===operation_id));
 assert.deepEqual(await first.post('action',lookup(operation_id)),receipt);
 for(const changed of [{task:'另一个要求'},{schedule:{}},{files:[...files].reverse()},
    {files:[file('public.csv','2,3'),files[1]]},{access:'read'},{search:true}]){
  assert.match((await first.post('new',{...q,...changed},400)).error,/不一致/);
 }
 await first.stop();
 const second=await desk(t,env,false);
 assert.deepEqual(await second.post('new',q),receipt);
 assert.deepEqual(await second.post('action',lookup(operation_id)),receipt);
 assert.deepEqual(readdirSync(path.join(second.state,'jobs')),[receipt.id]);
 assert.equal((await second.post('detail',receipt)).status,'awaiting_confirmation');
});

test('带副本及候选站的排队任务可逐项缩小权限，保留依赖和剩余字节预算',async t=>{
 const {post}=await desk(t,sandbox(t),false);
 const parent=await post('new',{...base,access:'text'});
 const schedule={group:'审核',priority:5,depends_on:[parent.id]};
 const q={...base,files,search:true,fallback:true,backup:'keyruo',operation_id:randomUUID(),schedule};
 const r=await post('new',q);
 const before=await post('detail',r);
 assert.equal(before.status,'queued');
 assert.equal(before.inputs.length,2);
 assert.equal(before.preview,undefined);
 const list=async()=>(await post('action',{action:'worker_queue',op:'jobs'})).jobs.find(j=>j.job_id===r.id);
 assert.equal((await list()).schedule.input_bytes,7);
 const stamp={action:'local_task_scope',job_id:r.id,revision:before.revision,expected_version:before.event};
 const selected=before.inputs[0];
 assert.equal((await post('action',{...stamp,op:'preview',file:selected.file,sha256:selected.sha256})).text,'11,23');
 const narrow={...stamp,op:'narrow',operation_id:randomUUID(),level:'read',files:[selected.file],search:false,keep_backup:false};
 const receipt=await post('action',narrow);
 assert.deepEqual(await post('action',narrow),receipt);
 const after=await post('detail',r);
 assert.equal(after.level,'read');
 assert.equal(after.network,'disabled');
 assert.deepEqual(after.inputs,[selected]);
 assert.equal(after.task_scope.fallback,false);
 assert.deepEqual(after.task_scope.approved_providers,['xingchi']);
 assert.deepEqual((await list()).schedule,{...schedule,input_bytes:5});
 assert.ok((await list()).wait_reasons.includes('dependency'));
 await post('action',{...narrow,operation_id:randomUUID(),expected_version:after.event,revision:after.revision,level:'exec'},400);
 await post('confirm',{...r,revision:after.revision,expected_version:after.event},400);
 assert.deepEqual(await post('new',q),r);
 assert.deepEqual((await post('detail',r)).inputs,[selected]);
});

test('无效排队请求不留任务，依赖完成后仅本人确认的副本进入演练',async t=>{
 const {post,state}=await desk(t,sandbox(t));
 const parent=await post('new',{...base,access:'text'});
 const operation_id=randomUUID();
 for(const schedule of [{depends_on:[randomUUID()]},{priority:12},{deadline:42},{depends_on:[parent.id,parent.id]}])
  await post('new',{...base,operation_id,schedule,files},400);
 assert.deepEqual(readdirSync(path.join(state,'jobs')),[parent.id]);
 assert.equal((await post('action',lookup(operation_id))).state,'unknown');
 const child=await post('new',{...base,files,schedule:{depends_on:[parent.id]},operation_id});
 const first=await post('detail',child);
 await post('action',{action:'local_task_scope',op:'narrow',job_id:child.id,expected_version:first.event,
   revision:first.revision,operation_id:randomUUID(),files:[files[0].file],level:'read',search:false});
 const confirm=async r=>{
  const d=await post('detail',r);
  await post('confirm',{id:r.id,revision:d.revision,expected_version:d.event});
 };
 await confirm(parent);
 await until(async()=>(await post('detail',child)).status==='awaiting_confirmation');
 const ready=await post('detail',child);
 assert.equal(ready.usage.turns,0);
 assert.deepEqual(ready.inputs.map(f=>f.file),['public.csv']);
 await confirm(child);
 const answer=await until(async()=>{const d=await post('detail',child);return d.status==='answered'&&d.answer});
 assert.match(answer,/合计 34/);
});

test('排队单跨 MCP 和工作台按原答复接受，撤回后旧确认失效，改回接受也需本人重新启动',async t=>{
 const env=sandbox(t),app=await desk(t,env);
 const {post}=app;
 const {mcp}=await import('./helpers.mjs');
 const call=await mcp(t,env,app.server);
 const {id}=await post('new',{task:'只给前一位的材料 80',provider:'xingchi'});
 const detail=id=>post('detail',{id});
 const confirm=(r,code)=>post('confirm',{id:r.job_id,revision:r.revision,expected_version:r.event},code);
 await confirm(await detail(id));
 await until(async()=>(await detail(id)).status==='answered');
 const child=await call('worker_enqueue',{operation_id:randomUUID(),expected_version:0,
  job:{task:'下一阶段 50',classification:'public',provider:'xingchi',approved_providers:['xingchi']},
  requirement:'accepted',depends_on:[id]});
 const next=()=>detail(child.job_id);
 const decide=async decision=>{
  const d=await detail(id);
  const base={job_id:id,expected_version:d.event,reply:d.reply,action:'local_acceptance'};
  const preview=await post('action',{...base,op:'preview'});
  return post('action',{...base,op:'decide',operation_id:randomUUID(),proof:preview.proof,decision});
 };
 assert.equal((await next()).dependencies.items[0].reason,'dependency_accepted');
 await decide('accepted');
 const waiting=()=>until(async()=>{const d=await next();return d.status==='awaiting_confirmation'&&d});
 const first=await waiting();
 assert.doesNotMatch(first.preview,/前一位|80/);
 assert.equal(first.usage.turns,0);
 assert.equal(first.dependencies.items[0].reason,undefined);
 await decide('changes_requested');
 await confirm(first,400);
 await until(async()=>(await next()).status==='queued');
 await decide('accepted');
 const second=await waiting();
 assert.ok(second.revision>first.revision);
 await confirm(first,400);
 await confirm(second);
 await until(async()=>(await next()).status==='answered');
 assert.match((await next()).answer,/合计 50/);
 assert.equal((await next()).reply,1);
});
