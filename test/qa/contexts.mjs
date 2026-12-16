import assert from 'node:assert/strict';
import {user,call,result,textItem,candidate} from './drivers.mjs';

// Deliver server events before or after the RPC response. Only the transport is simulated.
export function server(c,fault='none'){
  const {api,int,tag,clock}=c;
  let notify,close,received=0,subscribed=0,valid=true;
  const rpc=new api.AppServer({
    subscribe(emit,stop){notify=emit;close=stop;subscribed++;return ()=>subscribed--},
    async request(method,{threadId}){
      assert.equal(method,'thread/compact/start');
      received++;
      const turnId='turn-'+tag;
      function send(method,params){clock.advance(int(1,50));notify({method,params:{threadId,...params}})}
      function events(){
        if(fault==='disconnect'){close();return}
        if(fault==='503'){send('error',{code:503});return}
        if(fault==='stale')valid=false;
        send('turn/started',{turn:{id:turnId}});
        send('item/completed',{turnId:fault==='wrong'?'late':turnId,item:{type:'contextCompaction',id:tag,status:'completed'}});
        send('turn/completed',{turn:{id:turnId,status:fault==='failed'?'failed':'completed'}});
      }
      if(fault==='late')setImmediate(events);else events();
      return {};
    }
  });
  return {rpc,allowed:()=>valid,check(){
    assert.equal(received,1);
    assert.equal(subscribed,0);
  }};
}

export async function compression(c,n){
  const {api,make,int,tag}=c;
  const r=make(tag);
  r.status='running';
  const tools=Array.from({length:5},(_,i)=>call(tag+i));
  const users=[user(tag),user(tag)];
  const split=textItem(tag);split.content=[...tag].map(text=>({type:'output_text',text}));
  api.recordInteractions(r,users,[split,...tools,{type:'reasoning'}]);
  assert.equal(r.interactions,8);
  const receipt=tools.map(t=>result(t.call_id,tag));
  const history=[...users,...tools,...receipt];
  for(let i=8;i<90;i++){
    api.recordInteractions(r,history,[textItem(tag+i)]);
    assert.equal(r.interactions,i+1);
    assert.equal(api.shouldRollover(r),i===89);
    if(i===74)assert.ok(r.context.prepared.includes(tag));
    if(i===79)assert.ok(r.context.reminder);
    if(i===84)assert.equal(r.context.checkedAt,85);
  }
  r.context.terminal={pending:[tag]};
  assert.ok(!api.canRollover(r));
  delete r.context.terminal;
  const fault=['wrong','disconnect','stale','failed','no-effect','503','late','none'][n%8];
  const service=server(c,fault);
  const args={threadId:tag,generation:int(0,100),signal:new AbortController().signal,
    allowed:service.allowed,verify:async()=>fault!=='no-effect'};
  const first=service.rpc.compact(args);
  const duplicate=service.rpc.compact(args);
  const both=await Promise.allSettled([first,duplicate]);
  assert.equal(both[1].status,'rejected');
  assert.match(both[1].reason.message,/不可压缩/);
  if(['late','none'].includes(fault)){
    assert.deepEqual(both[0].value,{threadId:tag,generation:args.generation,turnId:'turn-'+tag,itemId:tag});
  }else{
    assert.equal(both[0].status,'rejected');
    assert.match(both[0].reason.message,/未确认/);
  }
  service.check();
  assert.equal(r.interactions,90);
  return fault==='none'?'early-duplicate':fault;
}

export async function handoff(c,n){
  const {api,make,tag,int}=c;
  const effort=['high','ultra','persistent'][int(0,2)];
  const r=make(tag,effort);
  r.status='running';r.context.threshold=int(20,90);
  r.meter.used=int(1,20000);r.meter.turns=int(1,44);
  r.job.token_budget=r.meter.used+int(5,9999);
  const count=r.context.threshold;
  api.recordInteractions(r,[user('新要求 '+tag)],Array.from({length:count-1},(_,i)=>textItem(tag+i)));
  assert.equal(api.shouldRollover(r),true);
  api.persist(r);
  const cp=api.checkpointJob(r.id);
  const before=api.read(r.id);
  const hazard=['pending','uncertain','controlled','approval','retryable'][int(0,4)];
  r.context.terminal={[hazard]:hazard==='pending'?[tag]:true};
  assert.equal(api.canRollover(r),false,hazard);
  assert.throws(()=>api.completeRollover(r),/安全/);
  delete r.context.terminal;
  const prompt=api.handoffPrompt(api.handoffText(r),[user('追加 '+tag)],[result(tag,'已核实 '+tag)]);
  for(const text of [tag,'新要求 '+tag,'追加 '+tag,'已核实 '+tag,r.id,r.staged,effort])assert.ok(prompt.includes(text));
  const fault=['model','lost','timeout','disconnect','takeover','tool','background','downgrade'][n%8];
  await candidate(c,prompt,fault,effort);
  assert.deepEqual(api.read(r.id),before);
  assert.equal(api.readCheckpoint(r.id,cp.id).sha256,cp.sha256);
  await candidate(c,prompt,'none',effort);
  api.completeRollover(r,prompt);api.persist(r);
  assert.deepEqual([r.generation,r.interactions,r.context.window,r.job.token_budget,r.provider,r.meter.used,r.meter.turns],
    [1,count,0,before.job.token_budget,'demo',before.meter.used,before.meter.turns]);
  assert.equal(api.shouldRollover(r),false);
  assert.throws(()=>api.persist(before),/冲突|过期/);
  api.recordInteractions(r,[user(prompt)],[textItem('继续')]);
  assert.equal(r.interactions,count+1);
  const recovery=r.context.recoveryId;
  api.recordInteractions(r,[],Array.from({length:count-1},()=>textItem('重复计划')));
  assert.ok(api.shouldRollover(r));
  api.completeRollover(r);
  assert.equal(r.context.recoveryId,recovery);
  assert.throws(()=>api.completeRollover(r),/安全/);
  return fault+'-'+hazard;
}

export async function continuity(c,n){
  const {api,make,tag,int}=c;
  const r=make(tag,'persistent'),id=r.id;
  const draft='未发送 '+tag;
  r.context.draft=draft;
  r.context.threshold=int(30,75);
  r.status='running';
  const k=n%4;
  const fault=['controlled','permission','tool-pending','approval'][k];
  const pending=call(tag);
  const guard=new api.ExecutionGuard();guard.commit([pending]);
  api.recordInteractions(r,[user(tag)],[pending,...Array.from({length:r.context.threshold-2},(_,i)=>textItem(i+tag))]);
  assert.ok(api.shouldRollover(r));
  api.persist(r);
  if(k===0)r.context.terminal={controlled:true};
  if(k===1)r.context.revoked=true;
  if(k===2)r.context.terminal={pending:guard.ids};
  if(k===3)r.context.approval=true;
  api.persist(r);
  assert.equal(api.canRollover(r),false);
  const m='新要求 '+tag;
  const mid=api.enqueue(id,m,tag);
  const cp=api.checkpointJob(id);
  api.closeStorage();
  const work=api.read(id);
  assert.equal(api.readCheckpoint(id).sha256,cp.sha256);
  assert.deepEqual(api.messages(id),[{id:mid,message:m}]);
  assert.equal(api.canRollover(work),false);
  const receipts=guard.reconcile([result(tag,'完成 '+tag)]);
  assert.equal(receipts.length,1);
  assert.deepEqual(guard.reconcile(receipts),[]);
  // Explicit local acknowledgement after rechecking control, permission or the completed tool.
  delete work.context.terminal;delete work.context.approval;delete work.context.revoked;
  api.persist(work);
  assert.equal(api.canRollover(work),true);
  const prompt=api.handoffPrompt(api.handoffText(work),[],receipts);
  await candidate(c,prompt,'none','persistent');
  api.completeRollover(work,prompt);
  api.persist(work);
  api.closeStorage();
  const resumed=api.read(id);
  assert.deepEqual([resumed.provider,resumed.model,resumed.job.effort,resumed.job.task,resumed.context.draft,resumed.generation],
    ['demo','sim','persistent',tag,draft,1]);
  assert.equal(api.snapshot(resumed).get('input.txt').toString(),tag);
  assert.deepEqual(api.factsSince(id,0,'handoff').map(x=>x.data.to_generation),[1]);
  assert.throws(()=>api.claimMessage(id,0),/过期/);
  const claim=api.claimMessage(id,1);
  assert.equal(claim.id,mid);
  api.settleMessage(id,claim.delivery_id,'accepted');
  assert.equal(api.factsSince(id,0,'message')[0].data.text,m);
  return fault;
}
