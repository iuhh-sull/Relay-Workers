import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture} from '../qa/fixture.mjs';

async function setup(t,retry_mode){
 const f=await fixture(`
  export {interactiveRelay} from './src/relay.ts';
  export {MemoryCircuits} from './src/transport/circuit.ts';
  export {retryPlan} from './src/transport/retry-policy.ts';
  export {ExecutionGuard} from './src/runtime/execution.ts';
  export {localWorkspace} from './src/application/workspaces.ts';
  export {projectIntent} from './src/application/project-intent.ts';
  export {inputs} from './src/policy.ts';
  export {requestAutoStart,takeAutoStarts} from './src/permissions/auto-start.ts';
  export {requestAgentMessage,takeAgentMessages} from './src/application/agent-message.ts';
  export {localRecoveryPolicy} from './src/application/recovery-policy.ts';
  export {bindingFingerprint} from './src/runtime/idle.ts';
  export {freezeWork} from './src/runtime/progress.ts';
  export {saveTurn} from './src/runtime/copy-io.ts';
  export {requestRecovery,takeRecoveries} from './src/application/recovery-auto.ts';
  export {messageReceipt,reconcileMessage} from './src/sessions/queue.ts';
  export {recordInteractions} from './src/context/index.ts';
 `);
 t.after(f.close);
 const {api}=f;
 const folder=fs.mkdtempSync(path.join(import.meta.dirname,'test-messages-'));
 t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
 fs.writeFileSync(path.join(folder,'seed.txt'),'test');
 const provider='demo',bundle='approved-messages';
 const {destination}=api.localWorkspace({op:'list'}).sites.find(x=>x.provider===provider);
 api.localWorkspace({op:'save',provider,bundle,folder,access:'exec',mode:'auto',destination,
  expected_version:0,operation_id:randomUUID()});
 const {job}=api.projectIntent({bundle,task:'测试可靠消息',retry_mode});
 const files=api.inputs(job),id=randomUUID(),original=api.create(id,job,provider,files);
 const record=()=>api.read(id);
 const ready=()=>{
  const r=record();
  r.status='answered';r.pid=process.pid;
  r.context.toolRuntime={terminal:'desk'};
  api.persist(r);
 };
 const send=(text,operation,expected)=>api.requestAgentMessage(record(),text,operation,expected,randomUUID());
 const run=()=>{
  let claim;
  api.takeAgentMessages(randomUUID(),({r,delivery,permitted})=>{
   claim=api.claimMessage(id,r.generation??0,r.event,delivery,false,permitted);
   return true;
  });
  return claim;
 };
 const input=(text,wake=false)=>{
  const r=record();
  if(wake){
   r.generation=(r.generation??0)+1;
   r.context.lastHandoff={reason:'wake'};
  }
  api.recordInteractions(r,[{role:'user',content:text}],[],'steer');
  api.persist(r);
 };
 const receipt=v=>api.messageReceipt(id,v.operation_id);
 return {api,id,record,send,ready,run,input,receipt,files,original};
}

test('自动消息在启动前排队、重复请求合并、跨工作台按顺序领取，显式操作号支持有意重复',async t=>{
 const {api,id,send,ready,run,receipt,files,original}=await setup(t);
 assert.equal(api.requestAutoStart(original,files),true);
 const a=send('第一条'),b=send('第二条');
 assert.equal(send('第一条').operation_id,a.operation_id);
 assert.equal(api.messages(id).length,2);
 assert.equal(run(),undefined);
 assert.equal(api.takeAutoStarts()[0].id,id);
 ready();
 api.takeAgentMessages(randomUUID(),()=>false);
 api.closeStorage();
 const first=run();
 assert.equal(first.message,'第一条');
 const c=send('第三条',randomUUID());
 assert.equal(run(),undefined);
 assert.equal(receipt(a).state,'claimed');
 api.settleMessage(id,first.delivery_id,'accepted');
 assert.equal(send('第一条').delivered,true);
 assert.equal(send('第一条',a.operation_id,original.event).delivered,true);
 assert.throws(()=>send('不同的文本',a.operation_id),/操作编号/);
 assert.throws(()=>send('版本冲突',randomUUID(),original.event),/版本冲突/);
 for(const [entry,text] of [[b,'第二条'],[c,'第三条'],[send('第一条',randomUUID()),'第一条']]){
  const next=run();
  assert.equal(next.message,text);
  api.settleMessage(id,next.delivery_id,'accepted');
  assert.equal(receipt(entry).state,'accepted');
 }
 assert.deepEqual(api.messages(id),[]);
});

test('明确未送达更换投递号，断线只凭本次领取后的真实用户记录确认，旧同文不算',async t=>{
 const {api,id,send,ready,run,input,receipt}=await setup(t);
 ready();
 input('继续');
 const a=send('继续'),first=run();
 api.settleMessage(id,first.delivery_id,'rejected');
 assert.equal(receipt(a).state,'queued');
 assert.equal(run(),undefined);
 const now=Date.now();
 t.mock.method(Date,'now',()=>now+1500);
 const retry=run();
 assert.notEqual(retry.delivery_id,first.delivery_id);
 assert.equal(api.reconcileMessage(id),'claimed');
 api.settleMessage(id,retry.delivery_id,'uncertain');
 assert.equal(api.reconcileMessage(id),'uncertain');
 input('继续');
 assert.equal(api.reconcileMessage(id),'uncertain');
 assert.equal(run(),undefined);
 assert.equal(receipt(a).state,'uncertain');
 api.settleMessage(id,retry.delivery_id,'accepted');
 const b=send('新要求'),live=run();
 input('新要求');
 api.settleMessage(id,live.delivery_id,'uncertain');
 api.closeStorage();
 assert.equal(api.reconcileMessage(id),'accepted');
 assert.equal(api.reconcileMessage(id),'none');
 assert.equal(receipt(b).delivered,true);
 assert.equal(run(),undefined);
 const c=send('唤醒后消息'),wake=run();
 input('唤醒后消息',true);
 api.settleMessage(id,wake.delivery_id,'uncertain');
 assert.equal(api.reconcileMessage(id),'accepted');
 assert.equal(receipt(c).delivered,true);
});

test('手动策略保留待核对，恢复安全策略后自动对账，改写撤回有效，撤权后原副本仍可继续',async t=>{
 const {api,id,send,ready,run,input,receipt,record}=await setup(t);
 ready();
 const entry=send('已接收'),claim=run();
 input('已接收');
 api.settleMessage(id,claim.delivery_id,'uncertain');
 api.localRecoveryPolicy({op:'save',mode:'manual'});
 assert.equal(run(),undefined);
 assert.equal(receipt(entry).state,'uncertain');
 const pending=send('人工核对');
 api.localRecoveryPolicy({op:'save',mode:'safe'});
 assert.equal(run(),undefined);
 assert.equal(receipt(entry).state,'accepted');
 api.localRecoveryPolicy({op:'save',mode:'manual'});
 const next=run();
 api.settleMessage(id,next.delivery_id,'rejected');
 assert.equal(run(),undefined);
 assert.equal(receipt(pending).state,'rejected');
 api.removeMessage(id,pending.message_id,record().event,randomUUID());
 api.localRecoveryPolicy({op:'save',mode:'safe'});
 const edited=send('撤销发送');
 api.editMessage(id,edited.message_id,'替换后的草稿',record().event,randomUUID());
 assert.equal(run(),undefined);
 api.removeMessage(id,edited.message_id,record().event,randomUUID());
 assert.equal(receipt(edited).state,'removed');
 const withdrawn=send('原文');
 api.removeMessage(id,withdrawn.message_id,record().event,randomUUID());
 assert.equal(run(),undefined);
 const revoked=send('不允许发');
 api.localWorkspace({op:'revoke',bundle:'approved-messages',expected_version:1,operation_id:randomUUID()});
 const afterRevoke=run();
 assert.equal(afterRevoke.message,'不允许发');
 api.settleMessage(id,afterRevoke.delivery_id,'accepted');
 assert.equal(receipt(revoked).delivered,true);
 const followup=send('继续原副本');
 const followupClaim=run();
 assert.equal(followupClaim.message,'继续原副本');
 api.settleMessage(id,followupClaim.delivery_id,'accepted');
 assert.equal(receipt(followup).delivered,true);
});

test('消息在断线时先持久化，触发安全同站恢复，收到新终端确认前只保留一个待发条目',async t=>{
 const {api,id,send,run,receipt,record,files}=await setup(t);
 const r=record();
 Object.assign(r,{status:'running',reply:2,generation:3,interactions:7});
 r.context.binding=api.bindingFingerprint(r);
 await api.freezeWork(r,files,async()=>new Map(files).set('fix.txt',Buffer.from('ok')),[]);
 api.persist(r);
 r.status='interrupted';
 r.context.terminal={pending:[],uncertain:false};
 api.persist(r);
 const entry=send('等恢复后再发送');
 assert.equal(run(),undefined);
 assert.equal(entry.state,'queued');
 assert.equal(run(),undefined);
 let launch;
 await api.takeRecoveries(()=>false,p=>launch=p.launch);
 assert.ok(launch,JSON.stringify(api.eventsSince(id,entry.version)));
 try{
  assert.equal(launch.r.id,id);
  assert.doesNotMatch(launch.prompt,/等恢复后再发送/);
  assert.equal(launch.files.get('fix.txt').toString(),'ok');
  const next=record();
  next.status='answered';
  next.generation++;
  next.context.toolRuntime={terminal:'desk'};
  api.persist(next);
  const claim=run();
  assert.equal(claim.message,'等恢复后再发送');
  assert.equal(run(),undefined);
  api.settleMessage(id,claim.delivery_id,'accepted');
  assert.equal(receipt(entry).delivered,true);
  assert.equal(run(),undefined);
 }finally{launch.release()}
});

test('两小时原任务遇上游故障十分钟，连续重试只提交一次答复并保留命令回执',async t=>{
 const start=Date.now(),minute=60000;
 let now=start;
 t.mock.method(Date,'now',()=>now);
 const {api,id,record,send,receipt,run}=await setup(t,'continuous');
 const r=record(),guard=new api.ExecutionGuard();
 Object.assign(r,{status:'running',pid:process.pid,generation:1});
 r.context.toolRuntime={terminal:'desk'};
 assert.equal(api.retryPlan(r.context.configSnapshot.continuity).mode,'continuous');
 const user={role:'user',content:'保留原有测试用例'};
 const call={type:'function_call',name:'run',call_id:'cmd1',arguments:'{}'};
 const result={type:'function_call_output',call_id:call.call_id,output:'test passed'};
 const step={execution_id:randomUUID().replaceAll('-',''),tool:'run'};
 api.recordInteractions(r,[user],[call]);
 guard.commit([call]);
 for(const state of ['started','finished']){
  const data={...step,state,...(state==='finished'?{code:0}:{})};
  assert.ok(guard.event(data));
  api.persist(r,undefined,[{kind:'execution',data}]);
 }
 assert.deepEqual(guard.reconcile([result]),[result]);
 assert.equal(guard.uncertain,false);
 // Only the clock and remote HTTP transport are simulated. Keep the same
 // request bytes, task, execution journal and disk queue throughout backoff.
 now+=60*minute;
 const resumes=now+10*minute,attempts=[],commits=[],rounds=new Set();
 let pending;
 const clock={circuits:new api.MemoryCircuits(),now:()=>now,random:()=>0,sleep:async(ms,signal)=>{
  signal.throwIfAborted();
  assert.equal(ms,minute);
  rounds.add(record().retry.retry_round);
  pending??=send('恢复后请核对目录');
  assert.equal(send('恢复后请核对目录',pending.operation_id).message_id,pending.message_id);
  assert.equal(run(),undefined);
  now+=ms;
 }};
 const client={apiKey:'synthetic-only',baseURL:'https://example.invalid/v1'};
 const relay=api.interactiveRelay(r,client,new AbortController().signal,{
  clock,logicalRequest:{},
  request:async(url,init)=>{
   attempts.push([url,init.body.toString()]);
   if(now<resumes)return Response.json({error:{code:'no_available_accounts'}},{status:503,headers:{'retry-after':'60'}});
   return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',
    output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'保留测试并完成'}]}]}})+'\n\n');
  },
  committed(input,output){
   guard.commit(output);
   api.recordInteractions(r,input,output);
   commits.push(output);
  }
 });
 const body=Buffer.from(JSON.stringify({model:r.model,stream:true,store:false,input:[user,call,result]})).toString('base64');
 assert.equal((await relay({body,headers:{}})).code,200);
 assert.equal(now,resumes);
 assert.deepEqual([...rounds],[1,2]);
 assert.equal(attempts.length,11);
 assert.ok(attempts.every(([url,wire])=>url===client.baseURL+'/responses'&&wire===attempts[0][1]));
 assert.equal(commits.length,1);
 assert.equal(guard.uncertain,false);
 assert.throws(()=>guard.commit([call]),/重复/);
 assert.deepEqual(guard.reconcile([result]),[]);
 assert.equal(r.summary,'保留测试并完成');
 assert.equal(r.retry,undefined);
 assert.equal(r.timing.wait_ms,10*minute);
 assert.equal(r.context.receipts.length,1);
 assert.equal(r.context.latestUser,user.content);
 now+=50*minute;
 r.status='answered';r.reply=1;r.result={answer:r.summary};
 api.persist(r);
 api.closeStorage();
 const restored=record();
 assert.equal(restored.id,id);
 assert.equal(restored.generation,1);
 assert.equal(restored.meter.turns,1);
 assert.equal(restored.meter.retries,10);
 assert.equal(now-start,120*minute);
 const notices=api.eventsSince(id,0).flatMap(e=>e.notifications.map(n=>n.kind));
 for(const kind of ['tool.finished','recovery.restored','answer.ready'])assert.equal(notices.filter(n=>n===kind).length,1,kind);
 const claim=run();
 assert.equal(claim.id,pending.message_id);
 api.settleMessage(id,claim.delivery_id,'accepted');
 assert.equal(receipt(pending).delivered,true);
 assert.equal(run(),undefined);
});

test('退避期间断线，重开后同站只恢复一次，保留工具回执并按序投递追问',async t=>{
 const {api,id,send,run,receipt,record,files}=await setup(t);
 const r=record();
 let now=Date.now();
 t.mock.method(Date,'now',()=>now);
 const nextAt=now+10*60000;
 assert.equal(api.localRecoveryPolicy({op:'get'}).mode,'autonomous');
 assert.deepEqual(api.retryPlan(r.context.configSnapshot.continuity),{mode:'limited',limit:5});
 Object.assign(r,{status:'running',pid:process.pid,reply:2,generation:3,interactions:7,
  retry:{attempt:2,nextAt,reason:'429'}});
 api.recordInteractions(r,[{role:'user',content:'保留原有目录结构'}],[]);
 r.context.binding=api.bindingFingerprint(r);
 r.context.toolRuntime={terminal:'desk'};
 api.persist(r);
 const first=send('冷却中追加');
 assert.equal(run(),undefined);
 // The command finished before the next model request entered backoff.
 const evidence=[{tool:'run',state:'finished',code:0,execution_id:randomUUID()}];
 const edited=new Map(files).set('count.txt',Buffer.from('1\n'));
 const interrupted=record();
 interrupted.result={...await api.saveTurn(interrupted,files,edited,evidence,3),partial:true,evidence};
 interrupted.pid=undefined;
 interrupted.status='interrupted';
 interrupted.context.terminal={pending:[],uncertain:false,halted:true};
 interrupted.context.recoveryCause='disconnected';
 interrupted.context.savedInterruption=interrupted.result.manifest_sha256;
 api.persist(interrupted);
 assert.equal(run(),undefined);
 const second=send('离线中追加');
 api.closeStorage();
 assert.equal(send('冷却中追加',first.operation_id).message_id,first.message_id);
 const launches=[];
 const tick=()=>api.takeRecoveries(()=>false,p=>launches.push(p.launch));
 try{
  now=nextAt-1;
  assert.equal(api.requestRecovery(id).state,'pending');
  assert.equal(run(),undefined);
  await tick();
  assert.equal(launches.length,0);
  now++;
  await Promise.all([tick(),tick()]);
  assert.equal(launches.length,1);
  const [launch]=launches;
  assert.equal(launch.r.id,id);
  assert.equal(launch.r.provider,r.provider);
  assert.equal(launch.r.retry,undefined);
  assert.equal(launch.r.context.lastRecovery.replayed,false);
  assert.equal(launch.r.context.lastRecovery.mode,'autonomous');
  assert.equal(launch.r.context.lastRecovery.at,nextAt);
  assert.equal(launch.r.model,r.model);
  assert.match(launch.prompt,/保留原有目录结构/);
  assert.match(launch.prompt,/不要重做/);
  assert.equal(launch.files.get('count.txt').toString(),'1\n');
  assert.deepEqual(launch.evidence,evidence);
  assert.doesNotMatch(launch.prompt,/冷却中追加|离线中追加/);
  const next=record();
  next.status='answered';next.generation++;
  next.result={answer:'done'};
  api.persist(next);
  for(const entry of [first,second]){
   const claim=run();
   assert.equal(claim.id,entry.message_id);
   assert.equal(run(),undefined);
   api.settleMessage(id,claim.delivery_id,'accepted');
   assert.equal(receipt(entry).delivered,true);
  }
  assert.equal(run(),undefined);
  await tick();
  assert.equal(launches.length,1);
  assert.equal(api.eventsSince(id,0).filter(e=>e.kind==='task.rebuilding').length,1);
 }finally{for(const launch of launches)launch.release()}
});

test('退避结束不能替代工具回执，断线时排队的追问保持未送达',async t=>{
 const {api,id,send,run,receipt,record,files}=await setup(t);
 const r=record();
 let now=Date.now();
 t.mock.method(Date,'now',()=>now);
 r.status='running';
 r.context.binding=api.bindingFingerprint(r);
 await api.freezeWork(r,files,async()=>new Map(files),[]);
 api.persist(r);
 r.status='interrupted';
 r.retry={attempt:2,nextAt:now+10*60000,reason:'503'};
 const guard=new api.ExecutionGuard();
 guard.commit([{type:'function_call',call_id:'exec_1',name:'run',arguments:'{}'}]);
 assert.throws(()=>guard.reconcile([]),/结果不明/);
 r.context.terminal={pending:guard.ids,uncertain:guard.uncertain,halted:true};
 api.persist(r);
 const entry=send('请继续原任务');
 assert.equal(run(),undefined);
 api.closeStorage();
 now=r.retry.nextAt;
 assert.equal(api.requestRecovery(id).state,'review');
 let started=false;
 await api.takeRecoveries(()=>false,p=>{started=true;p.launch.release()});
 assert.equal(started,false);
 assert.equal(record().status,'interrupted');
 assert.equal(run(),undefined);
 assert.equal(receipt(entry).state,'queued');
 assert.deepEqual(record().context.terminal.pending,['exec_1']);
});

test('唤醒准备失败按指数退避，接管或主动编辑草稿后不重发原文',async t=>{
 const {api,id,record,send,receipt}=await setup(t);
 const r=record();
 r.status='sleeping';
 r.context.restorable=true;
 api.persist(r);
 const entry=send('重新打开原副本');
 let time=Date.now(),attempts=0;
 t.mock.method(Date,'now',()=>time);
 const tick=()=>api.takeAgentMessages(randomUUID(),()=>{attempts++;return true});
 tick();
 time+=999;tick();
 assert.equal(attempts,1);
 time++;tick();
 assert.equal(attempts,2);
 time+=1999;tick();
 assert.equal(attempts,2);
 time++;tick();
 assert.equal(attempts,3);
 api.editMessage(id,entry.message_id,'重新核对',record().event,randomUUID());
 time+=60000;tick();
 assert.equal(attempts,3);
 const manual=api.claimMessage(id,r.generation??0);
 api.settleMessage(id,manual.delivery_id,'accepted');
 assert.equal(receipt(entry).state,'removed');
 assert.equal(receipt(entry).delivered,false);
});

test('显式恢复归档未确认的自动消息，原回执可查，后续消息只投递一次',async t=>{
 const {api,id,send,run,receipt,record,files}=await setup(t);
 const r=record();
 Object.assign(r,{status:'running',reply:2,generation:3,interactions:7});
 r.context.binding=api.bindingFingerprint(r);
 await api.freezeWork(r,files,async()=>new Map(files),[]);
 api.persist(r);
 r.status='answered';r.pid=process.pid;
 r.context.toolRuntime={terminal:'desk'};
 api.persist(r);
 const a=send('未知结果的操作'),claim=run(),b=send('核对后继续');
 api.settleMessage(id,claim.delivery_id,'uncertain');
 const job=record();
 job.pid=undefined;job.status='interrupted';job.context.recoveryCause='review';
 job.context.terminal={pending:[],uncertain:false};
 api.persist(job);
 const result=api.requestRecovery(id,true);
 assert.equal(result.state,'pending',JSON.stringify(result));
 assert.deepEqual(result.archived_messages,[{message_id:a.message_id,delivery_id:claim.delivery_id}]);
 api.closeStorage();
 const prior=receipt(a);
 assert.equal(prior.state,'uncertain');
 assert.equal(prior.archived,true);
 assert.equal(prior.delivered,false);
 assert.equal(prior.queued,false);
 assert.equal(send('未知结果的操作').archived,true);
 assert.deepEqual(api.messages(id).map(m=>m.id),[b.message_id]);
 let launch;
 await api.takeRecoveries(()=>false,p=>launch=p.launch);
 assert.ok(launch);
 try{
  assert.doesNotMatch(launch.prompt,/未知结果的操作/);
  const next=record();
  next.status='answered';next.generation++;
  next.context.toolRuntime={terminal:'desk'};
  api.persist(next);
  const delivery=run();
  assert.equal(delivery.message,'核对后继续');
  api.settleMessage(id,delivery.delivery_id,'accepted');
  assert.equal(receipt(b).delivered,true);
  assert.equal(run(),undefined);
  assert.equal(receipt(a).state,'uncertain');
 }finally{launch.release()}
});

test('终端等待权限反馈时主端可直接发送继续，无需重建',async t=>{
 const {api,ready,record,send,run,receipt}=await setup(t);
 ready();
 const r=record();
 r.status='interrupted';
 r.context.awaitingInput=true;
 api.persist(r);
 const q=send('继续');
 const claim=run();
 assert.equal(claim.message,'继续');
 api.settleMessage(r.id,claim.delivery_id,'accepted');
 assert.equal(receipt(q).delivered,true);
});
