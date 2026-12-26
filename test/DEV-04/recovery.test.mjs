import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {build} from 'esbuild';
import {setImmediate as tick} from 'node:timers/promises';

// Real queue, checkpoints, facts and context. Clock advances only between PTY polls.
async function simulated(run){
 const folder=fs.mkdtempSync('test/DEV-04/restore-');
 const mocks={
 'runtime/delivery-note':`export const deliveryNote=async()=>{}`,
  'extensions/runtime':`export const loadInstructions=()=>({text:'',receipts:[],issues:[]}),checkInstructionReceipts=()=>{}`,
  'config/paths':`export const state=${JSON.stringify(folder)},dataRoot=state,root=state,onLocationChange=()=>{},requireCurrentLocation=()=>{},storageSettings=()=>({})`,
  'core/errors':`export class WorkerError extends Error{};export const fail=s=>{throw Error(s)},reason=e=>e.message`,
  policy:`export const root='.',state=${JSON.stringify(folder)},config={providers:{sim:{backend:'codex',model:'model'}},roles:{general:'fixture'}},
    resolveJobConfig=job=>({job,assistant_id:'fixture',version:1}),jobInput={parse:x=>x},validate=()=>{},clean=x=>x,
    safeName=x=>x,checkText=x=>x,fail=s=>{throw Error(s)},reason=e=>e.message,save=()=>{};`,
  'artifacts/review':`export const followupCopy=()=>new Map(),sealedArtifacts=()=>[]`,
  'application/collection':`export const finishCollection=()=>{},collectAfterCommand=async()=>{throw Error('unexpected live collection')}`,
  gateway:`export const safeEnv=()=>({}),catalog=async()=>[{id:'model'}],connect=async()=>({})`,
  box:`export class Box {
   async info(){return {image:'default',image_revision:'image.fixture',available:['codex','codex-code-mode-host']}}
   async stage(){} async ask(q){return globalThis.desk.ask(q)} async close(){globalThis.desk.closed++}
  }`,
  handoff:`export const checkpoint=()=>{},transferPreview=()=>'',backupSite=()=>undefined`,
  limits:`export class Failure extends Error{};export class ProviderLimit extends Error{}`,
  relay:`export class StreamInterrupted extends Error{}
   export const interactiveRelay=(r,client,signal,hooks)=>async (req,emit)=>{
    const input=JSON.parse(Buffer.from(req.body,'base64')).input;
    r.summary=undefined;r.status='running';r.meter.turns++;
    hooks.committed(input,[{role:'assistant',type:'message',content:'answer'}]);
    r.summary='answer';emit('answer');return {code:200,data:''}
   }`
 };
 const now=Date.now;
 let api;
 try{
  const result=await build({platform:'node',format:'esm',bundle:true,write:false,
   stdin:{resolveDir:process.cwd(),contents:['attend','state','runtime/connections']
     .map(p=>"export * from './src/"+p+".ts'").join('\n')},
   plugins:[{name:'local-only',setup(build){
    build.onResolve({filter:/\/task-policy\.js$/},()=>({path:'policy',namespace:'mock'}));
    build.onResolve({filter:/\.js$/},({path:p})=>{
     const key=p==='./paths.js'?'config/paths':p.replace(/^(?:\.\.?\/)+/,'').slice(0,-3);
     if(Object.hasOwn(mocks,key))return {path:key,namespace:'mock'}
    });
    build.onLoad({filter:/.*/,namespace:'mock'},({path:p})=>({contents:mocks[p],resolveDir:process.cwd()}))
   }}]});
  api=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const id=randomUUID();
  api.create(id,{approved_providers:['sim'],provider:'sim',role:'general',effort:'persistent',workspace:'text',
   classification:'public',network:'disabled',task:'task',timeout:0,tools:[]},'sim',new Map());
  const h=globalThis.desk={now:1700000000000,closed:0,controlled:false,async ask(q){
   if(q.op==='open'){h.prompt=q.confirmedPrompt;h.poll=0;h.idle=0;return {opened:true}}
   if(++h.poll>16)throw Error('timeout');
   await tick();
   if(h.poll===1)return {request:{headers:{},body:Buffer.from(JSON.stringify({
    model:'model',reasoning:{effort:'persistent'},stream:true,input:[{role:'user',content:h.invalid?'wrong':h.prompt}]})).toString('base64')}};
   if(api.read(id).status==='answered'){
    if(++h.idle===1)h.now+=599999;
    if(h.idle===2)h.now++;
    if(h.idle>2)throw Error('未在十分钟边界休眠')
   }
   return {}
  }};
  Date.now=()=>h.now;
  await run(api,id,h,{revision:1,rows:32,cols:80,controlled:()=>h.controlled,write(){}})
 }finally{
  Date.now=now;delete globalThis.desk;api?.closeStorage();fs.rmSync(folder,{recursive:true,force:true})
 }
}
test('100 次休眠与原副本重建，恢复失败保留原消息，重复文本每次仅计一次',()=>simulated(async(api,id,h,view)=>{
 await api.attend(id,view);
 assert.equal(api.read(id).status,'sleeping',api.read(id).error);
 for(let n=1;n<=100;n++){
  const mid=api.enqueue(id,'继续核对');
  if(n===1){
   await assert.rejects(api.resumeAttend(id,view,'absent'));
   h.invalid=true;
   await api.resumeAttend(id,view,mid);
   h.invalid=false;
   assert.equal(api.read(id).status,'answered');
   assert.equal(api.messages(id)[0].id,mid);
   const pending=api.messages(id)[0];
   assert.equal(pending.delivery_state,'uncertain');
   api.settleMessage(id,pending.delivery_id,'rejected')
  }
  await api.resumeAttend(id,view,mid);
  const saved=api.read(id);
  assert.equal(saved.status,'sleeping',saved.error);
  assert.equal(saved.generation,n);
  assert.equal(saved.meter.turns,n+1);
  assert.equal(saved.reply,n+1);
  assert.equal(saved.interactions,(n+1)*2);
  assert.equal(saved.context.latestUser,'继续核对');
  assert.match(h.prompt,/最新用户输入\n继续核对/);
  assert.equal(api.readCheckpoint(id).reason,'idle');
  assert.deepEqual(api.messages(id),[])
 }
 assert.equal(h.closed,102)
}));
test('只在受权且世代匹配的连接启用插话和压缩，关闭后移除绑定',()=>simulated(async(api,id)=>{
 const r=api.read(id);r.status='running';api.persist(r);
 const listeners=new Set(),closes=new Set();
 let turn='first',authorized=true;
 const connection={
  subscribe(cb,end){listeners.add(cb);closes.add(end);return ()=>{listeners.delete(cb);closes.delete(end)}},
  async request(method,params){
   if(method==='turn/steer')return {turnId:params.expectedTurnId};
   assert.equal(method,'thread/compact/start');
   for(const cb of listeners){
    cb({method:'turn/started',params:{threadId:'t',turn:{id:'second'}}});
    cb({method:'item/completed',params:{threadId:'t',turnId:'second',item:{id:'i',type:'contextCompaction'}}});
    cb({method:'turn/completed',params:{threadId:'t',turn:{id:'second',status:'completed'}}})
   }
   return {}
  }
 };
 const options={connection,threadId:'t',generation:0,revision:1,authorized:()=>authorized,
  currentTurn:()=>turn,methods:['turn/steer','thread/compact/start'],verify:async()=>true};
 const signal=new AbortController().signal;
 assert.equal(api.runtimeCapabilities(id).steer,false);
 assert.throws(()=>api.bindAppServer(id,{...options,generation:1}));
 api.bindAppServer(id,options);
 assert.throws(()=>api.bindAppServer(id,options));
 assert.equal(api.runtimeCapabilities(id).turnId,'first');
 await assert.rejects(api.steerJob(id,'past','message',signal));
 assert.equal(api.messages(id)[0].message,'message');
 api.removeMessage(id,api.messages(id)[0].id);
 assert.equal((await api.steerJob(id,'first','message',signal)).turnId,'first');
 assert.equal(api.messages(id).length,0);
 connection.requestOriginal=connection.request;
 connection.request=async()=>{throw Error('disconnected')};
 await assert.rejects(api.steerJob(id,'first','lost',signal));
 const failed=api.messages(id)[0];
 assert.equal(failed.delivery_state,'uncertain');
 api.settleMessage(id,failed.delivery_id,'rejected');api.removeMessage(id,failed.id);
 connection.request=connection.requestOriginal;
 turn=undefined;authorized=false;
 assert.equal(api.runtimeCapabilities(id).compact,false);
 authorized=true;
 assert.equal(await api.compactConnected(id,signal),'compacted');
 assert.equal(api.read(id).meter.compactions,1);
 assert.equal(api.runtimeCapabilities(id).compact,false);
 for(const close of closes)close();
 assert.equal(listeners.size,0);
 turn='third';
 assert.equal(api.runtimeCapabilities(id).steer,false)
}));
