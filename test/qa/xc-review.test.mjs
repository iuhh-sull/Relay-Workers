import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {setImmediate as tick} from 'node:timers/promises';
import {build} from 'esbuild';
import {fixture,sha} from './fixture.mjs';

const env=await fixture(`
 export {runtimeHostV1} from './src/runtime/host.js';
 export {AppServer} from './src/runtime/app-server.js';
 export * from './src/context/index.js';
 export {compactJob} from './src/context/coordinator.js';
 export {save,config} from './src/task-policy.js';
 export {requestStop} from './src/orchestration/control.js';
 export {deskAction} from './src/application/workbench.js';
 export {wakePlan} from './src/runtime/idle.js';
 export {review} from './src/artifacts/review.js';
`);
const {api,make,tmp,url}=env,host=api.runtimeHostV1;
const childEnv={LOCALAPPDATA:tmp,APPDATA:tmp,USERPROFILE:tmp,HOME:tmp,TMPDIR:tmp};
after(()=>env.close());
const user=content=>({role:'user',content});
const signal=()=>new AbortController().signal;
function running(){
 const r=make('原始目标');
 r.status='running';
 api.recordInteractions(r,[user(r.job.task)],[]);
 api.persist(r);
 return r;
}
function binding(r,request,currentTurn=()=> 'turn'){
 return host.bind(r.id,{apiVersion:1,methods:['turn/steer'],threadId:'thread',generation:0,
  revision:r.revision,authorized:()=>true,currentTurn,connection:{subscribe(){return ()=>{}},request}});
}
function child(code,{url:entry=url,tmp:dir=tmp}={}){
 const p=spawnSync(process.execPath,['--input-type=module','-e',
  'import * as api from '+JSON.stringify(entry)+';'+code],{env:Object.fromEntries(Object.keys(childEnv).map(key=>[key,dir])),cwd:dir,timeout:10000,encoding:'utf8'});
 assert.equal(p.status,0,p.stderr);
 return JSON.parse(p.stdout);
}

test('插话回执包含拒绝、错误线程、错误世代或错误轮次时，保留队首消息',async t=>{
 for(const invalid of [{accepted:false},{ok:false},{error:'未接收'},{threadId:'other'},{generation:1},{turnId:'other'}]){
  await t.test(JSON.stringify(invalid),async()=>{
   const r=running(),text='请保留此次要求';
   let sends=0;
   const off=binding(r,async()=>{sends++;return {turnId:'turn',...invalid}});
   try{
    await assert.rejects(host.steer(r.id,'turn',text,signal()));
    assert.equal(sends,1);
    const queue=api.messages(r.id);
    assert.deepEqual(queue.map(item=>item.message),[text]);
    assert.equal(api.factsSince(r.id,0,'message').length,0);
    if(queue[0].delivery_state==='uncertain')assert.equal(api.claimMessage(r.id,0),undefined);
   }finally{off()}
  });
 }
});

test('插话在途和断开后其他进程不能再次认领，断开后保留原编号等待人工核对',async()=>{
 const r=running(),text='只投递一次';
 let sends=0,disconnect;
 const off=binding(r,()=>{sends++;return new Promise((_,reject)=>{disconnect=reject})});
 try{
  const result=host.steer(r.id,'turn',text,signal());
  const check=()=>child(`const id='${r.id}';console.log(JSON.stringify({queue:api.messages(id),claimed:!!api.claimMessage(id,0)}))`);
  const inflight=check();
  disconnect(Error('模拟回执前断开'));
  await assert.rejects(result);
  assert.equal(inflight.claimed,false);
  assert.deepEqual(inflight.queue.map(x=>[x.message,x.delivery_state]),[[text,'claimed']]);
  const lost=check();
  assert.equal(lost.claimed,false);
  assert.deepEqual(lost.queue,[{...inflight.queue[0],delivery_state:'uncertain'}]);
  assert.equal(sends,1);
 }finally{off()}
});

test('已确认插话在重启后仍进入交接材料，随后完整历史不会重复累计用户输入',async()=>{
 const r=running(),text='新增约束 交付两份独立报告';
 const off=binding(r,async()=>({turnId:'turn'}));
 try{
  const receipt=await host.steer(r.id,'turn',text,signal());
  assert.ok(receipt.messageId);
  assert.deepEqual(api.messages(r.id),[]);
  api.closeStorage();
  const saved=api.read(r.id);
  assert.ok(api.handoffText(saved).includes(text));
  assert.equal(saved.context.userCount,2);
  const history=[user(r.job.task),user(text)];
  api.recordInteractions(saved,history,[]);
  api.persist(saved);
  assert.equal(saved.context.userCount,2);
  const users=api.factsSince(r.id,0,'interaction').filter(x=>x.data.kind==='user');
  assert.deepEqual(users.map(x=>x.data.text),[r.job.task,text]);
  assert.equal(api.factsSince(r.id,0,'message')[0].data.message_id,receipt.messageId);
 }finally{off()}
});

test('当前轮次已经切换时，原轮迟到的成功回执不能删除待核对消息',async()=>{
 const r=running(),text='仅发给最初的轮次';
 let turn='turn';
 const off=binding(r,async()=>{turn='next';return {turnId:'turn'}},()=>turn);
 try{
  await assert.rejects(host.steer(r.id,'turn',text,signal()));
  assert.deepEqual(api.messages(r.id).map(m=>[m.message,m.delivery_state]),[[text,'uncertain']]);
  assert.equal(api.claimMessage(r.id,0),undefined);
  assert.equal(api.factsSince(r.id,0,'message').length,0);
 }finally{off()}
});

test('连续两条同文插话均应入账，部分历史、完整回显和重复回显不多算',async()=>{
 const r=running(),text='继续核对';
 const off=binding(r,async()=>({turnId:'turn',generation:0,threadId:'thread'}));
 try{
  const a=await host.steer(r.id,'turn',text,signal());
  const b=await host.steer(r.id,'turn',text,signal());
  assert.notEqual(a.messageId,b.messageId);
  const saved=api.read(r.id);
  const history=[user(r.job.task),{...user(text),id:'one'},{...user(text),id:'two'}];
  for(const size of [1,2,3,3]){
   api.recordInteractions(saved,history.slice(0,size),[]);
   api.persist(saved);
   assert.equal(saved.context.userCount,3);
  }
  assert.deepEqual(api.factsSince(r.id,0,'message').map(x=>x.data.message_id),[a.messageId,b.messageId]);
  assert.equal(api.factsSince(r.id,0,'interaction').filter(x=>x.data.text===text).length,2);
 }finally{off()}
});

test('断线后本人核对插话，已送达的要求进入交接材料，未送达的保留队列',async()=>{
 for(const outcome of ['accepted','rejected']){
  const r=running(),text='人工核实的一条插话';
  const off=binding(r,async()=>{throw Error('模拟断线')});
  try{
   await assert.rejects(host.steer(r.id,'turn',text,signal()));
   const [pending]=api.messages(r.id);
   assert.equal(pending.delivery_state,'uncertain');
   const q={action:'local_delivery',job_id:r.id,delivery_id:pending.delivery_id,outcome};
   await api.deskAction(q);
   api.closeStorage();
   const saved=api.read(r.id),accepted=outcome==='accepted';
   assert.deepEqual(api.messages(r.id),accepted?[]:[{id:pending.id,message:text}]);
   assert.equal(api.handoffText(saved).includes(text),accepted);
   assert.equal(saved.context.userCount,accepted?2:1);
   if(accepted){
    api.recordInteractions(saved,[user(r.job.task),{...user(text),id:'receipt'}],[]);
    assert.equal(saved.context.userCount,2);
   }
  }finally{off()}
 }
});

test('渠道模型轮数保护触发后新会话不立即重触发，原任务的总量和预算仍累计',()=>{
 const r=running();
 r.context.providerLimit=100;
 r.job.max_turns=200;
 r.meter.turns=95;
 r.meter.used=147;
 assert.equal(api.shouldRollover(r),true);
 api.completeRollover(r,'内部交接');
 api.persist(r);
 const next=api.read(r.id);
 assert.deepEqual([next.generation,next.meter.turns,next.meter.used,next.job.max_turns],[1,95,147,200]);
 next.meter.turns++;
 api.recordInteractions(next,[user('内部交接')],[{role:'assistant',content:'继续工作'}]);
 assert.equal(next.context.window,1);
 assert.equal(api.shouldRollover(next),false);
 next.meter.turns=189;
 assert.equal(api.shouldRollover(next),false);
 next.meter.turns=190;
 assert.equal(api.shouldRollover(next),true);
 next.meter.turns=200;
 assert.equal(api.canRollover(next),true);
 api.completeRollover(next,'再次交接');
 assert.equal(next.meter.turns,200);
 assert.equal(api.shouldRollover(next),false);
});

test('压缩受理回执给出明确轮次时，该轮次必须与提前或延后抵达的通知一致',async()=>{
 for(const early of [true,false]){
  let notify;
  const app=new api.AppServer({
   subscribe(fn){notify=fn;return ()=>{}},
   async request(){
    const send=(method,params)=>notify({method,params:{...params,threadId:'thread',generation:0}});
    const events=()=>{
     send('turn/started',{turn:{id:'other'}});
     send('item/completed',{turnId:'other',item:{type:'contextCompaction',id:'item',status:'completed'}});
     send('turn/completed',{turn:{id:'other',status:'completed'}});
    };
    if(early)events();else setImmediate(events);
    return {accepted:true,turnId:'actual'};
   }
  });
  await assert.rejects(app.compact({generation:0,threadId:'thread',allowed:()=>true,verify:async()=>true,signal:signal()}));
 }
});

test('真实 Node 测试进程退出为零且所有测试均跳过时，不能作为通过证据',()=>{
 const r=make('成果核对');
 r.status='answered';
 const file='sample.test.mjs',command='node --test '+file;
 for(const skip of [false,true]){
  fs.writeFileSync(path.join(tmp,file),"import test from 'node:test';test"+(skip?'.skip':'')+"('检查',()=>{});");
  const p=spawnSync(process.execPath,['--test',file],{cwd:tmp,env:childEnv,timeout:10000,encoding:'utf8'});
  assert.equal(p.status,0,p.stderr);
  const start={tool:'run',command,state:'started',execution_id:sha(command).slice(0,32),arguments_sha256:sha(JSON.stringify({command}))};
  const result={code:p.status,stdout:p.stdout,timeout:false};
  r.result={answer:'完成',evidence:[start,{...start,...result,state:'finished',result_sha256:sha(JSON.stringify(result))}]};
  const report=api.review(r,[command],[]);
  assert.equal(report.tests_passed,!skip,p.stdout);
  assert.equal(report.verified,!skip,p.stdout);
 }
});

test('压缩中断或失败时，只核算受理且已开始的轮次，排除旧轮和累计用量',async()=>{
 for(const early of [true,false])for(const [scenario,expected] of [['matching',19],['wrong-receipt',0],['wrong-usage',0],['no-start',0],['refused',0]]){
  const r=running();
  let notify,disconnect;
  const server=new api.AppServer({
   subscribe(fn,close){notify=fn;disconnect=close;return ()=>{}},
   async request(){
    const events=()=>{
     const send=(method,p)=>notify({method,params:{threadId:'thread',generation:0,...p}});
     if(scenario!=='no-start')send('turn/started',{turn:{id:'t'}});
     for(const totalTokens of [13,19])send('thread/tokenUsage/updated',{
      turnId:scenario==='wrong-usage'?'other':'t',tokenUsage:{last:{totalTokens},total:{totalTokens:991}}
     });
     if(early)send('turn/completed',{turn:{id:'t',status:'failed'}});
     else disconnect();
    };
    if(early)events();else setImmediate(events);
    if(early&&scenario==='no-start')setImmediate(disconnect);
    return {accepted:scenario!=='refused',turnId:scenario==='wrong-receipt'?'other':'t'};
   }
  });
  const outcome=await api.compactJob(r,{server,threadId:'thread',signal:signal(),allowed:()=>true,verify:async()=>true});
  await tick();
  const saved=api.read(r.id);
  assert.notEqual(outcome,'compacted',scenario);
  assert.equal(saved.meter.used,expected,(early?'early ':'late ')+scenario);
  assert.equal(saved.meter.attempts,1,scenario);
 }
});

test('第二个文件写入时磁盘不足，恢复空间后同一轮可完整重试且不可覆盖已交付文件',t=>{
 const r=make('保存恢复'),before=api.snapshot(r),after=new Map(before);
 after.set('one.txt',Buffer.from('first'));
 after.set('two.txt',Buffer.from('second'));
 const original=fs.writeFileSync;
 const mock=t.mock.method(fs,'writeFileSync',function(file,...rest){
  if(path.basename(String(file))==='two.txt')throw Object.assign(Error('模拟磁盘空间不足'),{code:'ENOSPC'});
  return original.call(this,file,...rest);
 });
 const save=()=>api.save(r.id,before,after,r.job,[],1);
 try{assert.throws(save,{code:'ENOSPC'})}finally{mock.mock.restore()}
 const result=save();
 assert.equal(result.count,2);
 const files=path.join(api.dir(r.id),'turns','1','files');
 assert.equal(fs.readFileSync(path.join(files,'one.txt'),'utf8'),'first');
 assert.equal(fs.readFileSync(path.join(files,'two.txt'),'utf8'),'second');
 after.set('one.txt',Buffer.from('unrelated'));
 assert.throws(save);
 assert.equal(fs.readFileSync(path.join(files,'one.txt'),'utf8'),'first');
});

test('SDK 未提供继续输入时拒绝假排队，发布失败回滚产物且不影响原任务快照',t=>{
 api.config.providers.offline={...api.config.providers.demo,backend:'sdk'};
 t.after(()=>{delete api.config.providers.offline});
 const job=api.jobInput.parse({task:'验证本地自动任务',provider:'offline',approved_providers:['offline'],
  classification:'public',workspace:'isolated-copy',tools:['filesystem']});
 const before=new Map([['source.txt',Buffer.from('original')]]);
 const r=api.create(randomUUID(),job,'offline',before);
 assert.equal(r.status,'running');
 assert.throws(()=>api.enqueue(r.id,'无活动接收端的追问'),/自动任务|SDK|交互终端/);
 assert.deepEqual(api.messages(r.id),[]);
 const dest=api.dir(r.id),after=new Map([['source.txt',Buffer.from('changed')]]);
 const initial=fs.readdirSync(dest).sort();
 const original=fs.linkSync;
 const link=t.mock.method(fs,'linkSync',function(file,to){
  if(path.basename(to)==='manifest.json')throw Object.assign(Error('模拟发布清单失败'),{code:'ENOSPC'});
  return original.call(this,file,to);
 });
 const save=()=>api.save(r.id,before,after,r.job,[]);
 try{assert.throws(save,{code:'ENOSPC'})}finally{link.mock.restore()}
 assert.deepEqual(fs.readdirSync(dest).sort(),initial);
 assert.equal(api.snapshot(api.read(r.id)).get('source.txt').toString(),'original');
 const out=save();
 assert.equal(out.count,1);
 assert.equal(fs.readFileSync(path.join(dest,'files','source.txt'),'utf8'),'changed');
 assert.equal(sha(fs.readFileSync(path.join(dest,'manifest.json'))),out.manifest_sha256);
 assert.equal(fs.statSync(path.join(dest,'manifest.json')).nlink,1);
});

// Use the production attend loop. Only the terminal and model transport are
// replaced. A separate process sends a message while the box is shutting down.
async function simulatedTerminal(){
 const mocks={
  box:`export class Box {
    async info(){return {image:'default',image_revision:'image.fixture',available:['codex','codex-code-mode-host']}}
    async stage(){}
    async ask(q){return globalThis.xcQa.ask(q)}
    async close(){return globalThis.xcQa.close()}
  }`,
  gateway:`export const connect=async()=>({}),catalog=async()=>[{id:'sim',efforts:['high']}]`,
  relay:`export class StreamInterrupted extends Error{}
   export const interactiveRelay=(r,client,signal,hooks)=>async (req,emit)=>{
    const input=JSON.parse(Buffer.from(req.body,'base64')).input;
    r.status='running';r.meter.turns++;
    hooks.committed(input,[{role:'assistant',type:'message',content:'答复'}]);
    r.summary='答复';emit('answer');return {code:200,data:''};
   }`
 };
 const result=await build({platform:'node',format:'esm',bundle:true,packages:'external',write:false,
  stdin:{resolveDir:path.resolve(import.meta.dirname,'../..'),contents:
   "export {attend} from './src/attend.ts';export {closeStorage} from './src/state.ts'"},
  plugins:[{name:'xc-qa',setup(b){
   b.onResolve({filter:/^\.\/(box|gateway|relay)\.js$/},({path:p,importer})=>{
    if(path.basename(importer)==='attend.ts')return {path:path.basename(p,'.js'),namespace:'mock'};
   });
   b.onLoad({filter:/.*/,namespace:'mock'},({path:p})=>({contents:mocks[p]}));
  }}]});
 const file=path.join(tmp,'attend.mjs');
 fs.writeFileSync(file,result.outputFiles[0].contents);
 return import(pathToFileURL(file).href);
}

test('交互终端关闭窗口内跨进程追加消息，拒绝入队或保留可恢复的队首',async()=>{
 // Use an independent database. Earlier tests intentionally retain many
 // simulated running tasks, which count against the same provider budget.
 const isolated=await fixture(`
  export {requestStop} from './src/orchestration/control.js';
  export {wakePlan} from './src/runtime/idle.js';
 `);
 const {api,make}=isolated;
 const terminal=await simulatedTerminal();
 const r=make('关闭前最后一条消息');
 let polls=0,prompt,duringClose,requested=false;
 globalThis.xcQa={
  async ask(q){
   if(q.op==='open'){prompt=q.confirmedPrompt;return {opened:true}}
   if(q.op!=='poll'||++polls>40)throw Error('模拟终端未按预期结束');
   await tick();
   if(polls===1)return {request:{headers:{},body:Buffer.from(JSON.stringify({
    model:'sim',reasoning:{effort:'high'},stream:true,input:[user(prompt)]})).toString('base64')}};
   const live=api.read(r.id);
   if(!requested&&live.status==='answered'){
    requested=true;
    api.requestStop(r.id,'finish',live.event);
   }
   return {};
  },
  close(){
   duringClose=child(`const id='${r.id}';
    try{console.log(JSON.stringify({mid:api.enqueue(id,'保留未完成要求')}))}
    catch(e){console.log(JSON.stringify({refused:e.message}))}`,isolated);
  }
 };
 try{
  await terminal.attend(r.id,{revision:r.revision,rows:24,cols:80,write(){}});
  const saved=api.read(r.id);
  assert.ok(requested,saved.error);
  assert.ok(duringClose);
  assert.equal(saved.result?.answer,'答复');
  if(duringClose.mid){
   assert.deepEqual(api.messages(r.id),[{id:duringClose.mid,message:'保留未完成要求'}]);
   assert.equal(saved.status,'answered');
   assert.ok(api.wakePlan(saved,saved.revision,'保留未完成要求').prompt.includes('保留未完成要求'));
  }else{
   assert.match(duringClose.refused,/结束|关闭|停止|封存/);
   assert.equal(saved.status,'completed');
   assert.deepEqual(api.messages(r.id),[]);
  }
 }finally{delete globalThis.xcQa;terminal.closeStorage();isolated.close()}
});
