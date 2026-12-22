// In-memory SSE transport, production relay/parser, disposable local state and a simulated CLI.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {build} from 'esbuild';
import {setImmediate as tick} from 'node:timers/promises';

test('真实 relay + SQLite，503 和断流后仅交付一次完整响应',async()=>{
 const folder=fs.mkdtempSync('test/DEV-04/state-');
 const fixture={
 'runtime/delivery-note':`export const deliveryNote=async()=>{}`,
  'artifacts/review':`export const followupCopy=()=>new Map(),sealedArtifacts=()=>{throw Error("unexpected saved artifacts")}`,
 'extensions/runtime':`export const loadInstructions=()=>({text:'',receipts:[],issues:[]}),checkInstructionReceipts=()=>{}`,
  'config/paths':`export const state=${JSON.stringify(folder)},dataRoot=state,root=state,onLocationChange=()=>{},requireCurrentLocation=()=>{},storageSettings=()=>({})`,
  'core/errors':`export class WorkerError extends Error{};export const fail=s=>{throw Error(s)},reason=e=>e.message`,
  policy:`export const root='.',state=${JSON.stringify(folder)},config={providers:{sim:{backend:'codex',model:'model'}},roles:{general:'fixture'}},
    resolveJobConfig=job=>({job,assistant_id:'fixture',version:1}),jobInput={parse:x=>x},validate=()=>{},clean=x=>x,safeName=x=>x,checkText=x=>x,
    fail=s=>{throw new WorkerError(s)},reason=e=>e.message,save=()=>{},inputs=()=>[],textFile=b=>b.toString('utf8');
    export class WorkerError extends Error{}`,
  gateway:`import {connections} from './src/providers/client.ts';
    import {MemoryCircuits} from './src/transport/circuit.ts';
    export const safeEnv=()=>({}),catalog=async()=>[{id:'model'}],connect=async id=>{
     let t=1; const client={apiKey:'fixture-value',baseURL:'https://fixture.invalid'};
     connections.set(client,{id,baseURL:client.baseURL,request:globalThis.harness.request,
       clock:{circuits:new MemoryCircuits(),now:()=>t,sleep:async ms=>{t+=ms},random:()=>0}});
     return client
    }`,
  box:`export class Box {
   async info(){return {image:'default',image_revision:'image.fixture',available:['codex','codex-code-mode-host']}}
   async stage(){} async ask(q){return globalThis.harness.ask(q)} async close(){}
  }`,
  handoff:`export const checkpoint=()=>{},transferPreview=()=>'',backupSite=()=>undefined`,
  'context/index':`export const recordInteractions=r=>r.interactions=2,shouldRollover=()=>false,
    canRollover=()=>true,completeRollover=()=>{},handoffText=()=>''`
 };
 // Pick up the coordinator when supplied by the main project.
 if(fs.existsSync('src/context/index.ts'))delete fixture['context/index'];
 const id=randomUUID();
 let api,attempts=0,polls=0,delivered='';
 const encode=s=>Buffer.from(s).toString('base64');
 const frame=obj=>'data: '+JSON.stringify(obj)+'\n\n';
 const original=globalThis.fetch;
 globalThis.fetch=()=>{throw Error('Network disabled')};
 globalThis.harness={
  request:async()=>{
   if(++attempts===1)return new Response('{"error":{"code":"billing_service_error"}}',{status:503});
   if(attempts===2)return new Response(frame({type:'response.output_text.delta',delta:'discard'}));
   return new Response(frame({type:'response.output_text.delta',delta:'answer'})+
    frame({type:'response.completed',response:{id:'r1',status:'completed',output:[
     {id:'m1',type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}],
     usage:{input_tokens:4,output_tokens:2,total_tokens:6}}}))
  },
  ask:async q=>{
   if(q.op==='open')return {opened:true};
   await tick();
   if(++polls>80)throw Error('No completed answer');
   if(polls===1)return {request:{headers:{},body:encode(JSON.stringify({
    model:'model',reasoning:{effort:'persistent'},stream:true,input:[{role:'user',content:'task'}]}))},
    terminal:encode('Fixture')};
   for(const f of q.frames)delivered+=Buffer.from(f.data,'base64').toString();
   if(api.read(id).status==='answered')fs.writeFileSync(path.join(api.dir(id),'finish'),'');
   return {}
  }
 };
 try{
  const result=await build({platform:'node',format:'esm',bundle:true,write:false,
   stdin:{resolveDir:process.cwd(),contents:"export * from './src/attend.ts';export * from './src/state.ts'"},
   plugins:[{name:'no-network',setup(build){
    build.onResolve({filter:/^ws$/},a=>({path:import.meta.resolve(a.path),external:true}));
    build.onResolve({filter:/\/task-policy\.js$/},()=>({path:'policy',namespace:'local'}));
    build.onResolve({filter:/\.js$/},({path:p})=>{
     const key=p==='./paths.js'?'config/paths':p.replace(/^(?:\.\.?\/)+/,'').slice(0,-3);
     if(Object.hasOwn(fixture,key))return {path:key,namespace:'local'}
    });
    build.onLoad({filter:/.*/,namespace:'local'},({path:p})=>({contents:fixture[p],resolveDir:process.cwd()}))
   }}]});
  api=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
  api.create(id,{approved_providers:['sim'],provider:'sim',role:'general',effort:'persistent',workspace:'text',
   classification:'public',network:'disabled',task:'task',timeout:3,tools:[]},'sim',new Map());
  await api.attend(id,{revision:1,rows:24,cols:80,write(){}});
  const r=api.read(id);
  assert.equal(r.status,'completed',r.error);
  assert.equal(r.result.answer,'answer');assert.equal(attempts,3);assert.equal(r.meter.attempts,3);
  assert.equal(r.meter.used,6);assert.equal(r.interactions,2);
  assert.doesNotMatch(delivered,/discard/);
  assert.equal(delivered.match(/"type":"response.completed"/g)?.length,1);
  assert.equal(api.readTerminalSnapshot(id).data,'Fixture');
  assert.equal(api.readCheckpoint(id).record.status,'completed')
 }finally{
  globalThis.fetch=original;delete globalThis.harness;api?.closeStorage();
  fs.rmSync(folder,{recursive:true,force:true})
 }
});
