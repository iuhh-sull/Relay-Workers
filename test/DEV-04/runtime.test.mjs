import {test,after} from 'node:test';
import {tmpdir} from 'node:os';
import {strict as assert} from 'node:assert';
import {build} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';

const scratch=fs.mkdtempSync(path.join(tmpdir(),'relay-runtime-'));
after(()=>{closeStorage();fs.rmSync(scratch,{recursive:true,force:true})});
const mocked={
 'auto-workspace':`export const boundWorkspace=()=>({mode:'auto'}),workspaceIssue=()=>{},messageWorkspace=()=>{}`,
 'runtime/workspace-sync':`export const applyWorkspaceSync=async()=>{},workspaceSyncSummary=()=>({available:true}),
  refreshBeforeTurn=async()=>globalThis.sim.refresh()`,
 'application/recovery-policy':`export const recoveryPolicy=()=>({save_copy:false}),automaticRecovery=()=>true`,
 'application/collection':`export const finishCollection=()=>{},
  collectAfterCommand=async(r,base,collect,ready)=>{if(ready())await collect()}`,
 'orchestration/leases':`
  export class CapacityBusy extends Error{};export const leaseProbe=()=>()=>{},tryTurn=()=>globalThis.sim.tryTurn?globalThis.sim.tryTurn():()=>{},
  running=()=>true,checkLease=()=>{},reserveTurn=()=>{},clearTurn=()=>{}`,
 'sessions/queue':`export const manualHead=()=>undefined,acceptManual=()=>false`,
 'sessions/checkpoints':`export const readCheckpoint=()=>{},checkpointJob=()=>{},saveCheckpoint=()=>{}`,
 'permissions/live-tools':`
  export const allowedTools=()=>({run:'off'}),dynamicExecution=()=>false,binding=r=>r.id,policyKey=r=>'tools:job:'+r.id,
  inventory=r=>r.context?.toolRuntime,toolInventory=()=>({}),availableFrom=()=>[],getLocal=()=>{},setLocal=()=>{},
  liveTools=()=>({version:0,available:{run:'off'}}),toolPolicy=()=>({version:0,choice:{run:'off'}}),
  maximum=()=>({}),intersect=x=>x`,
 'runtime/delivery-note':`export const deliveryNote=async()=>{if(globalThis.sim.noteError)throw Error('delivery note')}`,
 'permissions/assistant':`export const scopeConflict=()=>globalThis.sim.restricted?'助手上限':undefined,
  enforceCeiling=()=>{if(scopeConflict())throw Error('助手上限')}`,
 'config/paths':`export const state=${JSON.stringify(scratch)},dataRoot=state,root=state,storageSettings=()=>({}),requireCurrentLocation=()=>{},onLocationChange=()=>{}`,
 'artifacts/review':`export const followupCopy=()=>new Map()`,
 policy:`export class WorkerError extends Error{}
 export const inputs=()=>new Map(),textFile=()=>true,safeName=x=>x,jobInput={parse:x=>x},validate=()=>{},checkText=x=>x,clean=x=>x,reason=e=>e.message,
 config={providers:{mock:{backend:'codex'}}},fail=s=>{throw new WorkerError(s)},save=()=>{if(globalThis.sim.saveError)throw Error('disk');return {count:1}};`,
 gateway:`export const connect=async()=>({}),catalog=async()=>[{id:'model'}],safeEnv=()=>({})`,
 state:`const sim=()=>globalThis.sim;
 export const read=()=>structuredClone(sim().r),dir=()=>sim().folder,
 note=(r,s)=>{r.activity.push(s);persist(r)},access=()=>'exec',instructions=()=>'task',checkExtensions=()=>{},
 lease=()=>()=>{sim().released=true},cancelled=()=>!!sim().cancel,snapshot=()=>new Map(),
 workspaceLayer=()=>{throw Error('unexpected sync layer in the empty runtime fixture')},
 readCheckpoint=()=>{},sleepJob=()=>{},messages=()=>[],claimMessage=()=>{},settleMessage=()=>{},
 saveTerminalSnapshot=(id,data)=>sim().screen=data,
 persist=r=>{sim().r=structuredClone(r);sim().history.push(sim().r)},persistPreview=persist`,
 handoff:`export const checkpoint=()=>{},transferPreview=()=>'',backupSite=()=>undefined`,
 'extensions/runtime':`export const checkInstructionReceipts=()=>{}`,
 limits:`export class Failure extends Error{};export class ProviderLimit extends Error{}`,
 relay:`export class StreamInterrupted extends Error{}
 export const interactiveRelay=(r,c,signal,hooks)=>(req,emit)=>globalThis.sim.send({r,signal,hooks,req,emit,StreamInterrupted})`,
 'context/index':`export const recordInteractions=(r,input,out)=>{r.context.batch=input.filter(x=>x?.role==='user').map(()=>({kind:'user'}));if(out.length)r.interactions++},shouldRollover=r=>r.interactions>=90,
 canRollover=()=>!globalThis.sim.blocked,handoffText=()=>'continue',
 completeRollover=r=>{r.generation++;r.interactions=0;r.meter.handoffs++}`,
 box:`export class Box {
 async info(){return {image:'default',image_revision:'image.fixture',available:['codex','codex-code-mode-host']}}
 async stage(){} async collect(mode){if(mode==='checkpoint')globalThis.sim.checkpoint();return new Map()}
 async ask(q){return globalThis.sim.ask(q)}
 async close(){globalThis.sim.closed=true}
 }`
};
const result=await build({platform:'node',format:'esm',bundle:true,write:false,
 stdin:{resolveDir:process.cwd(),contents:['attend','runtime/command-refresh','runtime/execution','runtime/frames','runtime/app-server','runtime/rollover','terminal/index','storage/database']
 .map(p=>"export * from './src/"+p+".ts'").join('\n')},
 plugins:[{name:'local-only',setup(build){
  build.onResolve({filter:/\/task-policy\.js$/},()=>({path:'policy',namespace:'mock'}));
  build.onResolve({filter:/\/workspaces\.js$/},({importer})=>{
   if(['active.ts','command-refresh.ts'].includes(path.basename(importer)))return {path:'auto-workspace',namespace:'mock'}
  });
  build.onResolve({filter:/\.js$/},({path:p})=>{
   const key=p==='./workspace-sync.js'?'runtime/workspace-sync':p==='./paths.js'?'config/paths':p.replace(/^(?:\.\.?\/)+/,'').slice(0,-3);
   if(Object.hasOwn(mocked,key))return {path:key,namespace:'mock'}
  });
  build.onLoad({filter:/.*/,namespace:'mock'},({path:p})=>({contents:mocked[p]}))
 }}]});
const {closeStorage,ControlLease,ScreenBuffer,TerminalFilter,KeyBuffer,ExecutionGuard,Frames,AppServer,
 prepareSession,handoffPrompt,CommandRefresh,attend}=await import('data:text/javascript;base64,'+Buffer.from(result.outputFiles[0].contents).toString('base64'));
const encode=s=>Buffer.from(s).toString('base64');
const request=(input,extra={})=>({headers:{},body:encode(JSON.stringify({model:'model',reasoning:{effort:'persistent'},stream:true,input,...extra}))});
const user=content=>({role:'user',content});
const call={type:'custom_tool_call',call_id:'call1'};
const output={type:'custom_tool_call_output',call_id:'call1',output:'proof 42'};

test('100 次重连，旧页面禁止写入，宽限期允许原持有者重获',()=>{
 let now=0;const lease=new ControlLease(()=>now,100,10);
 for(let i=0;i<100;i++){
  const owner='tab'+i;
  const {generation}=lease.control({op:'acquire',owner});
  lease.control({op:'renew',owner,generation});lease.assert(owner,generation);
  now+=101;assert.equal(lease.controlled(),true);
  assert.throws(()=>lease.control({op:'acquire',owner:'other'}));
  assert.throws(()=>lease.assert(owner,generation));
  const next=lease.control({op:'acquire',owner});
  assert.throws(()=>lease.control({op:'release',owner,generation}));
  lease.control({op:'release',owner,generation:next.generation});
  assert.equal(lease.controlled(),false)
 }
});
test('跨块 UTF-8、OSC/DCS 与 CSI，背压和游标缺帧',()=>{
 const filter=new TerminalFilter();
 const raw=Buffer.from('中\x1b]52;c;hidden\x07\x1bPtest\x1b\\\x1b[32m文');
 const out=Buffer.concat([...raw].map(b=>filter.push(Buffer.of(b))));
 assert.equal(out.toString(),'中\x1b[32m文');
 const screen=new ScreenBuffer(40,2);
 for(let i=0;i<1000;i++)screen.write(Buffer.from(String(i)));
 assert.equal(screen.since(0).gap,true);
 assert.deepEqual(screen.since(999),{n:1000,gap:false,items:[{n:1000,data:encode('999')}]});
 const k=new KeyBuffer();k.push(Buffer.alloc(65536,3));assert.throws(()=>k.push(Buffer.of(1)));
 assert.equal(k.take(0),'');assert.equal(k.take(2),Buffer.of(3,3).toString('base64'))
});
test('工具编号去重，回执缺失、矛盾和未结束执行阻断',()=>{
 const g=new ExecutionGuard();g.commit([call]);
 assert.throws(()=>g.commit([call]));assert.throws(()=>g.reconcile([]));
 assert.deepEqual(g.reconcile([output]),[output]);assert.deepEqual(g.reconcile([output]),[]);
 assert.throws(()=>g.reconcile([{...output,output:'different'}]));
 const e=new ExecutionGuard(),row={execution_id:'a'.repeat(32),tool:'run'};
 e.event({...row,state:'started'});assert.throws(()=>e.reconcile([]));
 e.event({...row,state:'finished'});assert.equal(e.uncertain,false);
 assert.throws(()=>handoffPrompt('task',[user([{type:'input_image'}])],[]))
});
test('保活可实时交付，未提交工具帧不可见，失败不泄露正文，成功帧分批限流',()=>{
 const f=new Frames();f.emit(': ping\n\n');f.emit('hidden');
 assert.equal(f.take(1)[0].end,false);assert.deepEqual(f.take(1),[]);
 f.finish(400,'');assert.doesNotMatch(Buffer.from(f.take(1)[0].data,'base64').toString(),/hidden/);
 const g=new Frames();g.emit('中'.repeat(100000));g.finish(200,'');
 assert.deepEqual(g.take(0),[]);const a=g.take(1)[0],b=g.take(1)[0];
 assert.ok(!a.end&&b.end);assert.equal(Buffer.concat([a,b].map(x=>Buffer.from(x.data,'base64'))).toString(),'中'.repeat(100000))
});
test('候选会话强度错误、提前退出、输入丢失和接管均丢弃候选',async()=>{
 for(const event of [{finished:true},{request:request([user('new')],{reasoning:{effort:'low'}})},{request:request([])},{}]){
  const ops=[];let ok=true;
  const box={ask:async q=>{
   ops.push(q.op);if(q.op==='probe'){if(!Object.keys(event).length)ok=false;return event}
   return {opened:true}
  }};
  await assert.rejects(prepareSession(box,{model:'model',effort:'persistent',confirmedPrompt:'new'},{rows:40,cols:100},()=>ok));
  assert.deepEqual(ops,['prepare','probe','discard'])
 }
});
test('App Server 先到回执、世代变化、轮错配、插话过期、验证失败',async()=>{
 for(const mode of ['ok','stale','mismatch','failed','closed']){
  let handle,closed,off=false,valid=true;
  const app=new AppServer({subscribe(fn,end){handle=fn;closed=end;return ()=>off=true},
   async request(method,args){
    if(method==='turn/steer'){assert.equal(args.expectedTurnId,'current');return {turnId:'past'}}
    assert.equal(method,'thread/compact/start');
    if(mode==='closed')return closed();
    handle({method:'turn/started',params:{threadId:'t',turn:{id:'u'}}});
    handle({method:'item/completed',params:{threadId:'t',turnId:'u',item:{id:'i',type:'contextCompaction'}}});
    if(mode==='stale')valid=false;
    handle({method:'turn/completed',params:{threadId:'t',turn:{id:mode==='mismatch'?'v':'u',status:'completed'}}});
    return {}
   }});
  const signal=new AbortController().signal;
  const c=app.compact({threadId:'t',generation:1,signal,allowed:()=>valid,verify:async()=>mode!=='failed'});
  if(mode==='ok')assert.equal((await c).itemId,'i');else await assert.rejects(c);
  assert.ok(off);
  await assert.rejects(app.steer('t','current','message',signal))
 }
});

function fixture(){
 const folder=fs.mkdtempSync(path.join(scratch,'job-'));
 const s={folder,r:{id:'job',provider:'mock',model:'model',backend:'codex',status:'awaiting_confirmation',activity:[],
  interactions:89,generation:1,meter:{handoffs:0},revision:1,job:{timeout:3,approved_providers:['mock'],effort:'persistent'}},
  history:[],poll:0,sends:[],ops:[],frames:[],write:[],events:[],controlled:false,
  view:{rows:32,cols:100,revision:1,controlled:()=>s.controlled,write:b=>s.write.push(b.toString())},
  mark:name=>fs.writeFileSync(path.join(folder,name),''),
  ask:async q=>{
   s.ops.push(q.op);
   if(q.op==='open')return {opened:true};
   if(q.op==='halt'){s.mark('finish');return {halted:true}}
   if(q.op==='prepare'){s.prompt=q.confirmedPrompt;return {opened:true}}
   if(q.op==='probe')return {request:request([user(s.prompt)]),terminal:encode('new')};
   if(q.op==='switch')return {switched:true};
   if(q.op==='poll'){
    await tick();
    if(++s.poll>60)throw Error('poll limit');
    s.frames.push(...q.frames);
    if(s.poll===1&&s.crash)return {finished:true,code:2};
    if(s.poll===1)return {request:request([user('task')]),terminal:encode('screen')};
    if(s.r.status==='answered')s.mark('finish');
    return s.next(q)
   }
   throw Error(q.op)
  },
  send:async({r,hooks,req,emit,signal,StreamInterrupted})=>{
   s.sends.push(req.body);
   r.status='running';r.summary=undefined;
   hooks.preview('preview');
   const input=JSON.parse(Buffer.from(req.body,'base64')).input;
   await s.response({r,input,hooks,emit,StreamInterrupted,signal});
   emit('data: complete\n\n');return {code:200,data:''}
  },
  next:()=>({}),
  response:async({r,input,hooks})=>{hooks.committed(input,[]);r.summary='done'}
 };
 globalThis.sim=s;
 return s
}
async function play(s){
 try{
  await attend('job',s.view);
  assert.ok(s.closed&&s.released);assert.equal(s.view.keys,undefined)
 }finally{delete globalThis.sim;fs.rmSync(s.folder,{recursive:true,force:true})}
}
test('真实 attend 循环，工具后同站切代保留副本，接管和连续无进展边界',async()=>{
 for(const mode of ['handoff','controlled','blocked','uncertain']){
  const s=fixture();s.controlled=mode==='controlled';s.blocked=mode==='blocked';
  s.response=async({r,input,hooks})=>{
   hooks.committed(input,s.sends.length===1?[call]:[]);
   if(s.sends.length===2)r.summary='done'
  };
  s.next=q=>{
   if(q.frames.some(f=>f.end)&&s.sends.length===1&&!s.follow){
    s.follow=true;return {request:request([call,...(mode==='uncertain'?[]:[output]),user('latest')])}
   }
   if(s.r.status==='interrupted')return {finished:true,code:0};
   return {}
  };
  await play(s);
  assert.ok(s.history.some(r=>r.preview_text==='preview'));
  assert.equal(s.ops.includes('switch'),mode==='handoff',JSON.stringify([mode,s.r.error,s.r.activity,s.ops.slice(-6)]));
  assert.equal(s.r.meter.handoffs,mode==='handoff'?1:0);
  if(mode==='handoff'){
   assert.match(s.prompt,/proof 42/);assert.match(s.prompt,/latest/);
   assert.deepEqual(s.write,['screen','new']);assert.equal(s.screen.generation,2)
  }
  assert.equal(s.r.status,'completed',s.r.error);assert.equal(s.sends.length,2);
  assert.ok(!s.ops.includes('halt'));
  if(mode==='uncertain'){
   assert.equal(s.r.result.verified_exit_zero,false);
   assert.match(s.r.activity.join(''),/缺少完整执行回执/);
  }
 }
});
test('网络中断与普通错误结束本轮，原终端立即接受追问，不重放或伪造答复',async()=>{
 for(const kind of ['stream','error']){
  const s=fixture();
  s.response=async({r,input,hooks,emit,StreamInterrupted})=>{
   if(s.sends.length===1){
    emit('uncommitted-fragment');
    throw kind==='stream'?Object.assign(new StreamInterrupted('broken'),{partial:'上游片段'}):Error('temporary')
   }
   hooks.committed(input,[]);r.summary='done'
  };
  s.next=q=>{
   if(s.follow||!q.frames.some(f=>f.end))return {};
   s.follow=true;
   assert.equal(s.r.status,'interrupted');
   assert.equal(s.r.context.awaitingInput,true);
   assert.equal(s.r.context.terminal.retryable,false);
   assert.equal(s.r.reply,undefined);
   assert.equal(s.r.result,undefined);
   assert.equal(q.frames.at(-1).code,200);
   const wire=Buffer.from(q.frames.at(-1).data,'base64').toString();
   assert.match(wire,/Relay 提示/);assert.doesNotMatch(wire,/uncommitted-fragment/);
   if(kind==='stream')assert.match(wire,/上游片段/);
   return {request:request([user('next')])};
  };
  await play(s);
  assert.equal(s.sends.length,2);assert.notEqual(s.sends[0],s.sends[1]);
  assert.equal(s.ops.includes('halt'),false);assert.equal(s.r.status,'completed',s.r.error);
  assert.equal(s.r.reply,1);assert.equal(s.r.result.answer,'done')
 }
});
test('CLI 的超时或中止文字属于失败回执，允许原进程处理下一条指令',()=>{
 for(const text of ['tool call was aborted','timed out awaiting tool','error: transport closed']){
  const guard=new ExecutionGuard();
  guard.commit([call]);
  const failure={...output,output:text};
  assert.deepEqual(guard.reconcile([failure]),[failure]);
  assert.equal(guard.uncertain,false);
  assert.throws(()=>guard.commit([call]),/重复/);
 }
});
test('站点满载时保留 PTY 续聊和压缩请求，名额恢复后只发一次',async()=>{
 for(const mode of ['follow','compact']){
  const s=fixture(),clock=Date.now;
  let now=clock(),checks=0,delivered=0;
  s.tryTurn=()=>++checks===1?undefined:()=>{};
  s.view.received=()=>{delivered++};
  s.response=async({r,input,hooks,StreamInterrupted})=>{
   hooks.committed(input,[]);r.summary='done';
  };
  s.next=()=>{
   if(s.sends.length===1){
    if(s.r.status==='answered')fs.rmSync(path.join(s.folder,'finish'),{force:true});
    if(!s.follow&&['answered','interrupted'].includes(s.r.status)){
     s.follow=true;
     return {request:request([user('next')],mode==='compact'?
      {client_metadata:{'x-codex-turn-metadata':JSON.stringify({request_kind:'compaction'})}}:{})};
    }
    if(checks===1){
     s.waited=delivered===1;
     now+=300;
    }
   }
   return {};
  };
  Date.now=()=>now;
  try{await play(s)}finally{Date.now=clock}
  assert.equal(s.waited,true,mode);
  assert.equal(checks,2,mode);
  assert.equal(s.sends.length,2,JSON.stringify([mode,s.r.error,s.r.activity,s.ops.slice(-6)]));
  assert.equal(delivered,mode==='follow'?2:1,mode);
  assert.equal(s.r.status,'completed',s.r.error);
 }
});
for(const stage of ['传输中','提交前'])test(stage+'暂停中止在途，解除暂停不会自行发出，旧帧不进入成功请求',async()=>{
 const s=fixture();let resumed=false;
 s.response=async({r,signal,hooks,input,emit})=>{
  if(s.sends.length===1){
   emit('not-delivered');
   s.mark('pause');
   if(stage==='提交前')hooks.beforeCommit();
   await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('abort'))));
  }
  hooks.committed(input,[]);r.summary='done'
 };
 s.next=()=>{
  if(s.r.context?.terminal?.retryable){
   if(!resumed){fs.unlinkSync(path.join(s.folder,'pause'));resumed=true}
   else s.mark('retry')
  }
  return {}
 };
 await play(s);
 assert.equal(s.r.status,'completed',s.r.error);assert.equal(s.sends.length,2);assert.ok(resumed);
 assert.ok(s.frames.every(f=>!Buffer.from(f.data,'base64').toString().includes('not-delivered')))
});
test('首次请求前异常退出仅重启一次，不重放首轮',async()=>{
 const s=fixture();s.crash=true;
 await play(s);
 assert.equal(s.ops.filter(op=>op==='prepare').length,1);
 assert.equal(s.sends.length,1);
 assert.equal(s.r.status,'completed',s.r.error)
});
function commandEvents(id,code){
 const event={execution_id:id.repeat(32),tool:'run'};
 return [{...event,state:'started'},{...event,state:'finished',code,timeout:false,result_sha256:'f'.repeat(64)}];
}

for(const failedFirst of [true,false])test('同一 PTY 混合回执阻止本轮提前回收，下一轮成功命令恢复回收，失败先到 '+failedFirst,async t=>{
 const s=fixture(),scans=[],captures=[];
 let now=Date.now();
 t.mock.method(Date,'now',()=>now);
 s.r.interactions=0;
 s.r.context={workspaceVersion:1};
 s.r.job.bundle='project';
 s.refresh=()=>scans.push(s.sends.length);
 s.checkpoint=()=>captures.push(s.sends.length);
 const first=commandEvents('a',1),second=commandEvents('b',0);
 const mixed=failedFirst?[...first,...second]:[...second,...first];
 s.response=async({r,input,hooks})=>{
  const n=s.sends.length;
  hooks.committed(input,n%2?[{...call,call_id:'tool'+n}]:[]);
  if(n%2===0)r.summary='done';
 };
 s.next=q=>{
  const n=s.sends.length;
  if(n===2&&s.r.status==='answered'){
   fs.rmSync(path.join(s.folder,'finish'),{force:true});
   now+=3000; // clear the per-PTY scan cooldown
   return {request:request([user('next')])};
  }
  if(n%2&&q.frames.some(f=>f.end)){
   const call_id='tool'+n;
   return {events:n===1?mixed:commandEvents('c',0),request:request([{...call,call_id},{...output,call_id}])};
  }
  return {};
 };
 await play(s);
 assert.equal(s.r.status,'completed',s.r.error);
 assert.equal(s.r.reply,2);
 assert.equal(s.ops.filter(op=>op==='open').length,1);
 assert.deepEqual(scans,[1,3]);
 assert.deepEqual(captures,[3]);
});

test('终端中断导出部分成果不结束命令刷新轮次',async t=>{
 const finish=t.mock.method(CommandRefresh.prototype,'finishTurn');
 const s=fixture();
 s.response=async({input,hooks})=>hooks.committed(input,[]);
 s.next=q=>q.frames.some(f=>f.end)?{events:commandEvents('a',1),finished:true,code:0}:{};
 await play(s);
 assert.equal(s.r.result.partial,true);
 assert.equal(s.r.reply,undefined);
 assert.equal(finish.mock.callCount(),0);
});

for(const failure of ['saveError','noteError'])test('保存失败保留现场，明确结束时重试保存，不重跑请求 '+failure,async t=>{
 const finish=t.mock.method(CommandRefresh.prototype,'finishTurn');
 const s=fixture();s[failure]=true;
 s.next=()=>{
  if(s.r.result?.export_error){s.beforeRetry=finish.mock.callCount();s[failure]=false;s.mark('finish')}
  return {}
 };
 await play(s);
 assert.equal(s.r.status,'completed',s.r.error);assert.equal(s.sends.length,1);
 assert.ok(s.history.some(r=>r.status==='interrupted'&&r.result?.partial));
 assert.equal(s.beforeRetry,0);
 assert.equal(finish.mock.callCount(),1);
});
