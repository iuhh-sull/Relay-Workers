import {commandNetwork,packageHosts} from '../shared/compute.js';
import {recordLaunch,sampleResources,markOom} from './runtime/task-resources.js';
import {ExecutionSignals} from './runtime/execution-phase.js';
import {applyWorkspaceSync} from './runtime/workspace-sync.js';
import {CommandRefresh} from './runtime/command-refresh.js';
import {automaticRecovery,recoveryPolicy} from './application/recovery-policy.js';
import {collectAfterCommand,finishCollection} from './application/collection.js';
import {diskSize} from './permissions/file-content.js';
import {automaticDestinations,advanceRoute,transientCatalog} from './runtime/direct-route.js';
import {nativeTaskSkills} from './extensions/native-skills.js';
import {applyLiveSettings,needsRestart,prepareRestart,requested as requestedSettings} from './runtime/process-settings.js';
import {destinationNotice} from '../shared/gateway.js';
import {sandboxSettings} from './application/sandbox.js';
import {CapabilityDenied,deniedOperation} from './permissions/denial.js';
import {allowedTools,dynamicExecution,availableFrom,inventory,liveTools,toolInventory,toolPolicy,maximum} from './permissions/live-tools.js';
import {DynamicSteps} from './runtime/dynamic-steps.js';
import {activeNames,isBox,level,describeTools,scopedJob} from './permissions/toolset.js';
import type {Permit} from './providers/box-adapter.js';
import {deliveryNote} from './runtime/delivery-note.js';
import {activeIssue,projectAccess,requireActive} from './permissions/active.js';
import {tryTurn} from './orchestration/leases.js';
import fs from 'node:fs';
import {rehearsal} from './core/variant.js';
import {cliEffortNotice} from './providers/effort.js';
import path from 'node:path';
import {stripVTControlCharacters} from 'node:util';
import {Box} from './box.js';
import {toolPlan,prepareTools,toolsPresent} from './runtime/project-tools.js';
import {BridgeError} from './runtime/bridge-error.js';
import {acceptManual,manualHead} from './sessions/queue.js';
import {checkpointJob} from './sessions/checkpoints.js';
import {checkpoint,transferPreview,backupSite} from './handoff.js';
import {ProviderLimit} from './limits.js';
import {titleRequest} from './privacy.js';
import {connect,catalog} from './gateway.js';
import {type RecordJob,read,saveTerminalSnapshot,dir,persist,persistPreview,cancelled,snapshot,note,access,instructions,checkExtensions,lease,sleepJob,messages,claimMessage,settleMessage} from './state.js';
import {interactiveRelay,StreamInterrupted} from './relay.js';
import {saveTurn} from './runtime/copy-io.js';
import {config,fail,validate,reason,jobInput,clean,type Files} from './policy.js';
import {choice,inspectCommand,rememberPrefix,type Review} from './runtime/command-review.js';
import {CompactInput} from './runtime/cli-compact.js';
import {nativeRequest,boundary} from './context/native.js';
import {automaticHandoff,settings,idleDelay} from './context/continuity.js';
import {recordInteractions,shouldRollover,canRollover,handoffText,completeRollover} from './context/index.js';
import {bindingFingerprint,verifySessionCopy,matchWorkspace,prepareWake,type wakePlan} from './runtime/idle.js';
import {ExecutionGuard,evidenceRow,handoffPrompt,payload,takePermit,type Request} from './runtime/execution.js';
import {recordTiming,toolTime} from './transport/timing.js';
import {prepareSession} from './runtime/rollover.js';
import {checkpointSchedule,freezeWork,retireWork} from './runtime/progress.js';
import {confirmEffort,type EffortChoice} from './runtime/effort.js';
import {Frames} from './runtime/frames.js';
import {RetryControls} from './runtime/retry-control.js';
import {NativeAgents,type Exchange} from './runtime/native-agents.js';
import {KeyBuffer,TerminalFilter,type ControlLease} from './terminal/index.js';
const safe=(s:string)=>stripVTControlCharacters(s).replace(/[\x00-\x09\x0b-\x1f\u202a-\u202e\u2066-\u2069]/g,'');
export function preview(r:RecordJob){
 const files=snapshot(r,{lazy:true});
 const resources=!rehearsal?sandboxSettings():undefined;
 const automatic=automaticDestinations(r);
 const notice=projectAccess(r).notice;
 if(!rehearsal)r={...r,job:scopedJob(r.job,allowedTools(r))};
 const exec=access(r.job)==='exec',direct=exec&&!r.job.command_review;
 const network=commandNetwork(r.compute,!!resources?.loopback,direct);
 const routes={packages:'私有回环和白名单下载',loopback:'仅沙箱内 TCP 回环',offline:'命令断网'};
 return safe(['\n     Codex   /   外部任务确认\n',rehearsal?'本地演练 · 不访问站点，不运行命令':'站点   '+new URL(config.providers[r.provider].baseURL).host+'     '+r.model+'    effort '+(r.job.effort??'default'),
 rehearsal?'':destinationNotice(r.context?.configSnapshot??config.providers[r.provider],!!files.size)?.text??'',
 rehearsal?'':cliEffortNotice(r.job.effort),
 ...(notice?[notice]:[]),
 '角色   '+r.job.role+'     任务 '+r.id,
 r.context?.copyReport?.warning_count?'副本   已带入 '+r.context.copyReport.warning_count+' 项建议检查的文件，详情见工作台「本次范围」':'','外发   '+r.job.classification+'    搜索 '+r.job.network,
 '权限   '+(access(r.job)==='exec'?'隔离容器内命令执行，可访问镜像中全部工具':access(r.job)||'纯文本')+'   '+r.job.tools.join(', '),
 resources?'资源   '+(r.compute?.memory_gib??resources.memory_gib)+' GiB · '+(r.compute?.image??'default')+' · '+(r.compute?.agents.max_threads??0)+' 个子代理 · 渲染 '+(r.compute?.gpu??'off')+' · '+(exec?routes[network]:'未启用命令'):'',
 direct&&r.compute?.workspace_cli?'命令   工作区 CLI · 自动执行副本和镜像中的 Linux 工具':'',
 direct&&r.compute?.gpu_access?'设备   允许工作区程序使用 NVIDIA GPU，启动时检测':'',
 network==='packages'?'依赖   只从以下软件源下载，软件源会收到请求路径 · '+(r.compute?.package_hosts??packageHosts).join('、'):'',
 r.job.command_review?(r.context?.commandRules?'命令   由本单 .rules 检查，未匹配时请在工作台确认':'命令   每条需本人在工作台确认'):'',
 '提醒   交互任务达到设定值仍可继续    秒 '+(r.job.timeout||'不限')+' / 轮 '+(r.job.max_turns||'不限')+' / tokens '+(r.job.token_budget||'不限'),
 '\n─────────────────────────────────────────────────────\n',instructions(r,files),automatic?'允许自动切站（含后续对话、工具输出和副本内容） · '+automatic.join('、'):backupSite(r)?'中断时仅在本机保存进度。跨站续作须本人另选站点和材料。':'',transferPreview(r,files),
 '\n─────────────────────────────────────────────────────\n',
 rehearsal?'按 Enter 开始文字统计，按 Esc 取消。':'站点能看到任务、工具输出和交互内容。请勿输入个人信息、密码或密钥。\n按 Enter 发送上述任务并进入官方 Codex，按 Esc 取消。收到答复即回收，/quit 释放环境。'].join('\n'))
}
async function confirm(r:RecordJob){
 const input=process.stdin;
 process.stdout.write(preview(r)+'\n');
 input.setRawMode(true);input.resume();
 const marker=path.join(dir(r.id),'waiting.pid');
 fs.writeFileSync(marker,String(process.pid));
 return await new Promise<boolean>(resolve=>{
  function end(b:boolean){fs.rmSync(marker,{force:true});clearInterval(timer);input.off('data',on);input.setRawMode(false);input.pause();resolve(b)}
  function on(d:Buffer){if(d.length!==1)return;if(d[0]===13||d[0]===10)end(true);if(d[0]===3||d[0]===27)end(false)}
  const timer=setInterval(()=>{if(cancelled(r.id)||read(r.id).revision!==r.revision)end(false)},500);
  input.on('data',on)
 })
}
export type View={
 rows:number,cols:number,revision:number,deliverNext?:()=>boolean,canSteer?:()=>boolean,lease?:ControlLease,keys?:(b:Buffer)=>void,
 write:(b:Buffer,grid?:{rows:number,cols:number},replay?:boolean)=>void|Promise<string>,controlled?:()=>boolean,received?:(input:any[])=>void,consumeEffort?:()=>EffortChoice|undefined
};
function approved(r:RecordJob){
 if(r.backend!=='codex'||r.status!=='awaiting_confirmation'||cancelled(r.id))fail('当前任务不处于待确认状态');
 validate(jobInput.parse(r.job));
 if(config.providers[r.provider]?.backend!=='codex'||!r.job.approved_providers.includes(r.provider))fail('站点配置已变化')
 if(r.from)transferPreview(r,snapshot(r),true);
}

export async function attend(id:string,view?:View,englishDemo=false){
 if(!view&&(!process.stdin.isTTY||!process.stdout.isTTY))fail('必须在真实的交互终端中确认');
 let r=read(id);
 for(;;){
  approved(r);
  if(view){
   if(view.revision!==r.revision)fail('任务变更，请重新核对');
   break
  }
  const version=toolPolicy(r).version;
  const ok=await confirm(r),current=read(id);
  if(cancelled(id)||current.status!=='awaiting_confirmation')return;
  if(current.revision!==r.revision||toolPolicy(current).version!==version){r=current;continue}
  if(!ok){current.status='cancelled';persist(current);return}
  break
 }
 const release=lease(id);
 try{
  const current=read(id);
  approved(current);
  if(current.revision!==r.revision)fail('任务已变化，请重新确认');
  // Keep the confirmed demo language with this task across wake and
  // recovery. Older records use the original Chinese output.
  if(rehearsal&&englishDemo)current.demoLocale='en';
  await run(current,view)
 }finally{release()}
}

type Wake=ReturnType<typeof wakePlan>&{base?:ReturnType<typeof snapshot>,accept:()=>void,uncertain:()=>void,rebuild?:true,evidence?:any[],permitted?:()=>boolean};
export function rebuildAttend(r:RecordJob,view:View,plan:Pick<Wake,'files'|'prompt'|'evidence'>){
 return run(r,view,{...plan,message:'',accept(){},uncertain(){},rebuild:true});
}
export async function resumeAttend(id:string,view:View,messageId:string,deliveryId?:string,expectedMessage?:string,permitted?:()=>boolean){
 const release=lease(id);
 let pending:string|undefined,received=false,requestMayHaveStarted=false;
 try{
  const r=read(id),head=messages(id)[0];
  if(!head||head.id!==messageId||head.delivery_id||view.controlled?.()||
     expectedMessage!==undefined&&head.message!==expectedMessage)fail('请核对待恢复的队首消息');
  const plan=await prepareWake(r,view.revision,head.message);
  if(view.controlled?.()||view.revision!==r.revision)fail('任务已变化，请重新核对');
  const claim=claimMessage(id,r.generation??0,r.event,deliveryId,false,permitted);
  if(!claim)fail('队列正在投递或需要人工核对');
  pending=claim.delivery_id;
  if(claim.id!==head.id||claim.message!==head.message)fail('队首已经变化，保留原消息');
  await run(r,view,{...plan,permitted,uncertain(){requestMayHaveStarted=true},accept(){
   received=true;settleMessage(id,claim.delivery_id,'accepted');pending=undefined
  }})
 }finally{
  try{if(pending)settleMessage(id,pending,received||requestMayHaveStarted?'uncertain':'rejected')}finally{release()}
 }
}

async function run(r:RecordJob,view?:View,wake?:Wake){
 const id=r.id,folder=dir(id);
 const marker=(name:string)=>path.join(folder,name);
 const marked=(name:string)=>fs.existsSync(marker(name));
 const take=(name:string)=>{
  try{fs.unlinkSync(marker(name));return true}
  catch(e:any){if(e.code==='ENOENT')return false;throw e}
 };
 const ctrl=new AbortController();
 const retries=new RetryControls(r,folder);
 const deadline:number|undefined=r.context?.deadline??(r.job.timeout?Date.now()+r.job.timeout*1000:undefined);
 // A task-level duration is a reminder. It must not kill either side
 // of a live PTY (including the systemd unit) during a request or tool.
 let remindedAt:number|undefined;
 let slept=false,idleSince=Date.now(),saveFailed=false,halted=false,dirtyInput=false,unreported=false;
 const initialWake=wake?structuredClone(r):undefined;
 let rebuilding=!!wake?.rebuild;
 r.context={...r.context,deadline,binding:bindingFingerprint(r),restorable:false,processControl:!rehearsal};
 const compactInput=new CompactInput();
 let settingsRetryAt=0;
 const keys=new KeyBuffer(),guard=new ExecutionGuard();
 const steps=new DynamicSteps();
 const journalCalls=new Map<string,string>();
 const internalExecutions=new Set<string>();
 const stopExecutions=new Set<string>();
 const evidence:any[]=[...(wake?.evidence??[])];
 let switching=false,stage='隔离环境初始化',box:Box|undefined;
 let review:Review|undefined;
 let reviewVersion=0;
 const permitQueue:any[]=[];
 let originalHead:ReturnType<typeof manualHead>;
 let permits:Permit[]=[];
 let current:Exchange|undefined,network:Promise<void>|undefined;
 const agents=!rehearsal&&r.compute?.agents.max_threads?new NativeAgents(r.compute.agents,r):undefined;
 let waitingRequest:Request|undefined,releaseTurn:(()=>void)|undefined,nextCheck=0;
 let revoked=false,checkError:unknown,manualInput=false;
 const paused=()=>marked('pause');
 const restricted=()=>activeIssue(r);
 const authorizeScope=()=>requireActive(r);
 let blocked:string|undefined;
 const controlled=()=>view?.controlled?.()??false;
 const check=setInterval(()=>{
  try{
   if(cancelled(id))ctrl.abort();
   else if(read(id).revision!==r.revision){revoked=true;ctrl.abort()}
   else{
    if(r.retry?.retry_id)retries.poll();
    const reminder=r.context?.deadline;
    if(reminder&&reminder!==remindedAt&&Date.now()>=reminder){
     remindedAt=reminder;
     note(r,'已达到本任务的时间提醒值，终端保持运行');
    }
    const conflict=restricted();
    if((!agents&&paused())||conflict){
     if(!current?.settled&&!current?.committed)current?.network?.abort();
     for(const x of agents?.children.values()??[])if(!x.settled&&!x.committed)x.network?.abort();
    }
    if(conflict!==blocked&&!saveFailed){
     blocked=conflict;
     note(r,conflict?'已暂停新请求和输入。'+conflict:'本次范围已符合当前授权，请核对后继续');
    }
   }
  }catch(e){if(!saveFailed){checkError=e;ctrl.abort()}}
 },350);
 const onKey=(b:Buffer)=>{
  authorizeScope();
  if(ctrl.signal.aborted||switching||compactInput.busy||current?.compact||paused()||saveFailed||halted||wake)fail('终端正在切换或已暂停');
  if(keys.length+b.length>65536)fail('终端输入缓冲已满，请稍后再试');
  if(!view&&!dirtyInput)originalHead=manualHead(id);
  keys.push(b);manualInput=true;dirtyInput=true;idleSince=Date.now()
 };
 const ttyKey=(b:Buffer)=>{
  try{onKey(b)}catch{process.stdout.write('\x07')}
 };
 const size=()=>({
  rows:Math.max(1,Math.min(500,Math.trunc(view?.rows||process.stdout.rows||32))),
  cols:Math.max(1,Math.min(800,Math.trunc(view?.cols||process.stdout.columns||100)))
 });
 let filter=new TerminalFilter(),recent='',sequence=0,saved=0,savedAt=0;
 let deviceReply='';
 const output=async(b:Buffer,grid=size(),replay=false)=>{
  const chunk=filter.push(b);if(!chunk.length)return;
  if(view){
   const reply=await view.write(chunk,grid,replay);
   if(replay)deviceReply='';
   else if(reply&&typeof reply==='string'&&deviceReply.length<512)deviceReply+=reply;
  }else process.stdout.write(chunk);
  recent=(recent+chunk.toString()).slice(-32768);sequence++
 };
 const screen=(force=false)=>{
  if(saved===sequence||(!force&&Date.now()-savedAt<5000))return;
  savedAt=Date.now();
  // Persist only plain, redacted display text. Never feed a recovered screen back as keys.
  const data=clean(safe(recent));
  saveTerminalSnapshot(id,{generation:r.generation??0,seq:sequence,data,...size()});
  saved=sequence
 };
 const signals=new ExecutionSignals(r);
 if(r.context?.terminal)delete r.context.terminal.pollTimeout;
 const state=()=>{
  r.context={...r.context,terminal:{...r.context?.terminal,
   executing:guard.executing||undefined,
   compactable:!rehearsal&&!!view?.lease&&r.status==='answered'&&!dirtyInput&&!switching&&!agents?.busy&&!current?.compact&&compactInput.available(r),
   controlled:controlled(),halted,dirty:dirtyInput,switching,uncertain:guard.uncertain,pending:guard.ids,retryable:!!current?.waiting}}
 };
 const interrupt=(reason:string)=>{
  r.status='interrupted';r.error=reason;state();note(r,reason)
 };
 // Keep polling the same PTY while the site is full. Do not acknowledge a
 // pending input or consume a retry marker until the next turn can start.
 const admitTurn=()=>{
  if(r.status==='running'||releaseTurn)return true;
  if(Date.now()<nextCheck)return false;
  releaseTurn=tryTurn(id);
  signals.queued=!releaseTurn;
  if(!releaseTurn){
   if(!nextCheck)note(r,'正在等待站点空位，已保留本次请求');
   nextCheck=Date.now()+250;
   return false;
  }
  nextCheck=0;
  return true;
 };
 try{
  checkExtensions(r);
  r.pid=process.pid;r.status='running';note(r,wake?'核对检查点后重建工作副本':rehearsal?'已确认，正在启动本地演练':'用户已确认，正在启动官方终端');
  const files=wake?.base??snapshot(r,{lazyLarge:true});
  const diskBytes=diskSize(wake?.files??files);
  const due=checkpointSchedule(!!diskBytes||!!wake&&!!diskSize(files));
  const freeze=async(captured?:Files)=>{
   try{
    if(!recoveryPolicy().save_copy)return;
    await freezeWork(r,files,()=>captured?Promise.resolve(captured):box!.collect('checkpoint'),evidence);
    if(r.context!.workPoint)persist(r);
   }catch{
    // A failed additional checkpoint must not destroy a usable live PTY.
    delete r.context!.workPoint;
    note(r,'暂未保存本次恢复副本，当前终端继续运行');
   }
  };
  box=new Box(0,ctrl.signal,diskBytes,r);
  const desired=allowedTools(r);
  let info=await box.info(desired.run!=='off');
  const plan=!rehearsal&&!wake&&desired.run==='allow'&&toolPlan(r.compute,info,files);
  if(plan){
   const guard=()=>{
    ctrl.signal.throwIfAborted();
    authorizeScope();
    if(allowedTools(r).run!=='allow')fail('当前任务已关闭自动执行');
   };
   note(r,'正在独立镜像中准备项目工具 · '+plan.packages.join('、'));
   const prepared=await prepareTools(plan,guard,undefined,message=>note(r,message)).catch(()=>undefined);
   guard();
   if(prepared){
    const original={...r.compute!,revision:info.image_revision};
    await box.close();
    let candidate:Box|undefined;
    try{
     guard();
     const attempt={...r,compute:{...original,...prepared},context:{...r.context}};
     candidate=new Box(0,ctrl.signal,diskBytes,attempt);
     const probe=await candidate.info(true);
     guard();
     if(!toolsPresent(plan.packages,probe)||!probe.packages_enabled||!probe.workspace_cli||
        !['codex','codex-code-mode-host'].every(tool=>probe.available.includes(tool)))fail('工具命令不完整');
     recordLaunch(attempt,probe,candidate.effective);
     box=candidate;
     info=probe;
     r.compute=attempt.compute;
    }catch{
     await candidate?.close();
     guard();
     r.compute=original;
     box=new Box(0,ctrl.signal,diskBytes,r);
     info=await box.info(true);
    }
    note(r,box===candidate?'项目工具镜像已就绪 · '+prepared.image:'新工具镜像启动或命令核验失败，已恢复原镜像');
   }else note(r,'包管理器尚未补齐，保留原镜像。可在工具镜像中核对软件源、磁盘与构建状态');
   if(r.compute?.image===plan.name)box.cachePackages(plan.dependencies,info.image_revision);
  }
  if(!rehearsal)recordLaunch(r,info,box.effective);
  let memoryPressure=false;
  if(!['codex','codex-code-mode-host'].every(k=>info.available.includes(k)))fail('请先修复官方 CLI 和执行组件');
  if(desired.run==='confirm'&&(info.command_isolation!==true||info.structured_commands!==1))
   fail('当前隔离环境缺少逐条命令确认组件，请更新沙箱');
  stage='站点鉴权与模型目录';
  signals.stage='network';
  authorizeScope();
  if(r.from&&!wake)transferPreview(r,files,true);
  const readyClient=async(signal:AbortSignal,check:()=>void,attempted=new Set<string>())=>{
   for(;;){
    check();
    try{
      const client=await connect(r.provider);
      check();
      if(r.from&&!wake)transferPreview(r,files,true);
      const manual=config.providers[r.provider]?.manual_model;
      const row=manual?{id:r.model,context:null,efforts:[] as string[]}:(await catalog(client,signal,(notice,attempt)=>{
       if(notice){r.retry=notice;note(r,'模型目录 · '+notice.reason)}
       else if(attempt&&!rehearsal){
        r.retry=undefined;
        r.meter.attempts=(r.meter.attempts??0)+1;
        if(attempt>1)r.meter.retries=(r.meter.retries??0)+1;
        note(r,'目录请求 · 尝试 '+attempt)
       }
       else if(r.retry){r.retry=undefined;persist(r)}
      },rehearsal?undefined:sample=>recordTiming(r,r.context?.autoRoute?
        {...sample,provider:r.provider,...(attempted.size&&sample.attempt===1?{switched:true}:{})}:sample),
        check,settings(r))).find(m=>m.id===r.model);
      check();
      if(!row)fail('指定模型不在目录中');
      if(manual)note(r,'按本机登记直接使用已确认的模型，未查询模型目录');
      if(Number.isSafeInteger(row.context)&&row.context&&row.context>0)
       r.context!.capacity=Math.min(row.context,r.context!.capacity??Infinity);
      return {client,row};
    }catch(e){
     check();
     if(wake||signal.aborted||paused()||!transientCatalog(e)||!advanceRoute(r,attempted))throw e;
    }
   }
  };
  let {client,row}=await readyClient(ctrl.signal,authorizeScope);
  stage='启动隔离终端';
  signals.stage='preparing';
  await box.stage(wake?.files??files,{r,base:files});
  if(r.from&&!wake)transferPreview(r,files,true);
  // A writable copy may predeclare the unstructured run method when
  // the ceiling and image support it. The relay and the per-call gate
  // independently check the current policy before allowing any command.
  const declaredAccess=(choice:typeof desired,report:typeof info)=>
   !rehearsal&&level(choice)==='write'&&maximum(r).run==='allow'&&report.command_isolation===true?'exec':level(choice);
  const nativeExec=(choice:typeof desired,report:typeof info)=>
   !rehearsal&&choice.run==='allow'&&choice.read_file&&choice.list_files&&choice.write_file&&
   report.command_isolation===true&&report.native_exec===1;
  const launch={continuous_retry:settings(r).retry_mode==='continuous',native_exec:nativeExec(desired,info),dynamic_steps:nativeExec(desired,info)&&dynamicExecution(r,desired),structured:desired.run==='confirm',tool_gate:!rehearsal,initial:!wake,model:r.model,effort:r.job.effort,cli:r.context?.configSnapshot?.cli,
   ...(rehearsal&&r.demoLocale==='en'?{englishDemo:true}:{}),
   agents:agents?.launch,native_skills:rehearsal?undefined:nativeTaskSkills(r,files),
   search:desired.web_search,access:declaredAccess(desired,info),confirmedPrompt:wake?.prompt??instructions(rehearsal?r:{...r,job:scopedJob(r.job,desired)},files)};
  if(!rehearsal){
   const old=inventory(r);
   r.context.toolRuntime={...toolInventory(info,launch.structured,!!view),workspaceSync:3,nativeExec:launch.native_exec,applied:toolPolicy(r).version,
    reload:old?.reload?.state==='preparing'?{...old.reload,state:'failed',message:'上次重载未确认，沿用当前授权'}:old?.reload};
  }
  const declarations=(methods:unknown)=>{
   const inv=inventory(r);
   if(!inv||!Array.isArray(methods))return;
   const names=availableFrom(methods);
   inv.dynamicSteps=launch.dynamic_steps&&methods.includes('relay_step');
   if(inv.ready&&JSON.stringify(names)===JSON.stringify(inv.declared))return;
   inv.ready=true;inv.declared=names;
   note(r,'box 已连接 · '+names.join('、'));
  };
  if(wake){
   const ready=()=>!ctrl.signal.aborted&&!paused()&&!controlled()&&!cancelled(id)&&!restricted()&&read(id).revision===r.revision&&
    (!wake?.permitted||wake.permitted());
   if(!ready())fail('恢复条件已变化，消息已保留在队列中');
   wake.uncertain();
   const next=await prepareSession(box,launch,size(),ready,Date.now,true);
   if(!ready())fail('重建时任务状态变化');
   const c=r.context!;
   declarations(next.methods);
   if(!wake.rebuild){
    c.stalls=0;delete c.recoveryId;
    recordInteractions(r,[{role:'user',content:wake.message}],[]);
   }
   c.userHistory=[];
   completeRollover(r,launch.confirmedPrompt);
   if(!wake.rebuild)c.stalls=0;
   c.lastHandoff={...c.lastHandoff,reason:wake.rebuild?'rebuild':'wake'};
   delete c.savedInterruption;delete c.recoveryCause;
   if(r.result&&!r.result.partial)r.previous={reply:r.reply??0,result:r.result};
   r.summary=undefined;r.result=undefined;r.error=undefined;
   agents?.reset(next.request);
   current={req:next.request,auxiliary:false,frames:new Frames()};
   state();note(r,wake.rebuild?'已核对原站恢复副本，待发消息留在队列':'已从检查点重建同站会话，收到队首消息');
   const accept=wake.accept;wake=undefined;accept();
   if(due(r))await freeze();
   await output(next.display,size(),true)
  }else if(!(await box.ask({op:'open',...launch})).opened)fail('终端启动失败');
  if(view)view.keys=onKey;
  else{process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',ttyKey)}
  let lastPreview=0,keyCapacity=65536,frameCapacity=32;
  let launchedRequest=!!current,restarted=false;
  if(view&&!rehearsal)view.canSteer=()=>r.status==='running'&&launchedRequest&&!dirtyInput&&!controlled()&&
   !ctrl.signal.aborted&&!saveFailed&&!halted&&!guard.conflicted&&!switching&&!review&&!compactInput.busy&&
   !current?.compact&&!current?.auxiliary&&!current?.waiting&&!r.retry&&!paused();
  let firstTransfer=!!r.from&&launch.initial;
  const allowed=()=>!ctrl.signal.aborted&&!paused()&&!controlled()&&!keys.length&&!cancelled(id)&&keyCapacity===65536&&!restricted();
  const replace=async(confirmedPrompt:string)=>{
   switching=true;
   try{
    const replacement={...launch,continuous_retry:settings(r).retry_mode==='continuous',initial:false,confirmedPrompt};
    const next=await prepareSession(box!,replacement,size(),allowed);
    if(!allowed()||read(id).revision!==r.revision){
     await box!.ask({op:'discard'});fail('交接条件变化，已保留原终端')
    }
    const unlock=view?.lease?.lockSwitch();
    try{
     if(!(await box!.ask({op:'switch'})).switched)fail('新终端切换未确认')
    }finally{unlock?.()}
    agents?.reset(next.request);
    current={req:next.request,auxiliary:false,frames:new Frames()};
    declarations(next.methods);
    launchedRequest=true;
    completeRollover(r,confirmedPrompt);state();note(r,'已切换同站新会话，保留原工作区和累计用量');
    filter=new TerminalFilter();recent='';await output(next.display,size(),true)
   }finally{switching=false}
  };
  const dispatch=(x:Exchange)=>{
   if(agents&&!agents.admit(x)){
    x.network=undefined;x.settled=false;
    return;
   }
   const abort=new AbortController();
   const signal=AbortSignal.any([ctrl.signal,abort.signal]);
   x.network=abort;x.waiting=false;x.settled=false;x.error=undefined;
   const observation=signals.request();
   state();
   const live=(received=false)=>{
    // Stop the current attempt only. Keep the PTY, checkpoint, queue and
    // logical request so an explicit retry can continue after reapproval.
    if((paused()&&(!agents||!received))||restricted())abort.abort();
    const owned=x.agent?agents?.children.get(x.req.exchange_id!)===x:x===current;
    if(signal.aborted||!owned||cancelled(id)||read(id).revision!==r.revision)fail('请求已失效')
   };
   const titles=()=>Number((r.meter as {titles?:number}).titles??0);
   const priorTitles=titles();
   const retryControl=retries.exchange();
   const send=()=>interactiveRelay(r,client,signal,{
    ...retryControl,
    signalPhase:observation.signal,
    agent:x.agent,
    tools:rehearsal?undefined:()=>({...liveTools(r),cancellable:guard.cancellableFor(x.owner??''),agents:agents?.policy(x)}),
    inventory(mode,entries){const inv=inventory(r);if(inv){inv.adapter=mode;inv.code_entries=entries}},
    logicalRequest:x.logicalRequest??={},
    beforeCommit:()=>live(true),
    authorize(){
     if(r.retry?.retry_id)retries.poll();
     live();
     // Validate before each initial network attempt, never discard an
     // already received answer merely because its preview timed out.
     if(firstTransfer)transferPreview(r,files,true);
    },
    preview(s:string){
     if(signal.aborted||x!==current||x.auxiliary)return;
     r.preview_text=s?clean(s).slice(-32000):undefined;
     if(!s||Date.now()-lastPreview>=250){lastPreview=Date.now();persistPreview(r)}
    },
    onStuck(found){
     if(found.level!=='pause'||x.agent||paused()||cancelled(id))return false;
     const marker=path.join(dir(id),'pause');
     try{if(!fs.existsSync(marker))fs.writeFileSync(marker,'',{flag:'wx',mode:0o600})}catch{}
     state();persist(r);
     abort.abort();
     return true;
    },
    committed(input:any[],out:any[],checks:Permit[]=[],denials=[]){
     live(true);
     if(x.auxiliary||x.committed)fail('无效的重复提交');
     if(x.compact){
      x.committed=true;
      if(!x.agent)persist(r,undefined,[{kind:'recovery',data:r.context?.nativeCompact}]);
      return
     }
     firstTransfer=false;
     guard.commit(out,checks,x.owner);x.committed=true;
     steps.commit(out);
     for(const item of out){
      if(item?.type!=='function_call'||!['wait','functions.wait'].includes(item.name))continue;
      try{
       const args=JSON.parse(item.arguments);
       if(args.terminate===true&&typeof args.cell_id==='string')
        for(const id of guard.terminateCell(args.cell_id,x.owner))stopExecutions.add(id);
      }catch{/* The protocol validator handles malformed wait arguments. */}
     }
     // A yielded cell can still reach its next already-authorized operation.
     steps.retain(id=>!guard.stoppingCall(id));
     permits=permits.filter(p=>guard.keep(p)).concat(checks);
     retireWork(r);
     if(!x.agent){recordInteractions(r,[],out);r.preview_text=undefined}
     else if(!out.some(it=>it.type==='function_call'||it.type==='custom_tool_call'))x.agent.status='done';
     if(denials.length){
      r.context!.lastToolDenial=denials.at(-1);
      note(r,'工具调用未执行，已向原会话返回失败原因 · '+denials.length);
     }
     state();persist(r,undefined,denials.map(data=>({kind:'approval' as const,data})))
    }
   });
   x.task=(async()=>{
    try{
     const attempted=new Set<string>();
     for(;;){
      live();
      try{
       const res=await send()(x.req,s=>x.frames.emit(s));
       if(signal.aborted||!x.agent&&x!==current)fail('请求已过期');
       if(res.code===200&&!x.auxiliary&&!x.committed&&(x.agent||priorTitles===titles()))fail('未收到完整响应提交确认');
       x.frames.finish(res.code,res.data);
       break;
      }catch(e){
       if(!(e instanceof StreamInterrupted)||!e.canFailover||x.committed||x.auxiliary||x.compact||x.agent||agents?.busy||
          guard.uncertain||signal.aborted||controlled()||rebuilding||!r.context?.autoRoute)throw e;
       live();
       if(!advanceRoute(r,attempted))throw e;
       x.frames.discardAttempt();
       ({client,row}=await readyClient(signal,live,attempted));
      }
     }
    }catch(e){x.error=e??new Error()}
    finally{observation.finish();x.settled=true;agents?.release(x)}
   })();
   if(!x.agent)network=x.task;
  };
  const reload=async(request:{operation:string,generation:number},version:number)=>{
   const inv=inventory(r)!;
  const valid=()=>!current&&!agents?.busy&&!dirtyInput&&!guard.uncertain&&!saveFailed&&!review&&!permitQueue.length&&!inv.running&&
    (r.status==='answered'||r.context?.awaitingInput)&&!compactInput.busy&&allowed()&&canRollover(r)&&
    (r.generation??0)===request.generation&&toolPolicy(r).version===version&&
    toolPolicy(r).reload?.operation===request.operation&&read(id).revision===r.revision&&!messages(id).some(m=>m.delivery_id);
   const result=inv.reload={operation:request.operation,state:'preparing'} as NonNullable<typeof inv.reload>;
   let candidate:Box|undefined;
   switching=true;
   try{
    if(!valid())fail('状态变化，请等待答复或释放控制权后再重载');
    state();note(r,'正在核对原任务副本和执行回执，尚未切换');
    screen(true);
    const copies=await box!.collect();
    if(copies.excluded)fail('有未回收文件，已保留原终端');
    if(!valid())fail('任务已变化，保留原终端');
    await freezeWork(r,files,async()=>copies,evidence,true);
    if(!r.context?.workPoint)fail('未生成可恢复的工作副本');
    persist(r);checkpointJob(id,undefined,request.operation);
    const target=allowedTools(r);
    const confirmedPrompt=handoffText({...r,job:scopedJob(r.job,target)},5000)+'\n'+describeTools(target,undefined,false,dynamicExecution(r,target))+
     '\n用户已确认重载本任务。保留原进度，不重放任何已完成操作。'+
     (r.context.awaitingInput?'仅继续尚未执行的步骤。':'只确认接续，等待用户下一条指令。');
    const fresh={...launch,continuous_retry:settings(r).retry_mode==='continuous',initial:false,structured:target.run==='confirm',search:target.web_search,access:level(target),confirmedPrompt};
    candidate=new Box(0,ctrl.signal,diskSize(copies),r);
    const report=await candidate.info(target.run!=='off');
    fresh.access=declaredAccess(target,report);
    fresh.native_exec=nativeExec(target,report);
    fresh.dynamic_steps=fresh.native_exec&&dynamicExecution(r,target);
    if(!['codex','codex-code-mode-host'].every(n=>report.available.includes(n))||fresh.structured&&report.structured_commands!==1)
     fail('新镜像缺少必需的执行组件');
    await candidate.stage(copies,{r,base:files});
    matchWorkspace(copies,await candidate.collect());
    const ready=await prepareSession(candidate,fresh,size(),valid,Date.now,true);
    const declared=availableFrom(ready.methods);
    if(!valid()||activeNames(target,declared).some(k=>isBox(k)&&!declared.includes(k)))fail('新会话工具未就绪或权限已变化');
    const unlock=view?.lease?.lockSwitch();
    try{
     const next=structuredClone(r);
     if(!rehearsal)recordLaunch(next,report,candidate.effective);
     completeRollover(next,confirmedPrompt);
     next.context!.lastHandoff.reason='tools';
     next.context!.toolRuntime={...toolInventory(report,fresh.structured,!!view),workspaceSync:3,nativeExec:fresh.native_exec,declared,ready:true,
      dynamicSteps:fresh.dynamic_steps&&!!ready.methods?.includes('relay_step'),applied:version,reload:{operation:request.operation,state:'applied'}};
     next.context!.terminal={...next.context!.terminal,switching:false};
     delete next.context!.awaitingInput;delete next.context!.permissionNotice;
     if(next.result)next.previous={reply:next.reply??0,result:next.result};
     next.summary=undefined;next.result=undefined;next.error=undefined;next.status='running';
     next.context!.restorable=false;
     retireWork(next);
     if(!valid())fail('任务状态变化，取消重载');
     const cursor=read(id).event;
     if(!valid())fail('任务状态变化，取消重载');
     persist(next,cursor,[{kind:'recovery',data:{action:'tools',version,generation:next.generation}}]);
     const prior=box!;box=candidate;candidate=undefined;
     Object.assign(r,next);Object.assign(launch,fresh);
     agents?.reset(ready.request);
     r.context!.agents=agents?.report;
     current={req:ready.request,auxiliary:false,frames:new Frames()};
     permits=[];keyCapacity=65536;frameCapacity=32;launchedRequest=true;
     filter=new TerminalFilter();recent='';await output(ready.display,size(),true);
     await prior.close();
    }finally{unlock?.()}
   }catch(e){
    if(inventory(r)!==inv)throw e;
    result.state='failed';result.message=reason(e);
   }finally{
    switching=false;
    await candidate?.close();
    state();note(r,result.state==='failed'?'重载未完成，保留原终端和现有授权 · '+result.message:'原任务已重载，继续使用已核对的副本');
   }
  };
  const commandRefresh=new CommandRefresh();
  const blockedSync=()=>agents?.busy||guard.uncertain||review||permitQueue.length||saveFailed||
   switching||holdSync()||ctrl.signal.aborted;
  let nextSync=0;
  const syncInputs=async(force=false)=>{
   if(!r.context?.workspaceVersion||!force&&Date.now()<nextSync||blockedSync())return;
   nextSync=Date.now()+500;
   try{
    const scan=!evidenceGap&&!dirtyInput&&!controlled()&&commandRefresh.flush(r,Date.now(),force);
    if(scan){
     await scan;
     if(blockedSync()||dirtyInput||controlled())return;
    }
    await applyWorkspaceSync(r,files,box!);
     if(scan){
      const ready=()=>!blockedSync()&&!dirtyInput&&!controlled()&&!evidenceGap&&!guard.conflicted&&commandRefresh.clearToWrite(r);
      let captured:Files|undefined;
      await collectAfterCommand(r,files,async()=>captured=await box!.collect('checkpoint'),ready);
      return captured;
     }
   }
   catch{/* a local sync failure must not end the current session */}
  };
  const holdSync=()=>paused()||cancelled(id)||!!restricted();
  let lastReviewCheck=0;
  let waitingPause=false,stagedResult:RecordJob['result'];
  let evidenceGap=false;
  const recordGap=()=>{
   if(!evidenceGap)note(r,'有工具缺少完整执行回执，保留原终端继续，操作不会自动重放');
   evidenceGap=true;
  };
  const exportTurn=async(partial:boolean)=>{
   const n=(r.reply||0)+1;
   const prior=r.context?.localPoint;
   try{
    const out=stagedResult??(access(r.job)?await saveTurn(r,files,await box!.collect(),evidence,n):{});
    stagedResult=out;
    r.result={...out,answer:r.summary||'任务中断，工作副本待核对',partial,
     evidence:evidence.slice(-15),verified_exit_zero:!partial&&!evidenceGap&&evidence.some(x=>x.tool==='run'&&x.state==='finished'&&x.code===0&&!x.interrupted&&x.timeout===false&&!!x.result_sha256)};
    if(!partial){
     r.reply=n;r.status='answered';r.error=undefined;idleSince=Date.now();
     r.context={...r.context,restorable:!out.excluded}
     delete r.context.localPoint;
     delete r.context.recoveryAttempts;
     rebuilding=false;
     if(!evidenceGap)finishCollection(r,files);
     await deliveryNote(r);
    }
    state();
    note(r,out.excluded?'已回收可用文件，另有文件未回收。请核对后再结束。':partial?'已保存中断副本，尚未验收':'已收到答复，文件和执行证据待验收');
    if(!partial)commandRefresh.finishTurn();
    evidence.length=0;evidenceGap=false;saveFailed=false;stagedResult=undefined
   }catch(e){
    if(prior)r.context!.localPoint=prior;
    if(!partial&&r.reply===n)r.reply=n-1;
    r.context={...r.context,restorable:false};
    saveFailed=true;
    r.result={answer:r.summary,partial:true,export_error:reason(e),verified_exit_zero:false};
    try{interrupt('成果保存失败，保留工作区待核对')}catch{unreported=true}
   }
  };
  // A broken bridge is different from a failed tool. Only enter this
  // branch after the PTY has exited or its transport has been lost.
  const lostTerminal=async()=>{
   current?.network?.abort();
   await agents?.close();
   await network;
   halted=true;current=undefined;
   r.status='interrupted';r.error='终端通信中断，已保留可用的工作副本和执行记录';
   if(!saveFailed)await exportTurn(true)
  };
  // Close just this HTTP exchange. Keep the PTY responsive, retain a real
  // partial answer separately, and never count the notice as model output.
  const returnToPrompt=(x:Exchange,detail:string,partial?:string)=>{
   x.waiting=false;x.settled=true;
   const message=clean(safe(detail)).slice(0,400);
   const received=partial?clean(safe(partial)).slice(-32000):'';
   x.frames.notice(r.model,message+'。可以在原任务继续输入。'+
    (received?'\n\n上游已返回的部分内容\n'+received:''),'Relay 提示');
   if(x.agent){x.agent.status='failed';return}
   if(received)r.partial_text=received;
   r.preview_text=undefined;
   r.context!.awaitingInput=true;
   r.error=message;
   // The base lease is still in use while a child is working.
   if(!agents?.busy)r.status='interrupted';
   state();note(r,message+' · 终端可继续输入');
  };
  // Stop the network before deciding whether a copy is complete. A final
  // answer is already durable work and must never become a new model turn.
  const disconnected=async(stop:boolean)=>{
   const retry=r.retry;
   current?.network?.abort();await agents?.close();await network;
   if(stop)await box!.ask({op:'halt'});
   const finished=current?.committed&&r.summary&&!current.auxiliary&&!current.compact;
   current=undefined;
   if(finished&&!guard.uncertain&&r.status==='running')await exportTurn(false);
   if(r.status==='answered'&&r.result?.answer&&!r.result.partial&&!dirtyInput&&!saveFailed){
    note(r,'终端已离线，保留答复，收到新消息时再连接');
    return true;
   }
   halted=true;
   if(saveFailed)return false;
   // The aborted transport drops its transient UI notice as it unwinds.
   // Carry the remaining provider cooldown into the recovery scheduler.
   if(retry&&retry.nextAt>Date.now())r.retry=retry;
   const safe=!dirtyInput&&!controlled()&&!review&&!permitQueue.length&&!switching&&!guard.uncertain&&
    !compactInput.busy&&!r.context?.approval&&!r.context?.awaitingInput&&!r.limit&&!r.result?.partial;
   r.context!.recoveryCause=safe?'disconnected':'review';
   if(safe&&!r.context?.workPoint&&!access(r.job))await freeze();
   interrupt('终端已断线，正在保存副本');
   if(!r.result?.partial)await exportTurn(true);
   if(safe&&!saveFailed&&!r.result?.excluded)
    r.context!.savedInterruption=r.result?.manifest_sha256??r.context?.workPoint?.sha256;
   return false;
  };
  while(!ctrl.signal.aborted){
   stage='终端通信';
   signals.stage='waiting';
   if(unreported){
    try{persist(r);unreported=false}catch{
     await new Promise(resolve=>setTimeout(resolve,1000));continue
    }
   }
   if(halted){
    // A stopped PTY has nothing left to wait for. Release it as soon as
    // its output is durable, so the offline review is immediately available.
    if(!saveFailed&&r.result?.partial&&!r.result?.excluded){take('finish');break}
    if(take('finish')){
     if(saveFailed)await exportTurn(guard.uncertain||!r.summary);
     if(!saveFailed)break
    }
    await new Promise(resolve=>setTimeout(resolve,350));continue
   }
   if(controlled()!==!!r.context?.terminal?.controlled){
    state();idleSince=Date.now();persist(r)
   }
   const hold=paused();
   // A native child may already be replying to an official wait_agent.
   // Park completed responses locally until resume instead of replaying
   // or aborting an entire fork tree. No new network attempt may begin.
   if(hold&&!agents&&!current?.settled)current?.network?.abort();
   if(agents)for(const x of agents.children.values()){
    if(!x.error)continue;
    const error=x.error;x.error=undefined;
    if(!x.network?.signal.aborted&&!x.compact&&x.agent)
     returnToPrompt(x,reason(error),error instanceof StreamInterrupted?error.partial:undefined);
    else{
     x.frames.discardAttempt();x.frames.finish(400,'');
     if(x.agent)x.agent.status=x.network?.signal.aborted?'cancelled':'failed';
    }
    note(r,(x.owner??'子代理')+' · '+(x.network?.signal.aborted?'已停止请求':reason(error)));
   }
   if(!rehearsal&&inventory(r)){
    const policy=toolPolicy(r),inv=inventory(r)!;
    if(inv.applied!==policy.version){
     inv.applied=policy.version;
     if(!view)process.stdout.write('\r\n[Relay] 工具授权 v'+policy.version+' · '+(activeNames(liveTools(r,policy).available).join('、')||'仅文字')+'\r\n');
     note(r,'已核对工具授权 v'+policy.version+'，新调用按当前权限执行');
    }
    if(policy.reload&&policy.reload.operation!==inv.reload?.operation){
     if(current?.settled&&!current.waiting&&!current.error){/* flush the local notice first */}
     else {await reload(policy.reload,policy.version);continue}
    }
   }
   if(hold!==waitingPause){
    waitingPause=hold;
    if(!hold&&r.context?.stuck){delete r.context.stuck;persist(r)}
    note(r,hold?'已暂停新请求与输入':'已解除暂停');
   }
   if(marked('retry')){
    if(current?.waiting&&!hold&&!controlled()&&!guard.uncertain&&!restricted()){
     if(admitTurn()&&take('retry')){
      current.waiting=false;r.status='running';r.error=undefined;
      state();note(r,'按要求在原会话重试网络请求');releaseTurn=undefined;dispatch(current)
     }
    }else if(take('retry'))note(r,'没有可安全重试的请求或终端已接管')
   }
   if(current?.settled&&current.error&&!current.waiting){
    const x=current,e=x.error;x.error=undefined;x.frames.discardAttempt();
    if(x.compact){
     r.context!.nativeCompact={boundary:boundary(r),state:'failed'};
     note(r,'原生压缩未完成，保留原答复与现场 · '+reason(e));
    }else if(!x.auxiliary&&e instanceof CapabilityDenied&&!guard.uncertain&&!x.committed){
     const tools=liveTools(r);
     const decision=deniedOperation(r.job,e,tools.available,tools.version);
     r.preview_text=undefined;
     r.context={...r.context,permissionNotice:{...decision,replanned:false},lastToolDenial:decision,awaitingInput:true};
     r.activity=[...r.activity.slice(-11),'已跳过未获准的操作，可以继续输入'];
     if(!agents?.busy)r.status='interrupted';
     r.error=undefined;state();
     persist(r,undefined,[{kind:'approval',data:r.context.permissionNotice}]);
     x.frames.notice(r.model,decision.message+'。'+decision.alternative+' 可以继续输入。');
     continue
    }else if(x.auxiliary)note(r,'会话标题未生成，主任务结果不受影响');
    else if(!x.committed&&!x.network?.signal.aborted&&!hold&&!restricted()){
     if(e instanceof ProviderLimit&&e.kind==='quota'&&!guard.uncertain&&!agents?.busy){
      await checkpoint(r,e,box,files,evidence);
      saveFailed=!!access(r.job)&&!r.result?.partial;
     }
     const partial=(e instanceof StreamInterrupted&&e.partial)||r.partial_text||r.preview_text;
     returnToPrompt(x,reason(e),partial);
     continue
    }else if(!x.committed&&!guard.uncertain&&(x.network?.signal.aborted||hold||restricted())){
     // Stuck soft-pause returns the terminal cleanly to prompt and keeps
     // `current` until its local notice frame flushes back to the CLI.
     if(!restricted()&&r.context?.stuck?.level==='pause'){
      const hint=r.context.stuck.hint;
      if(!r.context?.workPoint&&!ctrl.signal.aborted)await freeze();
      if(!hold)delete r.context.stuck;
      returnToPrompt(x,hint);
      continue
     }
     // Honour an explicit pause or revoked grant. A recovered connection or
     // ordinary tool error never waits for a manual retry marker.
     x.waiting=true;
     if(!r.context?.workPoint&&!ctrl.signal.aborted&&!restricted())await freeze();
     interrupt(restricted()?'已暂停请求。'+restricted():'请求已中止，解除暂停后可手动重试');
     continue
    }else{
     returnToPrompt(x,reason(e),r.preview_text);
     continue
    }
    x.frames.finish(400,'')
   }
   if(current?.waiting&&(keys.length||controlled())&&!restricted()&&!hold)
    returnToPrompt(current,'原会话已交还人工控制');
   if(!hold&&current&&!current.network&&!current.settled)dispatch(current);
   if(!hold&&agents)for(const x of agents.children.values()){
    if(!x.network&&!x.settled){
     if(r.status==='running')dispatch(x);
     else{
      agents.cancel(x);x.settled=true;x.frames.finish(400,'');
     }
    }
   }
   if(!waitingRequest&&!agents?.busy&&!compactInput.busy&&marked('finish')&&['answered','interrupted'].includes(r.status)&&(!current||current.waiting)&&!keys.length&&keyCapacity===65536){
    take('finish');
    if(guard.uncertain||dirtyInput||messages(id).length)note(r,'有未核实执行、输入或队列消息，已保留终端');
    else{
     if(saveFailed||evidence.length&&!r.result?.partial)await exportTurn(!r.summary);
     if(!saveFailed)break
    }
   }
   let command='';
   if(compactInput.busy){
    command=compactInput.tick(!hold&&!restricted()&&!ctrl.signal.aborted);
    if(!compactInput.busy)note(r,'未收到原生压缩请求，保留原历史');
   }else if(!current&&!waitingRequest&&!agents?.busy&&r.status==='answered'&&view?.lease&&!rehearsal){
    const requested=marked('compact')&&take('compact');
    if((requested||Date.now()-idleSince>=1500&&compactInput.available(r)&&shouldRollover(r))&&
       !dirtyInput&&!saveFailed&&!guard.uncertain&&!marked('finish')&&allowed()&&canRollover(r)&&
       compactInput.available(r)&&!messages(id).length){
     command=compactInput.start(r,view.lease);
     state();note(r,(requested?'手动':'自动')+'请求 Codex /compact，保留当前答复');
    }else if(requested)note(r,'终端已变化或有待处理消息，本次未发送压缩请求')
   }
   const decisions:{execution_id:string,allow:boolean}[]=[];
   let approvalExpired=false;
   if(review){
    const scope=liveTools(r);
    approvalExpired=!!review.expires&&Date.now()>=review.expires;
    const denied=approvalExpired||hold||!!restricted()||ctrl.signal.aborted||cancelled(id)||scope.available.run!=='confirm'||scope.version!==reviewVersion;
    let answer:boolean|undefined;
    if(denied)answer=false;
    else if(review.decision!=='prompt')answer=review.decision==='allow';
    else if(Date.now()-lastReviewCheck>=250){
     lastReviewCheck=Date.now();
     const approved=choice(id,review);
     answer=approved?.allow;
     if(approved?.allow&&approved.prefix_length){
      r.context!.commandRules=rememberPrefix(r.context?.commandRules,review,approved.prefix_length);
      r.activity=[...r.activity.slice(-11),'已在本单 .rules 中保存本人核对的命令前缀'];
     }
    }
    if(answer!==undefined){
     const {execution_id,digest,decision,matched,failed}=review;
     delete r.context!.approval;
     r.activity=[...r.activity.slice(-11),answer?'本条命令通过检查，等待执行回执':
      approvalExpired?'等待人工审批超时，未执行本条命令':denied?'权限变化，未运行待确认命令':failed?'规则检查失败，本条命令未运行':'本条命令未获准，继续其他步骤'];
     persist(r,undefined,[{kind:'approval',data:{action:'command',execution_id,digest,decision,matched,failed,allow:answer}}]);
     decisions.push({execution_id,allow:answer&&!cancelled(id)&&!paused()&&!restricted()&&!ctrl.signal.aborted&&toolPolicy(r).version===reviewVersion});
     review=undefined;
    }
   }
   const flushLocal=!!current&&current.settled&&!current.waiting&&!current.error&&!current.committed&&r.context?.awaitingInput===true;
   const batch=(hold&&!flushLocal)||!current?[]:agents?agents.frames(current):current.frames.take(frameCapacity);
   const ended=batch.at(-1)?.end;
   const completed:string[]=[];
   if(!hold&&agents)for(const [key,x] of agents.children){
    const frames=agents.frames(x);
    if(frames.at(-1)?.end)completed.push(key);
    batch.push(...frames);
   }
   let event;
   const extra:Record<string,unknown>=approvalExpired?{approval_timeout:true}:{};
   const permitAnswers:any[]=[];
   for(const request of permitQueue.splice(0,64)){
    if(request.method==='relay_step'){
     const decision=steps.decide(request.request,liveTools(r),
      !hold&&!paused()&&!cancelled(id)&&!ctrl.signal.aborted&&!restricted()&&!guard.conflicted&&read(id).revision===r.revision);
     permitAnswers.push({execution_id:request.execution_id,allow:decision.allow,step_reply:decision.reply});
     if(decision.permit)permits.push(decision.permit);
     if(decision.callId&&decision.preview)persist(r,undefined,[{kind:'execution',linkedCall:decision.callId,
      data:{state:'resolved',preview:decision.preview}}]);
     continue
    }
    const {method,execution_id}=request;
    const latest=liveTools(r);
    const expected=takePermit(permits,request);
    const allow=!!expected&&!hold&&!guard.conflicted&&!guard.stoppingCall(expected.callId)&&expected.version===latest.version&&
     isBox(method)&&activeNames(latest.available,latest.declared).includes(method)&&
     !paused()&&!cancelled(id)&&!ctrl.signal.aborted&&!restricted()&&read(id).revision===r.revision;
    permitAnswers.push({execution_id,allow});
    if(allow&&expected){
     guard.grant(execution_id,expected);
     if(expected.internal)internalExecutions.add(execution_id);
     else if(expected.callId)journalCalls.set(execution_id,expected.callId);
    }
    if(!allow){
     const e=new CapabilityDenied(isBox(method)?method:'unavailable',expected?'changed':'format','executor',method,'tools/call');
     r.context!.lastToolDenial=deniedOperation(r.job,e,latest.available,latest.version);
     note(r,e.message);
    }
   }
   if(permitAnswers.length)extra.permits=permitAnswers;
   const running=inventory(r)?.running;
   const stop=toolPolicy(r).stop;
   if(stop&&running===stop)stopExecutions.add(stop);
   const stops=[...stopExecutions].slice(0,64);
   if(stops.length){extra.interrupts=stops;for(const id of stops)stopExecutions.delete(id)}
   const grid=size();
   // CPR is terminal protocol traffic. It must work without an observer and
   // must never count as a user edit or be replayed after a session switch.
   const report=deviceReply&&deviceReply.length<=keyCapacity&&!command?deviceReply:'';
   if(report)deviceReply='';
   const input=report?Buffer.from(report).toString('base64'):command||(hold||keys.length&&restricted()?'':keys.take(keyCapacity));
   try{
    event=await box.ask({op:'poll',...extra,...(decisions.length?{decisions}:{}),...grid,keys:input,frames:batch},signals.poll);
    signals.poll('data');
   }
   catch(e){
    if(e instanceof BridgeError&&e.code==='rpc_timeout'){
     (r.context!.terminal??={}).pollTimeout={at:signals.snapshot().signal_at};
    }
    if(!saveFailed){
     if(!(e instanceof BridgeError)||e.code==='offline'||e.code==='sandbox_oom')throw e;
     // No new poll ID may replay keys or decisions whose receipt was lost.
     if(guard.uncertain){await lostTerminal();continue}
     current?.network?.abort();await agents?.close();await network;
     r.context!.recoveryCause='review';
     interrupt('终端通信未确认，已停止发送新输入，保留副本待核对 · '+reason(e));
     await exportTurn(true);
    }
    halted=true;continue
   }
   if(agents){
    const cancelledIds=agents.update(event);
    for(const key of completed)agents.children.delete(key);
    for(const key of cancelledIds){
     const x=agents.children.get(key);
     if(x){
      agents.cancel(x);await x.task;agents.children.delete(key);
      if(x.committed&&guard.uncertain)guard.unknown();
      note(r,(x.owner??'子代理')+' · 当前请求已取消');
     }
     if(waitingRequest?.exchange_id===key)waitingRequest=undefined;
     if(event.request?.exchange_id===key)event.request=undefined;
     if(current?.req.exchange_id===key){
      agents.cancel(current);
      event.disconnected=true;
     }
    }
    if(agents.changed()&&!saveFailed&&!ctrl.signal.aborted)persist(r);
   }
   if(ended){
    current=undefined;
    releaseTurn?.();releaseTurn=undefined;
   }
   if(event.resources&&!rehearsal)memoryPressure=sampleResources(r,event.resources);
   keyCapacity=event.keyCapacity??65536;frameCapacity=event.frameCapacity??32;
   if(event.terminal)await output(Buffer.from(event.terminal,'base64'),grid);
   declarations(event.box_methods);
   for(const execution of event.undelivered??[]){
    guard.undelivered(execution);
    internalExecutions.delete(execution);journalCalls.delete(execution);
   }
   for(const e of event.events??[]){
    if(e.tool==='journal'){
     if(e.uncertain)guard.unknown();
     note(r,e.uncertain?'部分工具日志不可读，请先核对执行状态':'已有工具等待审批，未执行并发请求');
     continue
    }
    if(e.tool==='tool_permit'&&e.state==='requested'){
     permitQueue.push(e);continue
    }
    if(e.tool==='command_policy'&&e.state==='requested'){
     if(review){note(r,'已有命令等待核对，未批准并发操作');continue}
     const policy=toolPolicy(r);
     reviewVersion=policy.version;
     review=await inspectCommand(r,box,e,reviewVersion);
     if(review.decision==='prompt'){
      review.expires=Date.now()+(policy.review_seconds??300)*1000;
      r.context!.approval=review;
      state();note(r,'有一条隔离命令等待你在工作台核对');
     }
     continue
    }
    if(!guard.event(e))continue;
    const inv=inventory(r);
    if(inv&&e.tool==='run')inv.running=guard.runningCommand;
    if(internalExecutions.has(e.execution_id)){
     if(e.state!=='started')internalExecutions.delete(e.execution_id);
     state();
     continue;
    }
    const row=evidenceRow(e);
    if(!guard.conflicted)commandRefresh.observe(row);
    if(!guard.conflicted&&row.state==='finished')toolTime(r,row.duration_ms);
    evidence.push(row);if(evidence.length>2048)evidence.shift();
    state();
    r.activity=[...r.activity.slice(-11),[row.tool,row.state,row.code==null?'':'exit='+row.code].join(' ')];
    const linkedCall=guard.conflicted?undefined:journalCalls.get(row.execution_id);
    if(row.state!=='started')journalCalls.delete(row.execution_id);
    persist(r,undefined,[{kind:'execution',data:row,linkedCall}])
   }
   if(ctrl.signal.aborted)break;
   if(event.disconnected&&saveFailed){halted=true;continue}
   if(event.disconnected||event.finished){
    if(guard.uncertain){await lostTerminal();continue}
    if(event.disconnected){
     if(await disconnected(true))break;
     continue
    }
   }
   try{screen()}catch{
    // A transient screen write failure must not tear down a live terminal.
    savedAt=Date.now()
   }
   if(agents&&event.request&&!event.finished){
    const request:Request=event.request,body=payload(request);
    const compact=!!nativeRequest(body),title=!compact&&titleRequest(body);
    const child=agents.identify(request,title);
    if(child){
     const x=agents.child(request,child,compact);
     event.request=undefined;
     if(!Array.isArray(body.input)||saveFailed)fail('子任务请求无效或成果尚未保存');
     const results=guard.reconcile(body.input,x.owner,recordGap);
     steps.retain(id=>guard.outstanding(id));
     permits=permits.filter(p=>guard.keep(p));
     // No child request may consume keyboard input, message receipts, parent
     // history, retry state, or the final answer. The usage ledger is shared.
     state();
     persist(r,undefined,results.map(item=>({kind:'execution' as const,
      data:{agent:child.name,call_id:item.call_id,output:item.output}})));
    }else if(title&&(current||waitingRequest)){
     // A background title must not steal the active parent exchange.
     const x:Exchange={req:request,auxiliary:true,settled:true,frames:new Frames()};
     x.frames.finish(400,'');agents.children.set(request.exchange_id!,x);event.request=undefined;
    }
   }
   if(!current&&!agents?.busy&&r.summary&&r.status==='running'&&!permitQueue.length&&!review&&guard.finishIdleCells()){
    // A terminal answer ends the batch. Revoke any unused gates before
    // exporting. A later CLI wait may still read its own cell output.
     permits=[];steps.retain(()=>false);state();
    note(r,'命令已结束，部分工具输出尚未由模型取回');
   }
   if(!current&&!agents?.busy&&r.summary&&r.status==='running'&&!guard.uncertain){
    stage='成果回收';
    signals.stage='collecting';
    await exportTurn(false)
   }
   if(guard.conflicted)recordGap();
   if(!current&&!agents?.busy&&r.status==='running'&&r.context?.awaitingInput){
    r.status='interrupted';state();persist(r);
   }
   if(event.finished){
    // Only an unstarted CLI can safely reuse the original confirmed prompt.
    if(event.code!==0&&!launchedRequest&&!restarted&&!manualInput&&!current&&!guard.uncertain&&
      !evidence.length&&allowed()&&canRollover(r)&&automaticRecovery(recoveryPolicy())){
     restarted=true;
     note(r,'CLI 首次请求前异常退出，仅尝试一次同副本重启');
     await replace(launch.confirmedPrompt);
     continue
    }
    if(event.code!==0||current||agents?.busy){
     if(await disconnected(false))break;
     continue;
    }
    if(!guard.uncertain&&!saveFailed&&evidence.length&&!r.result?.partial)await exportTurn(true);
    if(saveFailed){halted=true;continue}
    break
   }
   const change=!rehearsal&&!current&&!agents?.busy&&!waitingRequest&&inventory(r)?.protocol===1&&
    !guard.uncertain&&!saveFailed&&!review&&!permitQueue.length&&!r.retry&&Date.now()>=settingsRetryAt?requestedSettings(r):undefined;
   if(change){
    try{applyLiveSettings(r,change)}
    catch(e){
     settingsRetryAt=Date.now()+5000;
     const message='本次设置仍待生效 · '+reason(e);
     if(!cancelled(id)&&r.activity.at(-1)!==clean(message).slice(0,220))note(r,message);
    }
   }
   if(!event.request&&!waitingRequest){
    const ready=()=>!compactInput.busy&&!current&&!agents?.busy&&!hold&&!r.retry&&!r.context?.approval&&
     !r.context?.terminal?.approval&&!guard.uncertain&&!saveFailed&&!dirtyInput&&
     !marked('finish')&&!marked('retry')&&allowed();
    if(!current&&!dirtyInput&&!compactInput.busy)await syncInputs();
    const idle=()=>r.status==='answered'&&!evidence.length&&ready();
    if(view?.deliverNext&&!review&&!permitQueue.length&&
       (idle()||r.status==='interrupted'&&r.context?.awaitingInput&&ready())&&view.deliverNext())continue;
    const restart=change&&(change.upgrade||needsRestart(change.changes))&&Date.now()>=settingsRetryAt;
    const idleMs=idleDelay(r);
    if(!idle())idleSince=Date.now();
    else if(restart||Date.now()-idleSince>=idleMs){
     const saved=read(id);
     idleSince=Date.parse(saved.updated);
     if(!restart&&Date.now()-idleSince<idleMs)continue;
     idleSince=Date.now();
     if(messages(id).some(m=>!m.upgrading||!change?.upgrade))continue;
     try{
      const verified=await verifySessionCopy(saved,files);
      if(!idle())continue;
      if(access(r.job))matchWorkspace(verified,await box.collect());
      if(!idle())continue;
      screen(true);
      sleepJob(id,saved.event!,Date.now(),restart?prepareRestart(change):undefined);slept=true;return
     }catch(e){
      if(restart)settingsRetryAt=Date.now()+5000;
      const detail=reason(e),message='休眠检查未通过，保留原环境 · '+detail;
      if(!cancelled(id)&&!['尚未满足安全休眠条件','任务版本冲突，请刷新'].includes(detail)&&
         r.activity.at(-1)!==clean(message).slice(0,220))note(r,message)
     }
    }
    continue
   }
   if(current||waitingRequest&&event.request)fail('并发终端请求未完成');
   const req:Request=waitingRequest??event.request;
   if(hold||!admitTurn()){
    waitingRequest=req;
    continue;
   }
   waitingRequest=undefined;
   launchedRequest=true;
   const body=payload(req);
   const compact=!!nativeRequest(body),auxiliary=!compact&&titleRequest(body);
   if(!auxiliary)compactInput.finish();
   current={req,auxiliary,compact,frames:new Frames()};
   if(auxiliary)continue;
   stage='检查执行回执与交接条件';
   try{
    if(!Array.isArray(body.input))fail('无效请求');
    if(!compact&&dirtyInput&&!permitQueue.length&&!review&&body.input.findLast((x:any)=>x?.role!=='developer')?.role==='user'&&
       body.input.filter((x:any)=>x?.role==='user').length>(r.context?.userHistory?.length??0)){
     const retired=guard.discardUnissued(body.input);
     if(retired.length){
      permits=permits.filter(p=>!p.callId||!retired.includes(p.callId));
      state();
      r.activity=[...r.activity.slice(-11),'已收到补充要求，跳过尚未启动的工具 · '+retired.length];
      persist(r,undefined,[{kind:'execution',data:{state:'not_started',reason:'steered',call_ids:retired}}]);
     }
    }
    const results=guard.reconcile(body.input,'',recordGap);
    steps.retain(id=>guard.outstanding(id));
    permits=permits.filter(p=>guard.keep(p));
    if(saveFailed)fail('请先核对未保存的成果');
    if(compact){
     if(r.context?.nativeCompact?.boundary===boundary(r)&&!results.length){
      current.settled=true;current.frames.finish(409,'');
      note(r,'本窗口已经请求压缩，等待新的交互项');
      continue
     }
     if(results.length){
      recordInteractions(r,results,[]);
      state();persist(r,undefined,results.map(x=>({kind:'execution' as const,data:{call_id:x.call_id,output:x.output}})));
     }
     dirtyInput=false;
     continue
    }
    r.context={...r.context,restorable:false};
    retireWork(r);
    dirtyInput=false;
    state();
    // Save receipts and new user items before acknowledging the queue or preparing a replacement.
    const before=r.interactions,history=r.context?.historyVersion;
    recordInteractions(r,body.input,[]);
    const confirmed=history!==r.context?.historyVersion;
    if(confirmed)persist(r,undefined,[{kind:'recovery',data:r.context?.nativeCompact}]);
    const userCount=(r.context?.batch??[]).filter((item:any)=>item.kind==='user').length;
    const choice=userCount&&r.status==='answered'?view?.consumeEffort?.():undefined;
    if(choice){
     const proof=confirmEffort(r,choice,body.reasoning?.effort,row.efforts,body);
     launch.effort=r.job.effort;
     r.context!.binding=bindingFingerprint(r);
     r.activity.push('本人确认切换档位 · '+choice.effort);
     persist(r,undefined,[{kind:'approval',data:proof}]);
    }
    if(userCount&&(r.status==='answered'||r.context?.awaitingInput)){
     r.status='running';r.error=undefined;
     delete r.context!.awaitingInput;
     delete r.context!.permissionNotice;
    }
    if(before!==r.interactions||results.length){
     persist(r,undefined,results.map(x=>({kind:'execution' as const,data:{call_id:x.call_id,output:x.output}})))
    }
    view?.received?.(body.input);
    if(!view&&userCount&&originalHead){
     if(acceptManual(id,r.generation??0,originalHead))note(r,'已核对原终端输入，队首消息已送达');
     originalHead=undefined;
    }
    if(!evidenceGap&&!guard.uncertain&&!agents?.busy&&!confirmed&&shouldRollover(r)&&automaticHandoff(r)&&allowed()&&(r.meter.turns>0||!!before)){
     const original=current;
     try{
      if(!canRollover(r))note(r,'本轮暂不切换会话，沿用原终端');
      else{
       const latest=userCount?body.input.filter((item:any)=>item?.role==='user').slice(-userCount):[];
       const confirmedPrompt=handoffPrompt(n=>handoffText(r,n),latest,results);
       note(r,'已核对工具回执，正在原副本准备同站新会话');
       await replace(confirmedPrompt)
      }
     }catch(e){
      if(current!==original||ctrl.signal.aborted)throw e;
      note(r,'未能切换会话，沿用原终端 · '+reason(e));
     }
    }
    const captured=await syncInputs(true);
    if(!guard.uncertain&&!agents?.busy&&(due(r)||memoryPressure))await freeze(captured)
   }catch(e){
    if(current.compact){current.settled=true;current.frames.finish(400,'');note(r,reason(e))}
    else returnToPrompt(current,reason(e))
   }
  }
  if(ctrl.signal.aborted)throw checkError??new Error();
  screen(true);
  if(!guard.uncertain&&!halted)r.status=r.status==='answered'&&r.result?.answer&&!r.result.partial?'completed':'closed';
  if(!r.result)r.result={answer:'未取得最终答复',evidence:evidence.slice(-15)}
 }catch(e){
  if(wake&&initialWake){
   // Roll back the session, but keep the catalog attempts already on the wire.
   const {event,meter,timing}=r;
   Object.assign(r,initialWake,{event,meter,timing,retry:undefined});
  }
  r.status=cancelled(id)?'cancelled':wake&&!wake.rebuild?'answered':guard.uncertain||saveFailed||
   (!!r.context?.workPoint||!!r.context?.localPoint||!!r.result?.partial||!!r.interactions||!!wake?.rebuild)&&!revoked?'interrupted':'failed';
  r.error=revoked?'授权版本已变化':guard.uncertain?'上次工具未返回完整回执。可核对已保存的副本后继续。':ctrl.signal.aborted?'任务已取消或超时':stage+' · '+reason(e)
  if(r.status==='interrupted'&&(!wake?.rebuild||!transientCatalog(e)))
   r.context!.recoveryCause=e instanceof BridgeError&&e.code==='offline'&&!controlled()&&!review&&!saveFailed?'disconnected':'review';
  if(e instanceof BridgeError&&e.code==='sandbox_oom'){
   markOom(r,!controlled()&&!review&&!saveFailed&&!dirtyInput&&!switching&&!guard.uncertain&&!guard.ids.length&&!revoked);
  }
 }finally{
  signals.close();
  if(review&&r.context?.approval?.kind==='command')delete r.context.approval;
  compactInput.finish();take('compact');
  clearInterval(check);
  current?.network?.abort();
  if(view){view.keys=undefined;view.canSteer=undefined}
  else{process.stdin.off('data',ttyKey);process.stdin.setRawMode(false);process.stdin.pause();process.stdout.write('\x1b[?1049l\x1b[?25h\n')}
  try{await agents?.close();await network;await box?.close()}finally{
   ctrl.abort();current=undefined;state();r.pid=undefined;
   r.context!.terminal.controlled=false;
   if(!slept&&r.status==='interrupted')try{screen(true)}catch{/* the database checkpoint remains available */}
   const inv=inventory(r);if(inv){inv.connected=false;delete inv.running}
   if(!slept&&r.status!=='answered')r.context!.restorable=false;
   if(!revoked&&!slept){
    const live=read(id);
    if(live.status!=='cancelled'&&live.revision===r.revision&&(live.generation??0)<=(r.generation??0))persist(r)
   }
  }
  if(!view)console.log(r.status,r.error??'',id)
 }
}
