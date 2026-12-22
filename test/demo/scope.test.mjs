import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';
import {desk,mcp,sandbox,until} from './helpers.mjs';

const encode=(file,text)=>({file,data:Buffer.from(text).toString('base64')});
const sample=encode('sample.csv','3,5,7');
const unrelated=encode('ignored.csv','400,500');
const req={task:'统计样本中的数字',provider:'xingchi',role:'developer',access:'write'};
const operation=expected_version=>({operation_id:randomUUID(),expected_version});
const approve=d=>({id:d.job_id,revision:d.revision,expected_version:d.event});
const scope=(d,fields)=>({action:'local_task_scope',job_id:d.job_id,revision:d.revision,expected_version:d.event,...fields});
const narrow=(d,files,level)=>scope(d,{op:'narrow',files,level,search:false,keep_backup:false,operation_id:randomUUID()});

test('本人派单五档范围，模型配置复用，文件和执行权限逐单隔离',async t=>{
 const ctx=sandbox(t),{post}=await desk(t,ctx,false);
 const assistant_id='建模助理';
 const config=await post('action',{action:'assistant_create',assistant_id,values:{model:'gpt-6.3-astra',model_reasoning_effort:'persistent'},...operation(0)});
 const input={...req,assistant_id,config_version:config.version};
 const actions=['text','research','read','write','exec'];
 for(const access of actions){
  const copy=['read','write','exec'].includes(access);
  const {id}=await post('new',{...input,access,files:copy?[sample]:[],timeout:90,max_turns:12,token_budget:10000});
  const d=await post('detail',{id});
  assert.equal(d.status,'awaiting_confirmation');
  assert.equal(d.assistant_id,assistant_id);
  assert.equal(d.model,'gpt-6.3-astra');
  assert.equal(d.effort,'persistent');
  assert.equal(d.level,copy?access:'');
  assert.equal(d.task_scope.timeout,90);
  assert.equal(d.task_scope.max_turns,12);
  assert.equal(d.task_scope.token_budget,10000);
  assert.equal(d.network,access==='research'?'public-search':'disabled');
  assert.deepEqual(d.inputs.map(f=>f.file),copy?['sample.csv']:[]);
  assert.equal(d.preview.includes('sample.csv'),copy);
  assert.equal(d.tools.includes('shell'),access==='exec');
  assert.equal(d.tools.includes('filesystem'),copy);
  assert.equal(d.usage.turns,0);
  assert.equal(d.task_scope.fallback,false);
  if(access==='research'){
   await post('action',narrow(d,[],'text'));
   const text=await post('detail',{id});
   assert.equal(text.network,'disabled');assert.deepEqual(text.tools,[]);
  }
  await post('cancel',{id});
 }
 for(const input of [{access:'read'},{access:'research',files:[sample]},{access:'text',files:[sample]},
  {access:'write',role:'reviewer'},{access:'exec',role:'reviewer'},{access:'exec',files:[sample,sample]},
  {access:'write',files:[encode('data/extra','9')]},
  {access:'exec',fallback:true},{access:'exec',files:[{...sample,path:'project'}]},{access:'not-a-permission'}])
  await post('new',{...req,...input},400);
 const pending=await post('new',{...req,access:'write',files:[encode('test.txt','password=demo-value')]});
 assert.equal(pending.id,undefined);
 assert.equal(pending.copy_review.items[0].reason,'credentials');
 assert.equal(pending.copy_review.items[0].lines[0].text,'password=demo-value');
});

test('可信 MCP 按清单派给独立助手，只读只取指定文件，同目录未选文件不进入预览',async t=>{
 const ctx=sandbox(t),{post,state,server}=await desk(t,ctx,false);
 const call=await mcp(t,ctx,server);
 const dir=path.join(state,'inbox','approved');
 fs.mkdirSync(path.join(dir,'models'),{recursive:true});
 fs.writeFileSync(path.join(dir,'models','public.csv'),'2,4,6');
 fs.writeFileSync(path.join(dir,'excluded.txt'),'unrelated-synthetic');
 // A full bundle would reject this entry. Selection must avoid opening it.
 fs.writeFileSync(path.join(dir,'.private-example'),'never-included');
 const assistant_id='模型执行助手';
 await call('assistant_create',{assistant_id,values:{model_reasoning_effort:'persistent',model:'gpt-6.3-astra'},...operation(0)});
 const file='models/public.csv',sha256=createHash('sha256').update('2,4,6').digest('hex');
 const j={task:'计算已选样本的均值',provider:'xingchi',approved_providers:['xingchi'],assistant_id,role:'developer',
  classification:'approved-copy',workspace:'isolated-copy',tools:['filesystem'],file_access:'read',bundle:'approved',selected_files:[{file,sha256}]};
 const r=await call('worker_spawn',{...j,...operation(0)});
 const d=await post('detail',{id:r.job_id});
 assert.equal(d.level,'read');assert.equal(d.effort,'persistent');
 assert.equal(d.task_scope.access,'read');
 assert.deepEqual(d.inputs,[{file,sha256,bytes:5,text:true}]);
 assert.doesNotMatch(JSON.stringify(d),/never-included|excluded\.txt|unrelated-synthetic/);
 const proof=await post('action',scope(d,{op:'preview',file,sha256}));
 assert.equal(proof.text,'2,4,6');
 await post('action',scope(d,{op:'preview',file:'excluded.txt',sha256}),400);
 await post('action',narrow(d,[file],'write'),400);
 for(const invalid of [{selected_files:[{file,sha256:'a'.repeat(64)}]},{selected_files:undefined},
  {selected_files:[{file},{file}]},{tools:['shell','filesystem']},{file_access:'automatic'},{selected_files:[{file:'../other.csv'}]}])
  await call('worker_spawn',{...j,...invalid,...operation(0)},true);
 fs.writeFileSync(path.join(dir,'models','public.csv'),'7,9');
 assert.equal((await post('action',scope(d,{op:'preview',file,sha256}))).text,'2,4,6');
 await post('action',narrow(d,[],'text'));
 const reduced=await post('detail',{id:r.job_id});
 assert.deepEqual(reduced.inputs,[]);
 assert.doesNotMatch(reduced.preview,/public\.csv/);
 assert.equal((await call('worker_status',{job_id:r.job_id})).task_scope.access,'text');
 await post('cancel',{id:r.job_id});
});

test('副本收窄只允许做减法，旧确认失效，重连后保持，原件未改',async t=>{
 const ctx=sandbox(t);
 const {post}=await desk(t,ctx);
 const {id}=await post('new',{...req,access:'exec',files:[sample,unrelated]});
 const initial=await post('detail',{id});
 assert.deepEqual(initial.inputs.map(x=>x.file),['sample.csv','ignored.csv']);
 const q=narrow(initial,['sample.csv'],'read');
 await post('action',{...q,files:['not-selected.csv']},400);
 const receipt=await post('action',q);
 assert.deepEqual(await post('action',q),receipt);
 await post('action',{...q,level:'write'},400);
 await post('confirm',approve(initial),400);
 const d=await post('detail',{id});
 assert.equal(d.level,'read');
 assert.equal(d.revision,2);
 assert.deepEqual(d.inputs.map(x=>x.file),['sample.csv']);
 assert.doesNotMatch(JSON.stringify(d),/ignored\.csv/);
 await post('action',narrow(d,['sample.csv','ignored.csv'],'read'),400);
 await post('action',narrow(d,['sample.csv'],'exec'),400);
 await post('confirm',approve(d));
 const result=await until(async()=>{const r=await post('detail',{id});return r.status==='answered'&&r});
 assert.deepEqual(result.files,[]);
 assert.match(result.answer,/合计 15/);
 assert.doesNotMatch(result.answer,/900|915/);
 await post('close',{id});
 await until(async()=>(await post('detail',{id})).status==='completed');
 const next=await post('new',{...req,access:'text'});
 const nextTask=await post('detail',next);
 assert.deepEqual(nextTask.inputs,[]);
 assert.equal(nextTask.task_scope.access,'text');
 await post('cancel',next);
});

test('搜索开关独立于本地权限，缩减输入、关闭搜索都不会抬高文件权限',async t=>{
 const {post}=await desk(t,sandbox(t),false);
 for(const access of ['text','read','write','exec']){
  const copy=access!=='text';
  const {id}=await post('new',{...req,access,files:copy?[sample,unrelated]:[],search:true});
  const d=await post('detail',{id});
  assert.equal(d.network,'public-search');
  assert.equal(d.task_scope.access,access);
  assert.equal(d.tools.includes('research'),true);
  assert.equal(d.tools.includes('shell'),access==='exec');
  assert.ok(d.preview.includes('公开关键词'));
  const reduced=copy?'read':'text',files=copy?['sample.csv']:[];
  await post('action',{...narrow(d,files,reduced),search:true});
  const r=await post('detail',{id});
  assert.equal(r.network,'public-search');assert.equal(r.task_scope.access,reduced);
  assert.deepEqual(r.inputs.map(f=>f.file),files);
  await post('action',narrow(r,files,reduced));
  const off=await post('detail',{id});
  assert.equal(off.network,'disabled');assert.equal(off.task_scope.access,reduced);
  assert.deepEqual(off.tools,copy?['filesystem']:[]);
  await post('action',{...narrow(off,files,reduced),search:true},400);
  await post('cancel',{id});
 }
});

test('可信 MCP 整目录派单时忽略规则先于材料校验，显式清单也不能带入排除项',async t=>{
 const ctx=sandbox(t),{post,state,server}=await desk(t,ctx,false)
 const call=await mcp(t,ctx,server)
 const dir=path.join(state,'inbox','approved')
 fs.mkdirSync(path.join(dir,'private'),{recursive:true})
 for(const [name,data] of Object.entries({'.env':'secret synthetic','.gitignore':'private/\n*.log',
  '.relayignore':'internal.csv','internal.csv':'password=excluded-value',
  'private/hidden.txt':'internal content','skip.log':'never staged','visible.txt':'ok'})){
  fs.writeFileSync(path.join(dir,name),data)
 }
 const settings={task:'核对公开文本',provider:'xingchi',approved_providers:['xingchi'],role:'developer',
  classification:'approved-copy',workspace:'isolated-copy',tools:['filesystem','shell'],bundle:'approved'}
 const held=await call('worker_spawn',{...settings,...operation(0)})
 const d=await post('detail',{id:held.job_id})
 assert.deepEqual(d.inputs.map(x=>x.file),['visible.txt'])
 assert.doesNotMatch(JSON.stringify(d),/excluded-value|internal\.csv|private\/|hidden\.txt|\.env|never staged|skip\.log|\.gitignore|\.relayignore/)
 for(const file of ['.env','private/hidden.txt','internal.csv','skip.log','.gitignore'])
  await call('worker_spawn',{...settings,...operation(0),selected_files:[{file}]},true)
 // The file cap is applied to the delivered snapshot, excluding directories and ignored files.
 const sub=path.join(dir,'shared')
 fs.mkdirSync(sub)
 for(let i=1;i<=499;i++)fs.writeFileSync(path.join(sub,i+'.txt'),'public')
 const full=await call('worker_spawn',{...settings,...operation(0)})
 assert.equal((await post('detail',{id:full.job_id})).inputs.length,500)
 await post('cancel',{id:full.job_id})
 fs.writeFileSync(path.join(sub,'overflow.txt'),'extra')
 await call('worker_spawn',{...settings,...operation(0)},true)
 fs.writeFileSync(path.join(dir,'.gitignore'),Buffer.from([0xff]))
 await call('worker_spawn',{...settings,...operation(0)},true)
 await post('cancel',{id:held.job_id})
})
