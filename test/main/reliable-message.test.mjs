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
  export {requestAutoStart,takeAutoStarts} from './src/permissions/auto-start.ts';
  export {requestAgentMessage,takeAgentMessages} from './src/application/agent-message.ts';
  export {localRecoveryPolicy} from './src/application/recovery-policy.ts';
  export {bindingFingerprint} from './src/runtime/idle.ts';
  export {freezeWork} from './src/runtime/progress.ts';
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
 const {job}=api.projectIntent({bundle,task:'测试可靠消息'});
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
