import {spawnSync} from 'node:child_process';
import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {build} from 'esbuild';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';

const root=fs.mkdtempSync(path.resolve('test/DEV-05/local-'));
const old=process.env.LOCALAPPDATA;
process.env.LOCALAPPDATA=root;
after(async()=>{
 await client.close();await m.server.close();m.shared.close();m.closeWindows();m.closeStorage();
 if(old===undefined)delete process.env.LOCALAPPDATA;else process.env.LOCALAPPDATA=old;
 fs.rmSync(root,{recursive:true,force:true});
});
const profiles={providers:{
 sim:{baseURL:'https://example.invalid/v1',secret:'WORKER_SIM_KEY',model:'sim',effort:'low',backend:'codex'},
 sdkmock:{baseURL:'https://sdk.invalid/v1',secret:'WORKER_SDKMOCK_KEY',model:'sim',backend:'sdk'}},
 roles:{general:'本地模拟',reviewer:'只读审查'}};
for(const dir of ['CodexWorkersV2','CodexWorkers']){
 fs.mkdirSync(path.join(root,dir));
 fs.writeFileSync(path.join(root,dir,'profiles.json'),JSON.stringify(profiles));
}
const disabled='()=>{throw Error("外部执行已禁用")}';
const mocks={
 automatic:'export const active=new Map(),startAuto='+disabled+',shutdown='+disabled,
 gateway:'export const currentDeskPort=()=>undefined,safeEnv='+disabled+',health='+disabled+',metric=()=>({cooldown:0,requestsRemaining:17,remaining:111,success:3,errors:1,ms:89,attempts:4,retries:1}),route=j=>j.approved_providers',
 box:'export const inspectBox='+disabled,
 attend:'export const attend='+disabled,
 panel:'export const panel=async()=>"mock://desk",serveDesk='+disabled+',stopPanel='+disabled+',followProject='+disabled
};
const source=await build({
 stdin:{contents:`export {server} from './src/main.ts';
 export * from './src/interfaces/actions.ts';
 export * from './src/interfaces/wait.ts';
 export * from './src/orchestration/scheduler.ts';
 export * from './src/state.ts';
 export {shared} from './src/transport/circuit.ts';
 export {closeWindows} from './src/transport/window.ts';
 export {bindAppServer} from './src/runtime/connections.ts';
 export {save,inputs,jobInput,state} from './src/policy.ts';`,resolveDir:process.cwd(),loader:'ts'},
 bundle:true,platform:'node',format:'esm',write:false,
 define:{'process.env.RELAY_MCP_PROFILE':JSON.stringify('full'),'import.meta.url':JSON.stringify(pathToFileURL(path.join(root,'offline.mjs')).href)},
 plugins:[{name:'offline',setup(b){
  b.onResolve({filter:/^(?:@modelcontextprotocol\/sdk\/|zod$|diff$|ws$)/},a=>({path:import.meta.resolve(a.path),external:true}));
  b.onResolve({filter:/\/(automatic|gateway|box|attend|panel)\.js$/},a=>({path:path.basename(a.path,'.js'),namespace:'offline'}));
  b.onLoad({filter:/.*/,namespace:'offline'},a=>({contents:mocks[a.path]}));
  b.onLoad({filter:/[\\/]src[\\/]main\.ts$/},a=>{
   const source=fs.readFileSync(a.path,'utf8');
   const entry=/^if\(!isMainThread\)serveDeskIO\(\);[\r\n]+else main\(\)\.catch[^\n]+$/m;
   assert.match(source,entry);
   return {contents:source.replace(entry,'export {server};'),loader:'ts'}
  });
 }}]
});
const url='data:text/javascript;base64,'+Buffer.from(source.outputFiles[0].contents).toString('base64');
const m=await import(url);
assert.ok(m.state.startsWith(root+path.sep));
const client=new Client({name:'offline-05',version:'1'});
const [front,back]=InMemoryTransport.createLinkedPair();
await m.server.connect(back);
await client.connect(front);
const call=async(name,args={})=>{
 const res=await client.callTool({name,arguments:args});
 if(res.isError)throw Error(res.content[0].text);
 return JSON.parse(res.content[0].text);
};
const job={provider:'sim',approved_providers:['sim'],classification:'public',task:'独立模拟任务'};
const passedNode='ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1';
const create=()=>m.create(randomUUID(),m.jobInput.parse(job),'sim',new Map());
const write=r=>({job_id:r.id,operation_id:randomUUID(),expected_version:m.read(r.id).event});

test('真实 MCP 内存传输、工具清单和旧入口兼容',async()=>{
 const names=(await client.listTools()).tools.map(x=>x.name);
 assert.equal(new Set(names).size,40);
 for(const name of ['worker_run','worker_continue','worker_collect'])assert.ok(names.includes(name));
 for(const key of Object.keys(m.actions))assert.ok(names.includes(key));
 assert.deepEqual((await call('worker_list')).jobs,[]);
 assert.deepEqual(await m.action('worker_components',{op:'list'}),await call('worker_components',{action:'list'}));
 await assert.rejects(m.action('worker_components',{op:'install'}));
 const spec={...job,operation_id:randomUUID(),expected_version:0};
 const j=await call('worker_spawn',spec);
 assert.deepEqual(await call('worker_spawn',spec),j);
 await assert.rejects(call('worker_spawn',{...spec,task:'changed'}));
 assert.equal(j.status,'awaiting_confirmation');
 const q={job_id:j.job_id};
 const hold=call('worker_wait',{...q,after_event:j.event,seconds:2});
 const answer=call('worker_wait_any',{job_ids:[j.job_id],seconds:2});
 const update={...q,message:'追加',operation_id:randomUUID(),expected_version:j.event};
 const changed=await call('worker_message',update);
 assert.deepEqual(await call('worker_message',update),changed);
 assert.equal((await hold).timed_out,false);
 assert.equal((await call('worker_events',{...q,after_event:j.event})).events.length,1);
 assert.equal((await call('worker_cancel',q)).status,'cancelled');
 assert.equal((await answer).status,'cancelled');
 await assert.rejects(call('worker_message',{...q,message:'不应追加'}));
 await assert.rejects(call('worker_batch',{jobs:[job,{...job,provider:'other'}]}));
 assert.equal((await call('worker_list')).jobs.length,1);
});

test('消息幂等、游标、重排、重启及检查点恢复核对',async()=>{
 const r=create(),q={job_id:r.id};
 r.status='running';m.persist(r);
 const a={...write(r),message:'first'};
 const sent=await call('worker_enqueue',a);
 assert.equal(sent.delivered,false);
 assert.equal((await call('worker_enqueue',a)).message_id,sent.message_id);
 await assert.rejects(call('worker_enqueue',{...a,message:'changed'}));
 await assert.rejects(call('worker_enqueue',{...a,operation_id:randomUUID()}));
 const second=await call('worker_message',{...q,message:'second'});
 assert.ok(second.queued&&!second.delivered);
 await call('worker_queue',{...write(r),op:'edit',message_id:second.message_id,message:'edited'});
 const reorder={...write(r),op:'reorder',ids:[second.message_id,sent.message_id]};
 await call('worker_queue',reorder);
 await call('worker_queue',reorder);
 m.closeStorage();
 const queue=await m.action('worker_queue',{action:'worker_queue',id:r.id});
 assert.deepEqual(queue.queue.map(x=>x.message),['edited','first']);
 const ck=await call('worker_checkpoint',write(r));
 await call('worker_queue',{...write(r),op:'remove',message_id:sent.message_id});
 const recovery=await call('worker_recover',{...q,checkpoint_id:ck.checkpoint.id});
 assert.equal(recovery.replayed,false);
 assert.equal(recovery.queue_length,1);
 assert.equal(recovery.checkpoint_queue_length,2);
 assert.ok(!JSON.stringify(recovery).includes('edited'));
 assert.ok(!fs.readFileSync(path.join(m.dir(r.id),'task.json'),'utf8').includes('edited'));
 assert.equal((await call('worker_usage',q)).usage.turns,0);
 const clear={...write(r),op:'clear'};
 assert.deepEqual((await call('worker_queue',clear)).queue,[]);
 assert.deepEqual((await call('worker_queue',clear)).queue,[]);
 await call('worker_cancel',q);
});

test('动作必须由运行时支持，过期和未知参数被拒绝',async()=>{
 const r=create();r.status='running';m.persist(r);
 const pause=write(r);
 await call('worker_pause',pause);
 assert.ok((await call('worker_diagnostics',{job_id:r.id})).paused);
 await assert.rejects(call('worker_resume',{...pause,operation_id:randomUUID()}));
 await call('worker_resume',write(r));
 await call('worker_pause',pause);
 assert.ok(!m.paused(r.id));
 await assert.rejects(call('worker_retry',write(r)));
 await assert.rejects(call('worker_compact',write(r)));
 await assert.rejects(m.action('worker_control',{job_id:r.id,op:'acquire'}));
 await assert.rejects(m.action('worker_usage',{id:r.id,job_id:randomUUID()}));
 await assert.rejects(m.action('constructor',{}));
 await assert.rejects(m.action('worker_enqueue',{...write(r),message:'test',steer:true}));
 r.status='interrupted';r.pid=process.pid;r.context={terminal:{uncertain:true,retryable:true}};m.persist(r);
 await assert.rejects(call('worker_retry',write(r)));
 r.context.terminal.uncertain=false;m.persist(r);
 assert.ok((await call('worker_retry',write(r))).requested);
 await call('worker_cancel',{job_id:r.id});
});

test('任务排队、依赖、重连、手工确认、过期与失败传播',async()=>{
 const parent=create();
 const spec={job,operation_id:randomUUID(),expected_version:0,depends_on:[parent.id]};
 const child=await call('worker_enqueue',spec);
 assert.equal(child.status,'queued');
 assert.equal((await call('worker_enqueue',spec)).job_id,child.job_id);
 await assert.rejects(call('worker_enqueue',{...spec,priority:9}));
 assert.deepEqual(m.dispatch(),[]);
 m.closeStorage();
 assert.equal((await call('worker_queue',{op:'jobs'})).jobs.length,1);
 parent.status='completed';parent.result={answer:'complete'};m.persist(parent);
 const r=m.read(child.job_id);
 await call('worker_pause',write(r));assert.deepEqual(m.dispatch(),[]);
 await call('worker_resume',write(r));
 assert.deepEqual(m.dispatch(Date.now(),{environmentReady:false}),[]);
 assert.deepEqual(m.dispatch(Date.now(),{tokens:123}),[]);
 assert.deepEqual(m.dispatch(),[r.id]);
 assert.equal(m.read(r.id).status,'awaiting_confirmation');
 const next=await call('worker_enqueue',{...spec,operation_id:randomUUID(),depends_on:[r.id]});
 const expired=await call('worker_enqueue',{...spec,operation_id:randomUUID(),deadline:1});
 await call('worker_cancel',{job_id:r.id});
 m.dispatch();
 for(const j of [next,expired])assert.equal(m.read(j.job_id).status,'failed');
});

test('等待提升、组间轮转、资源约束与跨站容量',()=>{
 const limits={slots:3,byProvider:{sim:2,alt:1},byGroup:new Map(),perGroup:2,bytes:10,tokens:40,environmentReady:true};
 const c={id:'1',priority:8,created:600000,provider:'sim',group:'a',bytes:2,tokens:10};
 const rows=[c,{...c,id:'2'},{...c,id:'3',group:'b'},{...c,id:'4',provider:'alt',priority:0,created:0},
  {...c,id:'5',bytes:50,priority:9},{...c,id:'6',tokens:100,priority:9}];
 assert.deepEqual(m.select(rows,limits,600000).map(x=>x.id),['4','3','1']);
 assert.deepEqual(m.select(rows,{...limits,environmentReady:false},600000),[]);
});

test('离线副本和三方冲突、证据、超时、篡改、回传脚本不执行',async()=>{
 const inbox=path.join(m.state,'inbox','sample');fs.mkdirSync(inbox,{recursive:true});
 const file=path.join(inbox,'a.txt');fs.writeFileSync(file,'base');
 const j=m.jobInput.parse({...job,bundle:'sample',classification:'approved-copy',workspace:'isolated-copy',tools:['filesystem']});
 const before=m.inputs(j),r=m.create(randomUUID(),j,'sim',before);
 const evidence=[{tool:'run',command:'echo ok',state:'finished',code:0,timeout:false},
  {tool:'run',command:'node --test',state:'finished',code:0,timeout:false,stdout:passedNode},
  {tool:'run',command:'npm test',state:'finished',code:0,timeout:true,stdout:passedNode},
  {tool:'run',command:'pytest',state:'finished',code:0,timeout:false,stdout:'no tests ran'}].flatMap(row=>{
  const start={tool:'run',command:row.command,state:'started',execution_id:randomUUID().replaceAll('-',''),arguments_sha256:'a'.repeat(64)};
  return [start,{...start,...row,result_sha256:'b'.repeat(64)}];
 });
 const out=m.save(r.id,before,new Map([['a.txt',Buffer.from('new')]]),j,evidence,1);
 r.reply=1;r.result={...out,answer:'done',evidence};r.status='completed';m.persist(r);
 const q={job_id:r.id,commands:['node --test'],scope:['a.txt']};
 const result=await call('worker_verify',q);
 assert.ok(result.verified&&!result.user_accepted&&!result.applied);
 assert.equal(result.changes.length,1);
 assert.equal(result.tests_sha256,out.tests_sha256);
 assert.deepEqual(result.verified_commands,['node --test']);
 const saveReceipt={...q,...write(r),op:'record'};
 const receipt=await call('worker_verify',saveReceipt);
 assert.ok(receipt.verified&&receipt.recorded);
 assert.deepEqual(await call('worker_verify',saveReceipt),receipt);
 const saved=await call('worker_verify',{job_id:r.id,op:'get',event:receipt.version});
 assert.equal(saved.digest,receipt.digest);
 assert.deepEqual(saved.changes,result.changes);
 for(const commands of [['echo ok'],['npm test'],['pytest'],[]])assert.ok(!(await call('worker_verify',{...q,commands})).verified);
 assert.ok(!(await call('worker_verify',{...q,scope:[]})).verified);
 assert.equal(fs.readFileSync(file,'utf8'),'base');
 fs.writeFileSync(file,'concurrent');
 assert.deepEqual((await call('worker_review',q)).conflicts,['a.txt']);
 const patch=path.join(out.folder,'changes.patch'),savedPatch=fs.readFileSync(patch);
 fs.appendFileSync(patch,'unexpected');
 await assert.rejects(call('worker_verify',q));
 fs.writeFileSync(patch,savedPatch);
 fs.writeFileSync(path.join(out.folder,'files','a.txt'),'bad');
 await assert.rejects(call('worker_verify',q));
 await assert.rejects(call('worker_message',{job_id:r.id,message:'继续'}));
});

test('SQLite 跨进程增量等待、旧游标翻页和中止清理',async()=>{
 const r=create(),op=randomUUID();
 const waiting=m.waitFor(r.id,3,r.event);
 const child=spawnSync(process.execPath,['--input-type=module'],{
  input:`const m=await import(${JSON.stringify(url)});
   const id=${JSON.stringify(r.id)};
   m.enqueue(id,'remote',${JSON.stringify(op)},1);
   m.closeStorage();`,
  timeout:5000,env:{LOCALAPPDATA:root,TMPDIR:root},encoding:'utf8'
 });
 assert.equal(child.status,0,child.stderr?.slice(0,150));
 assert.equal((await waiting).timed_out,false);
 const response=await call('worker_enqueue',{job_id:r.id,message:'remote',operation_id:op,expected_version:1});
 assert.equal(m.messages(r.id).length,1);
 assert.equal(response.message_id,m.messages(r.id)[0].id);
 const ctl=new AbortController();
 const pending=m.waitAny([r.id],5,ctl.signal);
 ctl.abort();
 await assert.rejects(pending);
 const hold=await m.waitFor(r.id,0.01,response.version);
 assert.equal(hold.timed_out,true);
 for(let i=0;i<80;i++)m.enqueue(r.id,'local'+i);
 const first=m.events(r.id,0),second=m.events(r.id,first.last_event);
 assert.equal(first.events.length,80);
 assert.equal(second.events[0].event,first.last_event+1);
 assert.equal(second.last_event,m.read(r.id).event);
 await call('worker_cancel',{job_id:r.id});
});

test('记忆精确作用域、明示版本和助手服务路由',async()=>{
 const r=create();
 const add={op:'add',job_id:r.id,text:'本地记忆',expected_version:0,operation_id:randomUUID()};
 await call('worker_memory',add);
 await call('worker_memory',add);
 assert.equal((await call('worker_memory',{job_id:r.id})).items.length,1);
 assert.equal((await call('worker_memory',{assistant_id:'other'})).items.length,0);
 await assert.rejects(m.action('worker_memory',{op:'add',job_id:r.id,text:'no version'}));
 await assert.rejects(m.action('assistant_config',{op:'set',values:{}}));
 const handoff=await call('worker_handoff',{job_id:r.id});
 assert.equal(handoff.delivered,false);
 for(const name of ['assistant_capabilities','assistant_list','assistant_config','worker_permissions','worker_extensions']){
  const data=await call(name,{});
  assert.ok(data);
 }
 await call('worker_cancel',{job_id:r.id});
});

test('助手模型与推理档位由助手配置提供，任务可覆盖，批量先检查所有助手',async()=>{
 const assistant_id='review05',explicit={...job,assistant_id};
 await call('assistant_create',{assistant_id,expected_version:0,operation_id:randomUUID(),
  values:{model:'assistant-model',model_reasoning_effort:'high'}});
 const count=m.listRecords(100).length;
 await assert.rejects(call('worker_batch',{jobs:[explicit,{...job,assistant_id:'missing'}]}));
 assert.equal(m.listRecords(100).length,count);
 const spawn=await call('worker_spawn',explicit);
 const queued=await call('worker_enqueue',{job:explicit,operation_id:randomUUID(),expected_version:0});
 for(const r of [spawn,queued]){
  assert.equal(r.model,'assistant-model');assert.equal(r.effort,'high');
  assert.equal(m.read(r.job_id).context.configVersion,1);
  await call('worker_cancel',{job_id:r.job_id});
 }
 const [a,b]=await call('worker_batch',{jobs:[{...explicit,model:'task-model'},{...explicit,effort:'medium'}]});
 assert.deepEqual([a.model,a.effort,b.model,b.effort],['task-model','high','assistant-model','medium']);
 for(const r of [a,b])await call('worker_cancel',{job_id:r.job_id});
});

test('已授权连接向 MCP 提供真实能力与原生回执，断连降级，同号不会再次压缩',async()=>{
 const r=create();r.status='running';r.interactions=90;m.persist(r);
 const listeners=new Set(),q={job_id:r.id};
 let turn='t0',calls=0;
 const connection={
  subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
  async request(method,{threadId}){
   assert.equal(method,'thread/compact/start');calls++;
   function event(method,params){for(const receive of listeners)receive({method,params:{...params,threadId}})}
   event('turn/started',{turn:{id:'compact'}});
   event('item/completed',{turnId:'compact',item:{type:'contextCompaction',id:'item'}});
   event('turn/completed',{turn:{id:'compact',status:'completed'}});
   return {};
  }
 };
 const off=m.bindAppServer(r.id,{threadId:'test',generation:0,revision:r.revision,authorized:()=>true,
  methods:['thread/compact/start','turn/steer'],connection,currentTurn:()=>turn,verify:async()=>true});
 try{
  assert.equal((await call('worker_diagnostics',q)).capabilities.steer,true);
  await assert.rejects(call('worker_compact',write(r)));
  turn=undefined;
  assert.equal((await call('worker_diagnostics',q)).capabilities.compact,true);
  const op=write(r);
  await assert.rejects(call('worker_compact',{...op,expected_version:0}));
  const reply=await call('worker_compact',op);
  assert.ok(reply.compacted);
  assert.equal(reply.version,m.read(r.id).event);
  assert.equal(m.read(r.id).meter.compactions,1);
  assert.deepEqual(await call('worker_compact',op),reply);
  await assert.rejects(call('worker_compact',{...op,expected_version:reply.version}));
  assert.equal(calls,1);
 }finally{off()}
 assert.equal(listeners.size,0);
 assert.equal((await call('worker_control',q)).capabilities.steer,false);
 await call('worker_cancel',q);
});

test('单槽跨重启公平轮转与旧任务操作的版本冲突',async()=>{
 const enqueue=group=>call('worker_enqueue',{job,operation_id:randomUUID(),expected_version:0,group});
 const first=await enqueue('red'),second=await enqueue('red'),blue=await enqueue('blue');
 const now=Date.now();
 const [chosen]=m.dispatch(now,{slots:1});
 assert.ok([first.job_id,second.job_id].includes(chosen));
 const stale=write({id:chosen});
 await call('worker_message',{job_id:chosen,message:'变更'});
 await assert.rejects(call('worker_cancel',stale));
 assert.equal(m.read(chosen).status,'awaiting_confirmation');
 const op=write({id:chosen});
 assert.deepEqual(await call('worker_cancel',op),await call('worker_cancel',op));
 m.closeStorage();
 assert.deepEqual(m.dispatch(now,{slots:1}),[blue.job_id]);
 for(const j of [first,second,blue])await call('worker_cancel',{job_id:j.job_id});
});

test('核验拒绝缺失回执、执行编号冲突、执行未结束、执行后修改及未决结果',async()=>{
 const r=create(),start={tool:'run',command:'node --test',state:'started',
  execution_id:randomUUID().replaceAll('-',''),arguments_sha256:'c'.repeat(64)};
 const finish={...start,state:'finished',result_sha256:'d'.repeat(64),code:0,timeout:false,stdout:passedNode};
 r.status='completed';
 for(const evidence of [[finish],[start,{...finish,arguments_sha256:'e'.repeat(64)}],
  [start,finish,finish],[start,{...finish,uncertain:true}],
  [start,finish,{...start,execution_id:'f'.repeat(32)}],[start,finish,{tool:'write_file'}],
  [start,finish,{tool:'run',command:'echo change'}]]){
  r.result={answer:'done',evidence};m.persist(r);
  const report=await call('worker_verify',{job_id:r.id,commands:[start.command],scope:[]});
  assert.equal(report.verified,false);
  assert.equal(report.tests_passed,false);
 }
});

test('核验要求明确的通过摘要，拒绝全跳过、失败、缺失和截断输出',async()=>{
 const r=create();r.status='completed';
 const check=async(command,stdout,expected,extra={})=>{
  const start={tool:'run',command,state:'started',execution_id:randomUUID().replaceAll('-',''),arguments_sha256:'a'.repeat(64)};
  const finish={...start,state:'finished',code:0,timeout:false,stdout,result_sha256:'b'.repeat(64),...extra};
  r.result={answer:'完成',evidence:[start,finish]};m.persist(r);
  const report=await call('worker_verify',{job_id:r.id,commands:[command],scope:[]});
  const label=command+' '+String(stdout);
  assert.equal(report.verified,expected==='passed',label);
  assert.equal(report.tests_passed,expected==='passed',label);
  assert.equal(report.tests[0].summary,expected,label);
  assert.equal(report.tests[0].empty_suite,expected==='empty',label);
 };
 await check('node --test',undefined,'unknown');
 await check('node --test','✔ partial\nℹ tests 1\nℹ pass 1','unknown');
 await check('node --test',passedNode,'truncated',{truncated:true});
 await check('node --test',passedNode.replace('pass 1','pass 0').replace('todo 0','todo 1'),'empty');
 await check('node --test',passedNode.replace('fail 0','fail 1'),'failed');
 await check('node --test',passedNode.replace('cancelled 0','cancelled 1'),'failed');
 await check('node --test','TAP version 13\n# tests 1\n# pass 0\n# fail 0\n# skipped 1','empty');
 await check('node --test','TAP version 13\n# tests 2\n# pass 1\n# fail 0\n# skipped 1','passed');
 await check('node --test','1 passed in 0.02s','unknown');
 await check('npm test','command complete','unknown');
 await check('npm test','Tests: 3 skipped, 3 total','empty');
 await check('npm test','Tests: 1 failed, 2 passed, 3 total','failed');
 await check('npm test','Tests: 1 skipped, 2 passed, 3 total','passed');
 await check('vitest run','Tests  1 skipped (1)','empty');
 await check('vitest run','\x1b[32mTests  2 passed\x1b[0m | 1 skipped (3)','passed');
 await check('python3 -m pytest','no tests ran in 0.10s','empty');
 await check('pytest -q','2 skipped, 1 xfailed in 0.10s','empty');
 await check('pytest','=== 1 failed, 2 passed in 0.10s ===','failed');
 await check('pytest','=== 2 passed, 1 skipped in 0.10s ===','passed');
 await check('python -m unittest','Ran 1 test in 0.002s\n\nOK (skipped=1)','empty');
 await check('python3 -m unittest','','passed',{stderr:'Ran 2 tests in 0.02s\n\nOK (skipped=1)'});
 await check('cargo test','test result: ok. 0 passed; 0 failed; 3 ignored; 0 measured','empty');
 await check('cargo test','test result: ok. 2 passed; 0 failed; 0 ignored\ntest result: ok. 0 passed; 0 failed; 0 ignored','passed');
 await check('go test','ok  demo  0.02s [no tests to run]','empty');
 await check('go test -v','--- SKIP: TestOne (0.00s)\nPASS\nok  demo  0.01s','empty');
 await check('go test -v','--- PASS: TestOne (0.00s)\nPASS\nok  demo  0.01s','passed');
});

test('带哈希的 SDK 报告也需核对最新完整摘要和未决执行',async()=>{
 const j=m.jobInput.parse({...job,provider:'sdkmock',approved_providers:['sdkmock']});
 const command='npm test',row={command,code:0,timeout:false,stdout:passedNode};
 for(const [output,expected] of [[row,'passed'],[{...row,truncated:true},'truncated'],
  [{...row,stdout:'Tests: 1 skipped, 1 total'},'empty'],[{...row,stdout:''},'unknown']]){
  const r=m.create(randomUUID(),j,'sdkmock',new Map());
  const out=m.save(r.id,new Map(),new Map(),j,[row,output]);
  r.status='completed';r.result={...out,answer:'完成'};m.persist(r);
  const inspect=()=>call('worker_verify',{job_id:r.id,commands:[command],scope:[]});
  const report=await inspect();
  assert.equal(report.tests_sha256,out.tests_sha256);
  assert.equal(report.tests.at(-1).summary,expected);
  assert.equal(report.tests_passed,expected==='passed');
  assert.equal(report.verified,expected==='passed');
  if(expected==='passed'){
   r.context.sdkExecution={state:'uncertain'};m.persist(r);
   assert.equal((await inspect()).verified,false);
  }
  fs.appendFileSync(path.join(out.folder,'tests.json'),' ');
  await assert.rejects(inspect(),/测试报告已变更/);
 }
});

test('调度预算与诊断共用采样，未知或超限时等待，资源恢复后按公平策略推进',async()=>{
 const now=Date.now(),plan={job:{...job,token_budget:42},expected_version:0};
 const a=await call('worker_enqueue',{...plan,operation_id:randomUUID(),priority:3});
 const b=await call('worker_enqueue',{...plan,operation_id:randomUUID()});
 const q={job_id:a.job_id},item=m.read(a.job_id);
 const budget={slots:2,maxCpuPercent:100,maxRssBytes:1000,memoryPerSlot:200,diskReserveBytes:100,diskPerSlot:50};
 const observed={cpuPercent:30,rssBytes:650,diskFreeBytes:400};
 for(const [key,override] of [['cpu',{cpuPercent:100}],['memory',{rssBytes:810}],['disk',{diskFreeBytes:140}],
  ['cpu_unknown',{cpuPercent:null}],['memory_unknown',{rssBytes:NaN}],['disk_unknown',{diskFreeBytes:null}]]){
  const res={budget,sample:()=>({...observed,...override})};
  assert.deepEqual(m.dispatch(now,res),[]);
  assert.ok(m.scheduling(item,now,res).wait_reasons.includes(key));
  assert.ok(m.pendingJobs(now,res)[0].wait_reasons.includes(key));
 }
 assert.equal(m.read(item.id).event,item.event);
 const file=path.join(m.state,'scheduler.json');
 try{
  fs.writeFileSync(file,'{"unsupported":true}');
  assert.ok((await call('worker_diagnostics',q)).wait_reasons.includes('invalid_budget'));
  assert.deepEqual(m.dispatch(),[]);
  fs.writeFileSync(file,JSON.stringify({slots:0,tokens:40,byProvider:{sim:0}}));
  for(const why of ['global_slots','tokens','provider_slots']){
   assert.ok((await call('worker_queue',{op:'jobs'})).jobs[0].wait_reasons.includes(why));
  }
 }finally{fs.rmSync(file,{force:true})}
 const res={budget,sample:()=>observed};
 const direct={provider:'sim',bytes:0,tokens:42};
 assert.throws(()=>m.assertAdmission([direct,direct],res));
 assert.doesNotThrow(()=>m.assertAdmission([direct],res));
 assert.throws(()=>m.assertAdmission([direct],{...res,tokens:30}));
 assert.deepEqual(m.dispatch(now,res),[a.job_id]);
 const release=m.lease(a.job_id);
 assert.deepEqual(m.dispatch(now,res),[]);
 assert.ok(m.pendingJobs(now,res)[0].wait_reasons.includes('memory'));
 const admitted=(await call('worker_usage',q)).local.queue_wait_ms;
 assert.ok(Number.isFinite(admitted)&&admitted>=0);
 m.closeStorage();
 assert.equal((await call('worker_usage',q)).local.queue_wait_ms,admitted);
 await call('worker_cancel',q);
 assert.deepEqual(m.dispatch(now,res),[],'取消后须等在途请求退出');
 release();
 assert.deepEqual(m.dispatch(now,res),[b.job_id]);
 await call('worker_cancel',{job_id:b.job_id});
});

test('用量隔离任务和本进程渠道指标，余额、耗时和未记录项保持未知',async()=>{
 const r=create(),q={job_id:r.id};
 const initial=await call('worker_usage',q);
 assert.equal(initial.tokens.total,null);
 assert.equal(initial.local.attempts_last_60s,null);
 assert.equal(initial.local.first_response_ms,null);
 r.status='running';r.interactions=3;
 r.context={userCount:1,assistantCount:2,window:3};
 r.meter={turns:1,tools:0,used:15,input:11,output:4,cached:6,attempts:1};m.persist(r);
 r.meter.retries=1;r.meter.attempts=2;m.persist(r);
 const info=await call('worker_usage',q);
 assert.equal(info.channel.error_rate,0.25);
 assert.equal(info.channel.last_requests_remaining,17);
 assert.equal(info.channel.last_success_ms,89);
 assert.equal(info.billing.balance,null);
 assert.equal(info.billing.group_balance,null);
 assert.equal(info.billing.estimated_cost,null);
 assert.equal(info.tokens.total,15);
 assert.equal(info.local.attempts_last_60s,2);
 assert.equal(info.local.user_messages,1);
 assert.equal(info.local.assistant_messages,2);
 assert.equal(info.local.interaction_tools,0);
 assert.equal(info.usage.turns,1);
 r.meter.attempts+=2;m.persist(r);
 assert.equal((await call('worker_usage',q)).local.attempts_last_60s,null);
 assert.deepEqual((await call('worker_diagnostics',q)).channel,info.channel);
 await call('worker_cancel',q);
});
