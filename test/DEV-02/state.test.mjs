import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {build} from 'esbuild';
import {execFile,default as cp} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const temp=fs.mkdtempSync(path.join(import.meta.dirname,'fixture-'));
const prev=process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA=temp;
let api;
after(()=>{
 api?.closeStorage();
 if(prev===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=prev;
 fs.rmSync(temp,{recursive:true,force:true});
});
const out=await build({
 stdin:{contents:`export * from './src/state.js';
  export {DeskSession} from './src/application/delivery.js';
  export {recordInteractions,completeRollover} from './src/context/index.js';
  export {state,jobInput} from './src/policy.js';
  export {store} from './src/storage/database.js';
  export {dpapi} from './src/storage/crypto.js';`,resolveDir:process.cwd()},
 format:'esm',platform:'node',target:'node24',bundle:true,write:false,packages:'external',
 plugins:[{name:'offline',setup(b){
  b.onResolve({filter:/gateway\.js$/},()=>({path:'offline',namespace:'local'}));
  b.onLoad({filter:/.*/,namespace:'local'},()=>({contents:'export function safeEnv(){throw Error("offline")}' }));
 }}]
});
const fixture=path.join(temp,'fixture.mjs');
fs.writeFileSync(fixture,out.outputFiles[0].contents);
fs.writeFileSync(path.join(temp,'profiles.json'),JSON.stringify({
 providers:{demo:{baseURL:'https://example.invalid/v1',secret:'WORKER_DEMO_KEY',model:'sim',backend:'codex'}},
 roles:{general:'offline'}
}));
const url=pathToFileURL(fixture).href;
api=await import(url);
assert.equal(path.dirname(api.state),temp);
const sample='仅用于离线测试的样本文本甲乙丙';
const make=(initial)=>api.create(randomUUID(),api.jobInput.parse({
 task:sample,classification:'public',approved_providers:['demo']
}),'demo',new Map([['data.txt',Buffer.from(sample)]]),undefined,initial);
const db=()=>api.store().db;
const child=code=>promisify(execFile)(process.execPath,['--input-type=module','-e',
 'import * as s from '+JSON.stringify(url)+';'+code],{env:{LOCALAPPDATA:temp},timeout:8000});

test('WAL 持久化上下文、用量和输入快照，列表不扫描任务目录',()=>{
 const r=make('queued');
 assert.equal(r.status,'queued');
 assert.equal(db().prepare('pragma journal_mode').get().journal_mode,'wal');
 r.context={index:90,pending:['tool-1'],nested:{ok:false}};r.generation=1;
 r.interactions=30;r.meter.attempts=4;r.meter.cached=20;
 api.persist(r);
 api.closeStorage();
 assert.deepEqual(api.read(r.id),JSON.parse(JSON.stringify(r)));
 assert.deepEqual(api.readCheckpoint(r.id).record.context,r.context);
 assert.equal(api.snapshot(r).get('data.txt').toString(),sample);
 assert.equal(api.listRecords(1)[0].id,r.id);
 assert.deepEqual(api.listRecords(1,1),[]);
 const file=path.join(api.dir(r.id),'snapshot.json');
 const data=JSON.parse(fs.readFileSync(file));
 data.body='XXXX'+data.body.slice(4);
 fs.writeFileSync(file,JSON.stringify(data));
 assert.throws(()=>api.snapshot(r),/认证失败/);
 assert.throws(()=>api.dir('../'),/无效/);
});

test('FIFO 去重、失效版本、排序回滚、消息撤回和检查点相互隔离',()=>{
 const r=make(),id=r.id;
 const a=api.enqueue(id,'第一条','a',1);
 const b=api.enqueue(id,'第二条','b',2);
 assert.equal(api.enqueue(id,'第一条','a',1),a);
 assert.throws(()=>api.enqueue(id,'错误','a'),/不一致/);
 assert.throws(()=>api.enqueue(id,'错误','c',1),/冲突/);
 assert.throws(()=>api.reorderMessages(id,[b,randomUUID()]),/不存在/);
 assert.deepEqual(api.messages(id).map(x=>x.id),[a,b]);
 api.reorderMessages(id,[b,a],3,'order');
 api.editMessage(id,b,'新内容',4,'edit');
 const saved=api.checkpointJob(id,5,'save');
 assert.deepEqual(api.checkpointJob(id,5,'save'),saved);
 api.removeMessage(id,b,6,'remove');
 api.removeMessage(id,b,6,'remove');
 assert.equal(api.enqueue(id,'第二条','b'),b);
 assert.deepEqual(api.messages(id),[{id:a,message:'第一条'}]);
 const cp=api.readCheckpoint(id,saved.id);
 assert.equal(cp.event,6);
 assert.deepEqual(cp.queue,[{id:b,message:'新内容'},{id:a,message:'第一条'}]);
 r.status='running';api.persist(r);
 assert.equal(r.event,8);
 const stale=api.read(id);
 r.generation=2;api.persist(r);
 assert.throws(()=>api.persist(stale),/冲突/);
 const old=api.read(id);old.generation=1;
 assert.throws(()=>api.persist(old),/世代/);
 assert.deepEqual(api.eventsSince(id,3).map(x=>x.event),[4,5,6,7,8,9]);
 assert.equal(api.flushOutbox(),0);
 r.status='answered';api.persist(r);
});

test('注入 SQLite 失败时状态、消息、事件、操作号、检查点一起回滚',()=>{
 const r=make(),id=r.id;
 db().exec("CREATE TRIGGER refuse BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'fault'); END");
 try{
  assert.throws(()=>api.enqueue(id,'test','fail'),/fault/);
  r.status='answered';
  assert.throws(()=>api.persist(r),/fault/);
  assert.equal(r.event,1);
  assert.equal(api.read(id).status,'awaiting_confirmation');
  assert.equal(api.readCheckpoint(id),undefined);
  assert.deepEqual(api.messages(id),[]);
  assert.equal(api.eventsSince(id,0).length,1);
  assert.equal(api.flushOutbox(),0);
 }finally{db().exec('DROP TRIGGER refuse')}
 api.enqueue(id,'test','fail');
 assert.equal(api.messages(id).length,1);
 db().exec("CREATE TRIGGER refuse BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT,'fault'); END");
 try{
  assert.throws(()=>api.checkpointJob(id),/fault/);
  assert.equal(api.read(id).event,2);
 }finally{db().exec('DROP TRIGGER refuse')}
});

test('跨进程游标、并发同号消息、意外退出后 WAL 回滚与租约回收',async()=>{
 const {id}=make();
 const writer=`console.log(s.enqueue('${id}','共同操作','shared',1));`;
 const seen=[];
 const notified=Promise.withResolvers();
 // Observe errors immediately, including while the writer processes start.
 const complete=Promise.allSettled([notified.promise]);
 const stop=api.subscribeEvents(id,1,e=>{
  seen.push(e.event);
  if(seen.length===2)notified.resolve();
 },notified.reject);
 let timer;
 const writers=[child(writer),child(writer)];
 try{
  const [a,b]=await Promise.all(writers);
  assert.equal(a.stdout,b.stdout);
  await child(`s.enqueue('${id}','第二条');s.lease('${id}');
   s.store().db.exec("BEGIN IMMEDIATE; DELETE FROM messages;");process.exit(0)`);
  // Each child has its own 8 s deadline. Start the notification deadline
  // only once the final writer has exited and its committed row is visible.
  timer=setTimeout(()=>notified.reject(Error('跨进程通知超时')),4000);
  const [result]=await complete;
  if(result.status==='rejected')throw result.reason;
  assert.deepEqual(seen,[2,3]);
  assert.equal(api.messages(id).length,2);
  const release=api.lease(id);
  assert.throws(()=>api.lease(id),/正在执行/);
  release();
  const again=api.lease(id);release();
  assert.throws(()=>api.lease(id),/正在执行/);
  again();
 }finally{
  clearTimeout(timer);
  stop();
  await Promise.allSettled(writers);
 }
});

test('终端快照拒绝旧代、倒序和超限，不改任务版本',()=>{
 const {id}=make();
 const screen={generation:2,seq:30,data:sample,rows:30,cols:100};
 api.saveTerminalSnapshot(id,screen);
 api.closeStorage();
 assert.deepEqual(api.readTerminalSnapshot(id),screen);
 assert.throws(()=>api.saveTerminalSnapshot(id,screen),/过期/);
 assert.throws(()=>api.saveTerminalSnapshot(id,{...screen,generation:1,seq:100}),/过期/);
 assert.throws(()=>api.saveTerminalSnapshot(id,{...screen,data:'四'.repeat(400000)}),/超限/);
 api.saveTerminalSnapshot(id,{...screen,generation:3,seq:0});
 assert.equal(api.readTerminalSnapshot(id).seq,0);
 assert.equal(api.read(id).event,1);
});

test('私有记忆精确归属、中文搜索、标签、文件、禁用、更新、删除及到期清理',()=>{
 const call=input=>api.memoryAction({assistant_id:'one',project_id:'local',...input});
 const add={op:'add',text:sample,tags:['本地'],file:'data.txt',operation_id:'a'};
 const first=call(add);
 assert.deepEqual(call(add),first);
 const id=first.id;
 assert.equal(call({op:'search',query:'离线测试',tags:['本地'],file:'data.txt'}).items[0].id,id);
 assert.deepEqual(call({op:'list',assistant_id:'two'}).items,[]);
 assert.deepEqual(call({op:'search',query:'片段'}).items,[]);
 assert.throws(()=>call({op:'get',id,project_id:'else'}),/不存在/);
 assert.throws(()=>call({op:'pin',id,expected_version:2}),/冲突/);
 call({op:'pin',id,expected_version:1});
 assert.equal(call({op:'get',id}).pinned,true);
 call({op:'disable',id});
 assert.deepEqual(call({op:'export'}).items,[]);
 call({op:'update',id,disabled:false,text:'New CONTENT'});
 assert.equal(call({op:'search',query:'content'}).items[0].id,id);
 assert.deepEqual(call({op:'search',query:'离线'}).items,[]);
 assert.throws(()=>call({...add,temporary:true}),/临时/);
 assert.throws(()=>call({...add,shared:true}),/共享/);
 call({op:'delete',id});
 assert.throws(()=>call({op:'get',id}),/不存在/);
 call({op:'add',text:sample,expires_at:0});
 assert.deepEqual(call({op:'list'}).items,[]);
 assert.equal(call({op:'cleanup'}).deleted,1);
 call({op:'add',text:sample});
});

test('数据库、WAL、兼容文件与输入快照不出现测试正文，失钥拒绝打开',()=>{
 const r=make();api.enqueue(r.id,sample);api.checkpointJob(r.id);
 for(const file of fs.readdirSync(api.state,{recursive:true})){
  const target=path.join(api.state,file);
  if(fs.statSync(target).isFile())
   assert.equal(fs.readFileSync(target).includes(Buffer.from(sample)),false,file);
 }
 api.closeStorage();
 const key=path.join(api.state,'state.key');
 fs.renameSync(key,key+'.moved');
 try{
  assert.throws(()=>api.read(r.id),/密钥丢失/);
  assert.equal(fs.existsSync(key),false);
 }finally{fs.renameSync(key+'.moved',key)}
 assert.equal(api.read(r.id).id,r.id);
});

test('模拟 DPAPI 管道和失败返回，不启动 PowerShell',t=>{
 const bytes=Buffer.alloc(32,25);
 const stub=t.mock.method(cp,'spawnSync',(_exe,args,opts)=>{
  assert.ok(args.at(-1).includes('CurrentUser'));
  assert.ok(!args.join(' ').includes(bytes.toString('base64')));
  assert.equal(opts.input,bytes.toString('base64'));
  return {status:0,stdout:opts.input};
 });
 syncBuiltinESMExports();
 try{
  assert.deepEqual(api.dpapi(bytes,true),bytes);
  assert.deepEqual(api.dpapi(bytes,false),bytes);
  assert.match(stub.mock.calls[1].arguments[1].at(-1),/Unprotect/);
  stub.mock.mockImplementation(()=>({status:1}));
  assert.throws(()=>api.dpapi(bytes,false),/DPAPI/);
 }finally{stub.mock.restore();syncBuiltinESMExports()}
});

test('兼容文件投递失败后跨重启补投，无重复事件',t=>{
 const r=make(),id=r.id;
 const file=path.join(api.dir(id),'task.json');
 fs.unlinkSync(file);fs.mkdirSync(file);
 const warn=t.mock.method(process,'emitWarning',()=>{});
 try{
  api.enqueue(id,'等待投递','op');
  assert.equal(warn.mock.callCount(),1);
  assert.equal(api.read(id).event,2);
  api.closeStorage();
  assert.equal(api.messages(id).length,1);
  assert.throws(()=>api.flushOutbox(),/投递失败/);
 }finally{fs.rmdirSync(file);warn.mock.restore()}
 assert.equal(api.flushOutbox(),1);
 assert.equal(JSON.parse(fs.readFileSync(file)).event,2);
 assert.equal(api.eventsSince(id,0).length,2);
 assert.equal(api.flushOutbox(),0);
});

test('休眠检查点与唤醒受版本保护，已排队消息和不确定执行阻止休眠',()=>{
 const r=make(),id=r.id;
 r.status='answered';r.result={answer:sample};r.context={terminal:{uncertain:true}};
 api.persist(r);
 const now=Date.now()+601000;
 assert.throws(()=>api.sleepJob(id,r.event,now),/休眠/);
 r.context.terminal.uncertain=false;api.persist(r);
 assert.throws(()=>api.sleepJob(id,r.event),/休眠/);
 const mid=api.enqueue(id,'插话');
 assert.throws(()=>api.sleepJob(id,r.event,now),/冲突/);
 assert.throws(()=>api.sleepJob(id,api.read(id).event,now),/休眠/);
 api.removeMessage(id,mid);
 const saved=api.sleepJob(id,api.read(id).event,now);
 assert.equal(api.readCheckpoint(id,saved.id).record.status,'sleeping');
 api.enqueue(id,'唤醒');
 assert.equal(api.read(id).status,'answered');
 assert.equal(api.read(id).result.answer,sample);
 assert.equal(api.eventsSince(id,saved.event)[0].woke,true);
 assert.equal(api.messages(id).length,1);
});

test('取消后拒绝迟到写入和排队，旧世代画面不能覆盖新任务',()=>{
 const r=make();
 r.generation=3;
 api.persist(r);
 assert.throws(()=>api.saveTerminalSnapshot(r.id,{generation:2,seq:100,data:sample}),/过期/);
 fs.writeFileSync(path.join(api.dir(r.id),'cancel'),'');
 assert.throws(()=>api.persist(r),/取消/);
 assert.throws(()=>api.enqueue(r.id,'late'),/结束/);
 r.status='cancelled';api.persist(r);
 assert.equal(api.readCheckpoint(r.id).record.status,'cancelled');
});

test('两个进程同时领取队首，进程退出后保留不明回执，核对后只完成一次',async()=>{
 const r=make(),id=r.id;
 r.status='running';api.persist(r);
 const first=api.enqueue(id,sample),second=api.enqueue(id,'稍后');
 const claim=`console.log(JSON.stringify(s.claimMessage('${id}',0)??null));`;
 const pair=await Promise.all([child(claim),child(claim)]);
 const winners=pair.map(x=>JSON.parse(x.stdout)).filter(Boolean);
 assert.equal(winners.length,1);
 const receipt=winners[0];
 assert.equal(receipt.id,first);
 assert.equal(receipt.message,sample);
 assert.equal(api.recoverOrphans().deliveries,1);
 assert.equal(api.recoverOrphans().deliveries,0);
 assert.equal(api.claimMessage(id,0),undefined);
 assert.equal(api.messages(id)[0].delivery_state,'uncertain');
 assert.throws(()=>api.editMessage(id,first,'不允许编辑'),/待核对/);
 assert.throws(()=>api.removeMessage(id,first),/待核对/);
 assert.throws(()=>api.reorderMessages(id,[second,first]),/待核对/);
 assert.throws(()=>api.clearMessages(id,api.read(id).event,'clear'),/待核对/);
 const ack=api.settleMessage(id,receipt.delivery_id,'accepted');
 assert.equal(api.settleMessage(id,receipt.delivery_id,'accepted'),ack);
 assert.throws(()=>api.settleMessage(id,receipt.delivery_id,'rejected'),/冲突/);
 assert.equal(api.factsSince(id,0,'message')[0].data.text,sample);
 assert.deepEqual(api.messages(id),[{id:second,message:'稍后'}]);
 assert.throws(()=>api.claimMessage(id,1),/世代/);
 const retry=api.claimMessage(id,0,ack);
 const version=api.settleMessage(id,retry.delivery_id,'rejected');
 const cleared=api.clearMessages(id,version,'clear');
 assert.equal(cleared.deleted,1);
 assert.deepEqual(api.clearMessages(id,version,'clear'),cleared);
 assert.deepEqual(api.messages(id),[]);
 r.status='answered';api.persist(r);
});

test('进程意外退出后的执行核对、检查点和租约清理可重复运行',async()=>{
 const {id}=make();
 await child(`const r=s.read('${id}');s.lease(r.id);r.pid=process.pid;r.status='running';
   r.context.terminal={uncertain:true,pending:['call01'],retryable:true,controlled:true};s.persist(r);process.exit(0);`);
 assert.deepEqual(api.recoverOrphans(),{leases:1,tasks:1,deliveries:0});
 const r=api.read(id);
 assert.equal(r.status,'interrupted');
 assert.equal(r.pid,undefined);
 assert.deepEqual(r.context.terminal,{uncertain:true,pending:['call01'],retryable:false,controlled:false});
 assert.equal(api.readCheckpoint(id).reason,'orphaned');
 assert.equal(api.factsSince(id,0,'recovery')[0].data.replayed,false);
 assert.deepEqual(api.recoverOrphans(),{leases:0,tasks:0,deliveries:0});
});

test('实际 context 批次写入、游标分页、同代预览去重、切代留痕与原子回滚',()=>{
 const r=make(),id=r.id;
 assert.equal(r.assistant_id,'default');
 assert.equal(r.context.configVersion,0);
 r.status='running';api.persist(r);
 const input=[{role:'user',content:sample}];
 const output=Array.from({length:89},(_,i)=>({type:'message',content:'片段'+i}));
 api.recordInteractions(r,input,output);
 r.meter.turns=1;r.meter.attempts=1;
 db().exec("CREATE TRIGGER refuse BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT,'fault'); END");
 try{
  assert.throws(()=>api.persist(r),/fault/);
  assert.equal(api.factsSince(id,0,'interaction').length,0);
  assert.equal(api.read(id).event,2);
 }finally{db().exec('DROP TRIGGER refuse')}
 api.persist(r);
 assert.equal(api.readCheckpoint(id).reason,'interaction-90');
 const first=api.factsSince(id,0,'interaction');
 assert.equal(first.length,80);
 assert.equal(first[0].data.text,sample);
 r.preview_text='新的预览';api.persist(r);
 api.completeRollover(r);
 api.persist(r);
 api.closeStorage();
 const last=api.factsSince(id,first.at(-1).cursor,'interaction');
 assert.equal(last.length,10);
 assert.deepEqual(last.map(x=>x.data.seq),[81,82,83,84,85,86,87,88,89,90]);
 for(const k of ['approval','turn','attempt','handoff'])assert.equal(api.factsSince(id,0,k).length,1);
 assert.equal(api.factsSince(id,0,'session').length,2);
 assert.equal(api.factsSince(id,0,'handoff')[0].data.id,r.context.lastHandoff.id);
 assert.equal(db().prepare('PRAGMA foreign_key_check').all().length,0);
});

test('已打开数据库时密钥丢失，拒绝继续写入与释放现场',()=>{
 const r=make(),key=path.join(api.state,'state.key');
 r.status='answered';r.result={answer:sample};api.persist(r);
 fs.renameSync(key,key+'.held');
 try{
  assert.throws(()=>api.enqueue(r.id,'撤销'),/密钥丢失/);
  assert.throws(()=>api.sleepJob(r.id,r.event,Date.now()+601000),/密钥丢失/);
  assert.equal(api.read(r.id).event,r.event);
 }finally{fs.renameSync(key+'.held',key)}
 assert.equal(api.read(r.id).status,'answered');
 assert.deepEqual(api.messages(r.id),[]);
});

test('记忆声明不改变可信度、过期清理限于精确范围和时间，索引异常禁止读取',()=>{
 const call=p=>api.memoryAction({project_id:'二期',...p});
 const row=call({op:'add',source:'approved',text:sample});
 const item=call({op:'get',id:row.id});
 assert.equal(item.project_id,'二期');
 assert.equal(item.confidence,'unverified');
 assert.equal(item.source,'local');
 assert.equal(item.verified_at,null);
 call({op:'add',text:'过期',expires_at:0});
 assert.equal(call({op:'cleanup',since:Date.now()+60000}).deleted,0);
 assert.equal(call({op:'cleanup'}).deleted,1);
 db().prepare('UPDATE memories SET pinned=1 WHERE id=?').run(row.id);
 assert.throws(()=>call({op:'get',id:row.id}),/索引/);
});

test('工作台真实投递调用端在输入回执确认之前保留消息，缓冲失败允许重试',()=>{
 const r=make(),id=r.id;
 r.status='answered';r.result={answer:'已答复'};api.persist(r);
 const session=new api.DeskSession(id,r.revision);
 session.keys=()=>{throw Error('模拟缓冲已满')};
 assert.throws(()=>session.deliver({text:sample,operation_id:'desk'}),/缓冲已满/);
 const first=api.messages(id)[0];
 assert.equal(first.message,sample);
 assert.equal(first.delivery_id,undefined);
 const frames=[];
 session.keys=b=>frames.push(b);
 const result=session.deliver({messageId:first.id,text:sample});
 assert.equal(result.delivered,false);
 assert.equal(api.messages(id)[0].delivery_state,'claimed');
 session.received([{role:'assistant',content:sample}]);
 assert.equal(api.messages(id).length,1);
 session.received([{role:'user',content:[{text:sample}]}]);
 assert.equal(api.messages(id)[0].delivery_state,'claimed');
 api.recordInteractions(r,[{role:'user',content:[{text:sample}]}],[]);
 api.persist(r);
 session.received([{role:'user',content:[{text:sample}]}]);
 assert.equal(frames.length,1);
 assert.deepEqual(api.messages(id),[]);
 assert.equal(api.factsSince(id,0,'message').length,1);
});

test('在独立测试库模拟 2.0 开发版 v1 升级，保留任务、队列、事件和检查点',async()=>{
 const isolated=fs.mkdtempSync(path.join(temp,'migration-'));
 await promisify(execFile)(process.execPath,['--input-type=module','-e',`
  import * as s from ${JSON.stringify(url)};
  import assert from 'node:assert/strict';
  const id=crypto.randomUUID();
  const r=s.create(id,s.jobInput.parse({task:'mock',classification:'public',approved_providers:['demo']}),'demo',new Map());
  s.enqueue(id,'mock');s.checkpointJob(id);
  s.store().db.exec('DROP TABLE facts;DROP TABLE deliveries;DROP INDEX task_phase;DROP INDEX held_slots;PRAGMA user_version=1;');
  s.closeStorage();
  assert.equal(s.read(id).event,3);
  assert.equal(s.readCheckpoint(id).queue[0].message,'mock');
  assert.equal(s.eventsSince(id,0).length,3);
  assert.deepEqual(s.factsSince(id),[]);
  assert.equal(s.store().db.prepare('PRAGMA user_version').get().user_version,2);
  assert.equal(s.store().db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  s.closeStorage();
 `],{env:{LOCALAPPDATA:isolated},timeout:8000});
});
