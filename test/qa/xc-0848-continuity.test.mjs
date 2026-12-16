// Local model transport, deterministic clock, real isolated storage and event history.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './fixture.mjs';

async function rig(t){
 const f=await fixture(`
   export {DeskSession} from './src/application/delivery.js';
   export {recordInteractions,handoffText,completeRollover} from './src/context/index.js';
   export {ExecutionGuard} from './src/runtime/execution.js';
   export {interactiveRelay,StreamInterrupted} from './src/relay.js';
   export {MemoryCircuits} from './src/transport/circuit.js';
 `);
 t.after(f.close);
 const {api}=f;
 let now=Date.UTC(2026,11,15);
 const sleeps=[];
 const clock={now:()=>now,random:()=>0,circuits:new api.MemoryCircuits(),
  sleep:async(ms,signal)=>{signal.throwIfAborted();sleeps.push(ms);now+=ms}};
 const request=(input,extra={})=>({body:Buffer.from(JSON.stringify({
   model:'sim',reasoning:{effort:'disabled'},stream:true,store:false,input,...extra
 })).toString('base64')});
 const relay=(record,hooks,signal=new AbortController().signal)=>api.interactiveRelay(record,
  {baseURL:'https://example.invalid/v1',apiKey:'offline-test'},signal,{clock,...hooks});
 return {api,make:f.make,clock,sleeps,request,relay};
}
const user=(content,id)=>({role:'user',content,id});
const event=body=>'data: '+JSON.stringify(body)+'\n\n';
const last=output=>event({type:'response.completed',response:{status:'completed',output}});
const reply=text=>({type:'message',role:'assistant',content:[{type:'output_text',text}]});
const failure=event({type:'error',message:'stream disconnected before completion: Upstream request failed'});

test('相同文字的历史回显不能确认新消息，新增用户输入落盘后才收队首',async t=>{
 const {api,make}=await rig(t);
 const text='继续',r=make(text);
 const first=[user(text,'first')];
 api.recordInteractions(r,first,[reply('第一个答复')]);
 r.status='answered';r.result={answer:'第一个答复'};
 api.persist(r);
 const sent=[];
 const desk=new api.DeskSession(r.id,r.revision);
 desk.keys=bytes=>sent.push(Buffer.from(bytes));
 const {messageId}=desk.deliver({text,operation_id:randomUUID()});
 assert.equal(sent.length,1);
 // Match attend.ts: receipt processing follows the interaction recording.
 function observed(input){
  const prior=r.interactions;
  api.recordInteractions(r,input,[]);
  if(prior!==r.interactions)api.persist(r);
  desk.received(input);
 }
 observed(first);
 assert.equal(api.messages(r.id)[0]?.id,messageId);
 assert.equal(api.factsSince(r.id,0,'message').length,0);
 observed([...first,user(text,'second')]);
 assert.equal(api.messages(r.id).length,0);
 assert.equal(api.factsSince(r.id,0,'message')[0].data.message_id,messageId);
 assert.equal(api.read(r.id).context.userCount,2);
 assert.equal(sent.length,1);
});

test('连续六次同类断流后保留最近可用片段和上轮完整答复，不将半个工具交给 CLI',async t=>{
 const {api,make,sleeps,request,relay}=await rig(t);
 const r=make('离线断流检查','persistent');
 r.status='answered';r.reply=1;r.result={answer:'上轮完成'};
 api.persist(r);
 const payload=request([user('继续'),{type:'function_call_output',call_id:'old',output:'已保存'}]);
 const sent=[],frames=[];
 let commits=0;
 const run=relay(r,{request:async(url,init)=>{
  assert.equal(url,'https://example.invalid/v1/responses');
  sent.push(init.body.toString());
  const text=sent.length===3?event({type:'response.output_text.delta',delta:'第三次部分答复'}):'';
  return new Response(text+event({type:'response.function_call_arguments.delta',item_id:'new',delta:'{"path":'})+failure);
 },committed:()=>{commits++}});
 await assert.rejects(run(payload,s=>frames.push(s)),e=>e instanceof api.StreamInterrupted&&e.partial==='第三次部分答复');
 assert.equal(commits,0);
 assert.ok(frames.every(x=>x.startsWith(':')));
 assert.equal(sent.length,6);
 assert.equal(new Set(sent).size,1);
 assert.deepEqual(sleeps,[2000,4000,30000,60000,120000]);
 api.closeStorage();
 const saved=api.read(r.id);
 assert.equal(saved.previous.result.answer,'上轮完成');
 assert.equal(saved.meter.turns,1);
 assert.equal(saved.meter.attempts,6);
 assert.equal(saved.meter.retries,5);
 assert.equal(saved.meter.native_persistent,true);
 assert.equal(saved.meter.sent_effort,'disabled');
 assert.equal(saved.meter.effort_conflict,false);
 assert.equal(api.factsSince(r.id,0,'attempt').length,6);
});

test('恢复等待时取消不再发送，已完成工具回执和原站点原样保留',async t=>{
 const {make,clock,request,relay}=await rig(t);
 const r=make('取消测试','persistent'),controller=new AbortController();
 const sent=[],frames=[];
 clock.sleep=async()=>{controller.abort()};
 const tool={type:'function_call_output',call_id:'old',output:'已保存'};
 const run=relay(r,{request:async(_,init)=>{
  sent.push(JSON.parse(init.body.toString()));
  return new Response(failure);
 }},controller.signal);
 await assert.rejects(run(request([tool]),s=>frames.push(s)),{name:'AbortError'});
 assert.equal(sent.length,1);
 assert.deepEqual(sent[0].input,[tool]);
 assert.ok(frames.every(x=>x.startsWith(':')));
 assert.equal(r.provider,'demo');
 assert.equal(r.meter.attempts,1);
});

test('重建会话后，已提交并有结果的同一工具调用不能再次下发',async t=>{
 const {api,make,request,relay}=await rig(t);
 const r=make('离线写入','persistent');
 r.job.workspace='isolated-copy';r.job.tools=['filesystem'];
 const tool={type:'function_call',call_id:'action-a',name:'write_file',arguments:'{"path":"a.txt","text":"one"}'};
 const result={type:'function_call_output',call_id:tool.call_id,output:'已写入并保存'};
 const options={tools:[{type:'function',name:'write_file'}]};
 const received=[];
 const oneSession=(record,input)=>{
  const guard=new api.ExecutionGuard();
  return relay(record,{request:async()=>new Response(last([tool])),committed:(_,output)=>{
   guard.commit(output);
   api.recordInteractions(record,[],output);
   record.context.terminal={pending:guard.ids,uncertain:guard.uncertain};
   api.persist(record);
  }})(request(input,options),frame=>{if(!frame.startsWith(':'))received.push(frame)})
  .then(()=>guard);
 };
 const original=await oneSession(r,[user(r.job.task)]);
 assert.equal(received.length,1);
 assert.equal(original.reconcile([result]).length,1);
 api.recordInteractions(r,[result],[]);
 r.context.terminal={pending:original.ids,uncertain:original.uncertain};
 api.persist(r,undefined,[{kind:'execution',data:{call_id:tool.call_id,output:result.output}}]);
 api.completeRollover(r);
 api.persist(r);
 api.closeStorage();
 const next=api.read(r.id);
 assert.equal(next.generation,1);
 assert.ok(api.factsSince(r.id,0,'execution').some(f=>f.data.call_id===tool.call_id));
 await assert.rejects(oneSession(next,[user(api.handoffText(next))]));
 assert.equal(received.length,1);
});
