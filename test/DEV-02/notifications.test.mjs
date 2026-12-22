import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fixture} from '../qa/fixture.mjs';
import {ledgerTest} from '../qa/evidence.mjs';

const {api,make,tmp,close}=await fixture(`
 export {notifications,events,waitFor} from './src/interfaces/wait.js';
 export {recordReview} from './src/artifacts/receipt.js';
 export {interactiveRelay} from './src/relay.js';
 export {compactJob} from './src/context/coordinator.js';
 export {MemoryCircuits} from './src/transport/circuit.js';
 export {append} from './src/sessions/events.js';
 export {changedJobs} from './src/application/workbench.js';
 export {checkFor,decisionFor} from './src/artifacts/outcome.js';
`);
after(close);
const secret='私有合成材料不可进入通知';
const last=id=>api.notifications(id,api.read(id).event-1).events[0];
const kinds=event=>event.notifications.map(n=>n.kind);
const names=id=>kinds(last(id));

test('同一事件归并答复和文件变更，通知投影不含正文、工具参数、错误、路径和任务状态详情',async()=>{
 const r=make(secret),{id}=r;
 assert.deepEqual(names(id),['task.created','approval.required']);
 r.status='running';r.pid=process.pid;r.activity.push(secret);r.error=secret;api.persist(r);
 assert.deepEqual(names(id),['task.progress']);
 const wait=api.waitFor(id,2,r.event);
 r.status='answered';r.summary=secret;r.reply=1;
 r.result={answer:secret,artifacts:[{file:secret}],count:67,manifest_sha256:secret};
 api.persist(r);
 assert.equal((await wait).event,r.event);
 assert.deepEqual(last(id).notifications,[{kind:'answer.ready'},{kind:'files.changed',count:67}]);
 r.status='completed';delete r.pid;api.persist(r);
 assert.deepEqual(names(id),['resource.released']);
 assert.ok(JSON.stringify(api.events(id,0)).includes(secret));
 const page=api.notifications(id,0);
 assert.deepEqual(page.events.map(row=>row.event),[1,2,3,4]);
 assert.deepEqual(Object.keys(page.events[0]).sort(),['at','event','job_id','kind','notifications','phase']);
 assert.ok(!JSON.stringify(page).includes(secret));
 assert.equal(api.read(id).event,4);
 assert.ok(!fs.readFileSync(path.join(api.dir(id),'events.jsonl'),'utf8').includes('notifications'));
});

test('旧事件、未知分类和队列均保留游标，80 条翻页并跨关闭重开续读',()=>{
 const {id}=make();
 const [legacy]=api.eventsSince(id,0);
 delete legacy.notifications;
 api.transaction(s=>{
  const update=s.db.prepare('UPDATE events SET body=? WHERE job=? AND seq=?');
  const write=(seq,row)=>update.run(s.vault.seal('event:'+id+':'+seq,row),id,seq);
  write(1,legacy);
  for(let i=0;i<81;i++)api.append(s,id,'message.queued',{message_id:secret});
  write(2,{...legacy,event:2,kind:'message.queued',notifications:[
   {kind:secret},{kind:'task.progress',count:secret,extra:secret},null
  ]});
 });
 const first=api.notifications(id,0);
 assert.equal(first.last_event,80);
 assert.equal(first.events.length,80);
 assert.deepEqual(first.events[0].notifications,[]);
 assert.deepEqual(first.events[1].notifications,[{kind:'task.progress'}]);
 assert.ok(!JSON.stringify(first).includes(secret));
 api.closeStorage();
 const next=api.notifications(id,first.last_event);
 assert.deepEqual(next.events.map(e=>e.event),[81,82]);
 assert.deepEqual(next.events.map(kinds),[[],[]]);
 assert.deepEqual(api.notifications(id,82),{job_id:id,last_event:82,events:[]});
 assert.throws(()=>api.notifications(id,-1),/游标/);
 assert.throws(()=>api.notifications(randomUUID(),0),/不存在/);
});

test('以本机执行回执区分工具调用、完成、失败和待核对，事务回滚不发通知',()=>{
 const r=make(),{id}=r;
 r.status='running';
 r.context.terminal={pending:[secret],uncertain:true};
 api.persist(r);
 assert.deepEqual(names(id),['task.progress']);
 const save=(state,extra={})=>api.persist(r,undefined,[{kind:'execution',
  data:{execution_id:'a'.repeat(32),tool:'run',command:secret,state,...extra}}]);
 const db=api.store().db;
 db.exec("CREATE TRIGGER refuse BEFORE INSERT ON facts BEGIN SELECT RAISE(ABORT,'receipt fault'); END");
 try{assert.throws(()=>save('started'),/receipt fault/)}
 finally{db.exec('DROP TRIGGER refuse')}
 assert.equal(api.notifications(id,r.event).events.length,0);
 for(const state of ['started','finished','failed','uncertain']){
  save(state);
  assert.deepEqual(names(id),['tool.'+state]);
 }
 save('failed',{uncertain:true});
 assert.deepEqual(names(id),['tool.uncertain']);
 api.persist(r,undefined,[{kind:'execution',data:{call_id:secret,output:secret}}]);
 assert.deepEqual(names(id),['task.progress']);
 api.persist(r,undefined,[{kind:'approval',data:{code:'operation_denied',executed:false}}]);
 assert.deepEqual(names(id),['approval.denied']);
 assert.ok(!JSON.stringify(api.notifications(id,0)).includes(secret));
});

test('本机合成 503 后等待、实际重试和收到完整响应依次记录，不按错误文字猜测恢复或额度',async()=>{
 const r=make('本机测试','persistent'),{id}=r;
 r.status='running';r.activity.push('HTTP 503');api.persist(r);
 assert.deepEqual(names(id),['task.progress']);
 let now=0,requests=0;
 const clock={now:()=>now,random:()=>0,circuits:new api.MemoryCircuits(),sleep:async ms=>{now+=ms}};
 const send=api.interactiveRelay(r,{baseURL:'https://example.invalid/v1',apiKey:'offline-test'},
  new AbortController().signal,{clock,request:async()=>{
   if(++requests===1)return new Response('{}',{status:503});
   const output=[{type:'message',role:'assistant',content:[{type:'output_text',text:secret}]}];
   return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output}})+'\n\n');
  }});
 const body=Buffer.from(JSON.stringify({model:'sim',reasoning:{effort:'disabled'},stream:true,
  store:false,input:[{role:'user',content:r.job.task}]})).toString('base64');
 assert.equal((await send({body})).code,200);
 assert.equal(requests,2);
 const history=api.notifications(id,0).events.map(kinds);
 assert.deepEqual(history.flat().filter(k=>k.startsWith('recovery.')),
  ['recovery.wait','recovery.503','recovery.retry','recovery.restored']);
 assert.ok(history.findIndex(items=>items.includes('recovery.retry'))<
  history.findIndex(items=>items.includes('recovery.restored')));
 assert.ok(!history.flat().includes('usage.warning'));
 assert.ok(!history.flat().includes('answer.ready'));
 assert.ok(!JSON.stringify(api.notifications(id,0)).includes(secret));
});

test('正式核验仅为已核实的指定测试记录通过或失败，跳过、截断、无证据、旧结果和预览不代替核验',()=>{
 const r=make(),{id}=r;
 r.status='answered';
 const run=body=>{
  fs.writeFileSync(path.join(tmp,'ledger.test.mjs'),"import test from 'node:test';"+body);
  return ledgerTest(tmp);
 };
 const pass=run("test('pass',()=>{});"),fail=run("test('fail',()=>{throw Error('fail')});");
 const skip=run("test.skip('skip',()=>{});");
 assert.deepEqual([pass.test.status,fail.test.status,skip.test.status],[0,1,0]);
 const verify=(evidence,expected,kind='worker_verify',commands=[pass.command])=>{
  r.reply=(r.reply??0)+1;
  r.result={answer:secret,evidence};
  api.persist(r);
  assert.deepEqual(names(id),['answer.ready']);
  const op=randomUUID();
  const record=()=>api.recordReview(id,kind,commands,[],op,r.event);
  const first=record();
  assert.equal(record().version,first.version);
  assert.equal(first.version,r.event+1);
  assert.deepEqual(names(id),['tests.recorded',...expected]);
 };
 verify(fail.evidence,['tests.failed']);
 assert.deepEqual(last(id).notifications.at(-1),{kind:'tests.failed',count:1});
 verify(pass.evidence,['tests.passed']);
 verify(skip.evidence,[]);
 verify([],[]);
 verify(fail.evidence,[],'worker_verify',[]);
 verify(fail.evidence,[],'worker_review');
 verify([...fail.evidence,{tool:'write_file'}],[]);
 verify([fail.evidence[0],{...fail.evidence[1],truncated:true}],[]);
 verify([...fail.evidence,...pass.evidence],['tests.passed']);
 assert.ok(!JSON.stringify(api.notifications(id,0)).includes('ledger.test.mjs'));
});

test('确认压缩完成、无回执和失去授权三条路径，交接、接管归还及用量提醒只在变化时触发',async()=>{
 for(const outcome of ['completed','failed','uncertain']){
  const r=make(),{id}=r;
  r.status='running';api.persist(r);
  const ctrl=new AbortController();
  await api.compactJob(r,{threadId:'offline',allowed:()=>true,signal:ctrl.signal,server:{
   async compact({threadId,generation}){
    if(outcome==='failed')throw Error('no receipt');
    if(outcome==='uncertain')ctrl.abort();
    return {threadId,generation,turnId:secret,itemId:secret};
   }
  }});
  const compact=api.notifications(id,0).events.flatMap(kinds).filter(x=>x.startsWith('compact.'));
  assert.deepEqual(compact,['compact.started','compact.'+outcome]);
  api.persist(r);
  assert.deepEqual(names(id),['task.progress']);
 }
 const r=make(),{id}=r;
 r.status='running';r.context.terminal={controlled:true};api.persist(r);
 assert.deepEqual(names(id),['control.acquired']);
 r.context.terminal.controlled=false;r.generation=1;api.persist(r);
 assert.deepEqual(names(id),['control.released','session.handoff']);
 r.job.token_budget=10;r.meter.used=10;api.persist(r);
 assert.deepEqual(names(id),['usage.updated','usage.warning']);
 api.persist(r);
 assert.deepEqual(names(id),['task.progress']);
 r.retry={attempt:1,nextAt:Date.now(),reason:secret,window:['tokens']};api.persist(r);
 assert.deepEqual(names(id),['recovery.wait','usage.warning']);
 r.retry=undefined;api.persist(r);
 assert.deepEqual(names(id),['task.progress']);
});

test('中断副本不提示有答复，安全休眠与意外退出分别记录资源释放',()=>{
 const r=make(),{id}=r;
 r.status='interrupted';r.result={answer:secret,partial:true,count:1};api.persist(r);
 assert.deepEqual(names(id),['recovery.interrupted','files.changed']);
 r.status='answered';r.reply=1;r.result={answer:secret};api.persist(r);
 api.sleepJob(id,r.event,Date.parse(r.updated)+600001);
 assert.deepEqual(names(id),['resource.released']);
 const orphan=make();
 orphan.status='running';orphan.pid=2147483647;
 orphan.context.terminal={controlled:true,uncertain:true,pending:[secret]};
 orphan.context.compact={state:'running',ownerPid:orphan.pid,op:secret};
 api.persist(orphan);
 assert.ok(api.recoverOrphans().tasks>=1);
 assert.deepEqual(new Set(names(orphan.id)),new Set(['control.released','tool.uncertain','compact.uncertain',
  'recovery.interrupted','resource.released']));
 assert.ok(!JSON.stringify(api.notifications(orphan.id,0)).includes(secret));
});

test('六次 503 后手动恢复原轮，仅确认完整响应后提示一次恢复',async()=>{
 const r=make('仅在本机演练','persistent'),{id}=r;
 let now=0,requests=0;
 const clock={now:()=>now,random:()=>0,circuits:new api.MemoryCircuits(),sleep:async ms=>{now+=ms}};
 const send=api.interactiveRelay(r,{baseURL:'https://example.invalid/v1',apiKey:'offline-test'},
  new AbortController().signal,{clock,logicalRequest:{},request:async()=>{
   if(++requests<=6)return new Response('{}',{status:503});
   const output=[{type:'message',role:'assistant',content:[{type:'output_text',text:secret}]}];
   return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output}})+'\n\n');
  }});
 const payload={body:Buffer.from(JSON.stringify({model:'sim',reasoning:{effort:'disabled'},stream:true,
  store:false,input:[{role:'user',content:r.job.task}]})).toString('base64')};
 await assert.rejects(send(payload),/503/);
 assert.equal(requests,6);
 r.status='interrupted';api.persist(r);
 const before=api.notifications(id,0).events.flatMap(kinds);
 assert.equal(before.filter(n=>n==='recovery.503').length,6);
 assert.ok(!before.includes('recovery.restored'));
 const after=r.event;
 assert.equal((await send(payload)).code,200);
 const retried=api.notifications(id,after).events.flatMap(kinds);
 assert.deepEqual(retried.filter(k=>k==='recovery.retry'||k==='recovery.restored'),['recovery.retry','recovery.restored']);
 assert.equal(r.timing.latest.attempt,1);
 assert.equal(r.timing.latest.resumed,true);
 assert.equal(r.meter.turns,1);
});

test('等待中的 256 个进度事件不逐条解密，推送同一任务只传末尾序号',async t=>{
 const r=make(),{id}=r;
 r.status='running';api.persist(r);
 const {cursor}=api.changedJobs(),{vault}=api.store();
 const open=t.mock.method(vault,'open');
 const wait=api.waitFor(id,0.35);
 api.transaction(s=>{for(let i=0;i<256;i++)api.append(s,id,'task.updated',{activity:secret})});
 const result=await wait;
 assert.equal(result.timed_out,true);
 assert.equal(result.event,r.event+256);
 const page=api.changedJobs(cursor);
 assert.deepEqual(page.jobs,[{id,event:result.event}]);
 assert.deepEqual(api.changedJobs(page.cursor).jobs,[]);
 const labels=open.mock.calls.map(c=>c.arguments[0]);
 assert.ok(labels.length<=3&&labels.every(k=>k.startsWith('task:')),labels.join(','));
});

test('旧版 v2 库 5000 条进度自动补索引，核验、通知和推送均走范围查询',t=>{
 const r=make(),{id}=r;
 r.status='answered';r.result={answer:secret};r.reply=1;api.persist(r);
 const {version}=api.recordReview(id,'worker_verify',[],[],randomUUID(),r.event);
 const select='SELECT seq,body FROM events WHERE job=? AND kind=? AND seq<=? ORDER BY seq DESC LIMIT 1';
 const explain=(sql,...args)=>api.store().db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(q=>q.detail).join(' ');
 api.transaction(s=>{
  s.db.exec('DROP INDEX event_by_kind');
  for(let i=0;i<5000;i++)api.append(s,id,'task.updated',{activity:secret});
 });
 const before=api.read(id);
 assert.doesNotMatch(explain(select,id,'worker_verify',before.event),/event_by_kind/);
 const global=api.changedJobs().cursor;
 api.closeStorage();
 const after=api.read(id);
 assert.equal(api.store().db.prepare('PRAGMA user_version').get().user_version,2);
 assert.deepEqual(after,before);
 assert.equal(api.changedJobs().cursor,global);
 assert.equal(api.checkFor(after).event,version);
 assert.equal(api.decisionFor(after),undefined);
 const typed=explain(select,id,'worker_verify',after.event);
 const local=explain('SELECT seq,body FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT 80',id,0);
 const updates=explain('SELECT rowid AS cursor,job,seq FROM events WHERE rowid>? ORDER BY rowid LIMIT 256',global);
 for(const query of [typed,local,updates]){
  t.diagnostic(query);
  assert.match(query,/SEARCH events/);
  assert.doesNotMatch(query,/SCAN |TEMP B-TREE/);
 }
 assert.match(typed,/event_by_kind .*job=.*kind=.*seq/);
 assert.match(local,/job=.*seq/);
 assert.match(updates,/INTEGER PRIMARY KEY/);
 assert.equal(api.notifications(id,after.event-1).last_event,after.event);
 api.closeStorage();
 assert.equal(api.checkFor(api.read(id)).event,version);
});
