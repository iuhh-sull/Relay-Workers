import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fixture} from '../qa/fixture.mjs';

const use=async t=>{
 const f=await fixture(`
  export {DeskSession} from './src/application/delivery.js';
  export {deskAction} from './src/application/workbench.js';
  export {writeFact} from './src/sessions/facts.js';
  export {confirmEffort} from './src/runtime/effort.js';
  export {runtimeHostV1} from './src/runtime/host.js';
  export {requestStop} from './src/orchestration/control.js';
  export {withAdmission,dispatch,scheduleJob} from './src/orchestration/scheduler.js';`);
 t.after(f.close);
 return f;
};
test('历史读取不能把较晚的答复交给旧版详情，刷新后沿原游标只取一次',async t=>{
 const {api,make}=await use(t);
 const r=make(), s=api.store(), before=r.event;
 const q={action:'conversation',job_id:r.id,after:0};
 const fact=(kind,text,seq)=>api.writeFact(s,r.id,r.event,1,{kind:'interaction',data:{kind,text,seq}});
 fact('user','第一条',1);
 r.status='answered';r.result={answer:'第二条'};api.persist(r);
 assert.ok(r.event>before);
 fact('assistant','第二条',2);
 const first=await api.deskAction({...q,through_event:before});
 assert.deepEqual(first.items.map(v=>v.text),['第一条']);
 assert.equal(first.newer,true);
 assert.equal(first.more,false);
 const after=first.items[0].cursor;
 const next=await api.deskAction({...q,after,through_event:r.event});
 assert.deepEqual(next.items.map(v=>v.text),['第二条']);
 assert.equal(next.newer,undefined);
 assert.deepEqual((await api.deskAction(q)).items,[...first.items,...next.items]);
 assert.deepEqual((await api.deskAction({...q,after:next.items[0].cursor})).items,[]);
});
test('同一槽位的预留同时约束其他进程创建和排队晋级，异常退出后可收回',async t=>{
 const {api,tmp,url}=await use(t);
 const need=[{provider:'demo',tokens:0,bytes:0}],budget={slots:1};
 const r=api.scheduleJob(api.jobInput.parse({task:'排队',classification:'public',provider:'demo',
  approved_providers:['demo']}),{priority:1,group:'g',depends_on:[]},randomUUID(),0);
 const child=code=>{
  const p=spawnSync(process.execPath,['--input-type=module','-e',
   'import * as api from '+JSON.stringify(url)+';const need='+JSON.stringify(need)+';'+code],
   {cwd:tmp,env:{LOCALAPPDATA:tmp,HOME:tmp,USERPROFILE:tmp,TMPDIR:tmp},timeout:10000});
  assert.equal(p.status,0,p.stderr.toString());
  return p.stdout.toString().trim();
 };
 assert.throws(()=>api.withAdmission(need,()=>{
  const other=child(`console.log(api.dispatch(Date.now(),{slots:1}).length);
   try{api.withAdmission(need,()=>console.log('duplicate'),{slots:1})}catch(e){console.log(e.message)}`);
  assert.match(other,/^0\n全局环境不足/);
  throw Error('cancelled');
 },budget),/cancelled/);
 assert.equal(api.store().db.prepare("SELECT count(*) n FROM meta WHERE key GLOB 'scheduler:hold:*'").get().n,0);
 child('api.withAdmission(need,()=>process.exit(0),{slots:1})');
 assert.equal(api.withAdmission(need,()=>true,budget),true);
 assert.equal(api.store().db.prepare("SELECT count(*) n FROM meta WHERE key GLOB 'scheduler:hold:*'").get().n,0);
 assert.deepEqual(api.dispatch(Date.now(),budget),[r.job_id]);
 assert.equal(api.withAdmission(need,()=>true,budget),true,'待确认不占位');
 const release=api.lease(r.job_id);
 try{assert.throws(()=>api.withAdmission(need,()=>{},budget),/全局环境不足/)}
 finally{release()}
 assert.equal(api.withAdmission(need,()=>true,budget),true);
});
test('无主答复可封存，未核实执行及排队消息保留现场，不误报中断完成',async t=>{
 const {api,make}=await use(t);
 const r=make();
 r.status='answered';r.result={answer:'答复'};api.persist(r);
 const mid=api.enqueue(r.id,'保留消息');
 assert.throws(()=>api.requestStop(r.id,'finish',r.event),/冲突/);
 assert.throws(()=>api.requestStop(r.id,'finish'),/待核对/);
 api.removeMessage(r.id,mid);
 assert.equal(api.requestStop(r.id,'finish').status,'completed');
 assert.equal(api.readCheckpoint(r.id).record.result.answer,'答复');
 const s=make();
 s.status='interrupted';s.context.terminal={uncertain:true};api.persist(s);
 assert.throws(()=>api.requestStop(s.id,'finish'),/待核对/);
 s.context.terminal.uncertain=false;api.persist(s);
 assert.equal(api.requestStop(s.id,'finish').status,'closed');
});
test('改档仅授权给接管者的下一次匹配请求，其他页面、旧世代与降级被阻止',async t=>{
 const {api,make}=await use(t);
 const r=make('手动改档','persistent');
 const first={operation:randomUUID(),revision:r.revision,generation:0,effort:'ultra'};
 const proof=api.confirmEffort(r,first);
 api.persist(r,r.event,[{kind:'approval',data:proof}]);
 assert.equal(api.read(r.id).revision,2);
 assert.throws(()=>api.confirmEffort(r,first),/状态/);
 r.status='answered';r.result={answer:'ok'};api.persist(r);
 const desk=new api.DeskSession(r.id,r.revision);
 desk.keys=()=>{};
 const owner='page1',lease=desk.lease.control({op:'acquire',owner});
 const choice={owner,generation:lease.generation,effort:'persistent',expected_version:r.event,operation_id:randomUUID()};
 assert.throws(()=>desk.chooseEffort({...choice,owner:'page2'}),/控制权/);
 desk.chooseEffort(choice);
 desk.lease.control({op:'release',owner,generation:lease.generation});
 assert.equal(desk.consumeEffort(),undefined);
 const next=desk.lease.control({op:'acquire',owner});
 assert.throws(()=>desk.chooseEffort(choice),/控制权/);
 desk.chooseEffort({...choice,generation:next.generation});
 const grant=desk.consumeEffort();
 assert.equal(desk.consumeEffort(),undefined);
 assert.throws(()=>api.confirmEffort(r,grant,'medium'),/未使用/);
 assert.throws(()=>api.confirmEffort(r,{...grant,generation:5},'persistent'),/状态/);
 assert.equal(r.job.effort,'ultra');
 api.confirmEffort(r,grant,'disabled',['high']);
 assert.equal(r.job.effort,'persistent');
 assert.equal(r.context.configSnapshot.sources.model_reasoning_effort,'session');
 assert.equal(r.revision,2);
});
test('绑定的停止本轮等待对应通知，保留队列，不允许旧轮或重复中止',async t=>{
 const {api,make}=await use(t);
 const r=make();
 r.status='running';api.persist(r);
 const queued=api.enqueue(r.id,'下一轮');
 let requests=0;
 const listeners=new Set();
 const host=api.runtimeHostV1;
 const connection={
  subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
  async request(method,params){
   assert.equal(method,'turn/interrupt');assert.deepEqual(params,{threadId:'thread',turnId:'turn'});
   requests++;
   for(const fn of listeners)fn({method:'turn/completed',params:{threadId:'thread',generation:0,turn:{id:'turn',status:'interrupted'}}});
   return {accepted:true};
  }
 };
 const binding={apiVersion:1,connection,threadId:'thread',generation:0,revision:r.revision,
  methods:['turn/interrupt'],authorized:()=>true,currentTurn:()=> 'turn'};
 const off=host.bind(r.id,binding);
 try{
  const q={action:'local_interrupt',job_id:r.id,expectedTurnId:'turn'};
  await assert.rejects(api.deskAction({...q,expectedTurnId:'previous'}));
  assert.deepEqual(await api.deskAction(q),{ok:true,turnId:'turn',status:'interrupted'});
  await assert.rejects(api.deskAction(q));
  assert.equal(requests,1);
  assert.deepEqual(api.messages(r.id),[{id:queued,message:'下一轮'}]);
 }finally{off()}
 assert.equal(listeners.size,0);
 assert.equal(host.capabilities(r.id).interrupt,false);
});
