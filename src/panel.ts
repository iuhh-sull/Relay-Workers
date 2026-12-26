import type {CopyProgress} from './permissions/copy-progress.js';
import {messageSyncGate,messageSyncResult} from './runtime/workspace-sync.js';
import {takePersistent} from './application/persistent.js';
import {renderBusy,cancelRenders} from './application/render.js';
import {computeUsage} from './orchestration/compute.js';
import {resources} from './runtime/task-resources.js';
import {migrationActive,storageAction} from './application/storage.js';
import {refreshLocation} from './config/paths.js';
import {requirePrerequisites} from './orchestration/dependencies.js';
import {requireActive} from './permissions/active.js';
import {takeAutoStarts} from './permissions/auto-start.js';
import {readUpload} from './application/upload.js';
import {bindDraftBundle} from './application/draft-bundle.js';
import {submitDesk} from './application/submissions.js';
import {syncRegisteredSites} from './config/registered.js';
import {requestStop} from './orchestration/control.js';
import {terminalSocket,terminalSize,terminalInput} from './terminal/socket.js';
import {createServer} from 'node:http';
import {connect} from 'node:net';
import {randomBytes,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {attend,resumeAttend,rebuildAttend} from './attend.js';
import {recoveryInfo,requestRecovery,recoverSameSite,takeRecoveries} from './application/recovery-auto.js';
import {approveRebuild} from './application/rebuild.js';
import {stagingFor,deskIO,diskBusy,hasDeskIO,closeIdleWorkers,withStorageChange,finishDeskTick} from './runtime/desk-io.js';
import {diskAction,download} from './application/desk-worker.js';
import {root,state,fail,reason} from './policy.js';
import {read,persist,UUID,messages,cancelled,recoverOrphans,flushOutbox,previewChanges} from './state.js';
import {safeEnv} from './gateway.js';
import {liveDetail,previewDelta} from './application/live-detail.js';
import {executionPhase} from './runtime/execution-phase.js';
import {listJobs,describe,deskAction,changedJobs} from './application/workbench.js';
import {historyVersion} from './storage/history.js';
import {store,transaction} from './storage/database.js';
import {startMonitoring} from './diagnostics/monitor.js';
import {DeskSession} from './application/delivery.js';
import {previousAgentMessage,requestAgentMessage,takeAgentMessages} from './application/agent-message.js';
import {canUpgrade} from './application/desk-upgrade.js';
import {messageReceipt,prepareDraft} from './sessions/queue.js';
import {confirmEffort} from './runtime/effort.js';
import {serverFile,rehearsal} from './core/variant.js';

const address=path.join(state,'desk.json');
const sessions=new Map<string,DeskSession>();
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const protocol=44;
const archive=(pid:number)=>path.join(state,'desk-'+pid+'.json');
function discover(file=address){
 try{
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  if(!Number.isInteger(v.port)||!Number.isSafeInteger(v.pid)||v.pid<1||v.port<1024||v.port>65535||!UUID.test(v.instance))return;
  process.kill(v.pid,0);return v
 }catch{return}
}
function owner(r:ReturnType<typeof read>){
 if(!r.pid||!Number.isSafeInteger(r.pid)||!['running','answered','interrupted'].includes(r.status))return;
 const d=discover();
 if(d?.pid===r.pid)return d;
 const saved=discover(archive(r.pid));
 return saved?.pid===r.pid?saved:undefined
}
const urlFor=(d:{port:number,instance:string},id?:string)=>'http://127.0.0.1:'+d.port+'/w/'+d.instance+'/'+(id?'#'+id:'');
const current=()=>{const d=discover();return d?.protocol===protocol?d:undefined};
// Probe only when discovering/starting a desk. A recycled PID can pass
// kill(0). Send no instance ID or cookie to a possibly unrelated listener.
// A busy desk or a local socket error is not proof that the owner died.
function refused(port:number){
 return new Promise<boolean>(resolve=>{
  const socket=connect({host:'127.0.0.1',port});
  function finish(dead:boolean){socket.destroy();resolve(dead)}
  socket.setTimeout(350,()=>finish(false));
  socket.once('connect',()=>finish(false));
  socket.once('error',e=>finish((e as NodeJS.ErrnoException).code==='ECONNREFUSED'));
 });
}
async function reachable(){
 const d=current();
 if(!d)return;
 const dead=await refused(d.port);
 const now=current();
 if(now?.instance!==d.instance)return now;
 if(!dead)return now;
}
function earlierDesk(r:ReturnType<typeof read>){
 const d=owner(r);
 return d&&Number.isInteger(d.protocol)&&d.protocol>=30&&d.protocol<protocol&&canUpgrade(r);
}
let launching:Promise<void>|undefined;
let starting:ReturnType<typeof spawn>|undefined;
export async function panel(id?:string){
 fs.mkdirSync(state,{recursive:true,mode:0o700});
 if(id){
  const r=read(id),d=owner(r);
  if(d&&!earlierDesk(r)&&!await refused(d.port)&&owner(read(id))?.instance===d.instance)return urlFor(d,id);
 }
 if(!await reachable()){
  if(!launching)launching=(async()=>{
   // A slow start can outlive the request. Reuse that child on the next
   // readiness check rather than starting another desk for the same data.
   const c=starting??spawn(process.execPath,[path.join(root,serverFile),'desk'],{cwd:state,
    env:{...safeEnv(),LOCALAPPDATA:path.dirname(state)},stdio:'ignore',windowsHide:true,detached:true});
   if(!starting){
    starting=c;
    const release=()=>{if(starting===c)starting=undefined};
    c.once('error',release);c.once('exit',release);c.unref();
   }
   const deadline=performance.now()+20000;
   let available;
   while(!(available=await reachable())&&performance.now()<deadline){
    if(starting!==c&&c.exitCode!==0)break;
    await delay(100);
   }
   if(available){if(starting===c)starting=undefined}
   else if(starting===c)fail('工作台仍在启动，请稍后重新打开工作台，无需重复派单');
  })().finally(()=>{launching=undefined});
  await launching;
 }
 const d=await reachable();if(!d)fail('工作台启动失败，可用 manage.ps1 Resume 打开本机终端');
 return urlFor(d,id)
}
export function stopPanel(){/* Independent panel lifetime. */}
export async function followProject(id:string,message:string,operation?:string,expected?:number,waitMs=0){
 if(!Number.isSafeInteger(waitMs)||waitMs<0||waitMs>30000)fail('送达等待时间应在 0 至 30000 毫秒之间');
 await panel();
 const desk=current(),r=read(id);
 if(!desk)fail('工作台启动失败，请稍后再试');
 const upgrade=r.pid&&r.pid!==desk.pid,prior=previousAgentMessage(id,message,operation);
 if(!prior&&upgrade&&!earlierDesk(r))fail('原终端正在接管或有待核对的操作，请在原任务查看');
 const result=prior??requestAgentMessage(r,message,operation,expected,desk.instance,upgrade?'agent':undefined);
 // Persist the new instruction before recovering. A crash or slow restart
 // must leave it available under the same operation ID.
 const recovery=r.status==='interrupted'&&!r.pid&&result.state==='queued'?requestRecovery(id,true):undefined;
 let receipt:ReturnType<typeof messageReceipt>=result;
 const until=Date.now()+waitMs;
 let pause=80;
 while(recovery?.state!=='review'&&Date.now()<until&&(receipt.state==='queued'||receipt.state==='claimed')&&
    !('automatic' in receipt&&receipt.automatic===false)){
  await delay(Math.min(until-Date.now(),pause));
  receipt=messageReceipt(id,result.operation_id);
  pause=Math.min(400,pause*2);
 }
 const {auto_delivery_requested}=result;
 return {...receipt,auto_delivery_requested,archived_messages:recovery?.archived_messages,
  ...(recovery?.state==='review'?{action:'review',reason:recovery.reason}:{}),
  ...('deduplicated' in result&&result.deduplicated?{deduplicated:true}:{}),
  ...('workspace_notice' in result?{workspace_notice:result.workspace_notice}:{}),
  ...('message_id' in receipt&&receipt.message_id?{project_sync:messageSyncResult(id,receipt.message_id)}:{}),
  event:receipt.version,panel:urlFor(desk,id)};
}
function acquireStart(lock:string){
 const claim=()=>{
  try{fs.writeFileSync(lock,String(process.pid),{flag:'wx'});return true}
  catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;return false}
 };
 if(claim())return true;
 // Serialize stale lock recovery across processes. Re-read *inside* the
 // transaction so that two contenders cannot unlink each other's new lock.
 return transaction(()=>{
  let pid:number,age:number;
  try{
   pid=Number(fs.readFileSync(lock,'utf8'));
   age=Date.now()-fs.statSync(lock).mtimeMs;
  }catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return claim();throw e}
  // Retain the existing expiry for malformed locks and recycled PIDs.
  if(age<20000){
   if(!Number.isSafeInteger(pid)||pid<1||pid===process.pid)return false;
   try{process.kill(pid,0);return false}
   catch(e){if((e as NodeJS.ErrnoException).code!=='ESRCH')return false}
  }
  fs.unlinkSync(lock);
  return claim();
 });
}
export async function serveDesk(){
 if(await reachable())return;
 fs.mkdirSync(state,{recursive:true});
 const lock=path.join(state,'desk-start.lock');
 if(!acquireStart(lock))return;
 // Another launcher may have published a new marker during our probe.
 const stale=current();
 if(stale&&!await refused(stale.port)){fs.unlinkSync(lock);return}
 const instance=randomUUID(),base='/w/'+instance+'/',cookie=randomBytes(24).toString('hex');
 let origin='',last=Date.now();
 const staticFiles:Record<string,string>={'index.html':'text/html','style.css':'text/css','terminal.css':'text/css','terminal.js':'text/javascript','fit.js':'text/javascript','app.js':'text/javascript'};
 syncRegisteredSites();
 recoverOrphans(requestRecovery);
 try{flushOutbox()}catch{process.emitWarning('兼容文件待重试')}
 const progress=new Map<string,CopyProgress>();
 const lastDetails=new WeakMap<DeskSession,{key:string,event:number,live:boolean,at:number}>();
 const server=createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; connect-src 'self' "+origin.replace('http://','ws://')+"; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
  const reply=(data:unknown,code=200)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data))};
  try{
   const url=req.url||'';
   if('http://'+req.headers.host===origin.replace('127.0.0.1','localhost')&&url.startsWith(base))
    return reply({error:'请用启动器返回的 127.0.0.1 地址打开工作台'},404);
   if('http://'+req.headers.host!==origin||!url.startsWith(base))return reply({},404);
   const endpoint=url.slice(base.length)||'index.html';
   if(req.method==='GET'&&Object.hasOwn(staticFiles,endpoint)){
    if(endpoint==='index.html')res.setHeader('Set-Cookie','rw='+cookie+'; Path='+base+'; SameSite=Strict; HttpOnly');
    res.writeHead(200,{'Content-Type':staticFiles[endpoint]+'; charset=utf-8'});
    return res.end(fs.readFileSync(path.join(root,'panel',endpoint)))
   }
   if(req.method==='GET'&&endpoint==='updates'&&req.headers.cookie?.split('; ').includes('rw='+cookie)&&(!req.headers.origin||req.headers.origin===origin)){
    if(migrationActive())return reply({error:'正在迁移，请稍候'},503);
    refreshLocation();
    let cursor=changedJobs().cursor,history=historyVersion(store());
    const previews=new Map<string,string>();
    res.writeHead(200,{'Content-Type':'text/event-stream','X-Accel-Buffering':'no'});
    res.write('retry: 1500\n\n');
    let tick=0;
    const pulse=setInterval(()=>{
     if(res.writableNeedDrain||migrationActive())return;
     try{
      const page=changedJobs(cursor);
      const version=historyVersion(store());
      if(version!==history){
       res.write('event: history\ndata: '+version+'\n\n');
       history=version;
      }
      for(const job of [...page.jobs,...previewChanges(previews)])res.write('data: '+JSON.stringify(job)+'\n\n');
      cursor=page.cursor;
      if(++tick%60===0){res.write(': live\n\n');last=Date.now()}
     }catch{res.end()}
    },250);
    res.once('close',()=>clearInterval(pulse));
    return;
   }
   if(req.method!=='POST'||req.headers.origin!==origin||!req.headers.cookie?.split('; ').includes('rw='+cookie))return reply({},403);
   const binary=(endpoint==='new'||endpoint==='bind')&&req.headers['content-type']==='application/octet-stream';
   if(!binary&&req.headers['content-type']!=='application/json')return reply({},403);
   const upload=binary?await readUpload(req):undefined;
   let q;
   if(upload)q=upload.input;
   else{
    const chunks:Buffer[]=[];let length=0;
    for await(const b of req){if((length+=b.length)>(endpoint==='new'||endpoint==='action'?16*1024*1024:262144))fail('输入过长');chunks.push(b)}
    q=JSON.parse(Buffer.concat(chunks).toString());
    if(endpoint==='action'&&length>262144&&q.action!=='local_workspace')fail('输入过长');
   }
   last=Date.now();
   if(migrationActive())fail('正在迁移，请等待完成');
   if(endpoint==='storage'){
    if(q.op==='apply'){
     if(renderBusy()||computeUsage().items.length)fail('请等待渲染和沙箱任务结束后再迁移');
     return reply(await withStorageChange(async()=>{
      if(res.destroyed)fail('请求已取消，未切换保存位置');
      if(renderBusy()||computeUsage().items.length)fail('请等待渲染和沙箱任务结束后再迁移');
      return storageAction(q,!!sessions.size);
     }));
    }
    return reply(await storageAction(q,!!sessions.size));
   }
   refreshLocation();
   const id=q.id;
   if(endpoint==='progress')return reply({progress:progress.get(id)??null});
   if(['list','action','new','bind','confirm','detail','rebuild'].includes(endpoint))syncRegisteredSites();
   if(endpoint==='list')return reply(listJobs(q.offset,q.limit,q.bucket,q.history_after));
   if(endpoint==='action'&&q.action==='local_history'&&['delete','purge'].includes(q.op)&&sessions.has(q.job_id))
    fail('终端仍在运行或正在收尾，请先保存并结束');
   if(endpoint==='action'&&q.action==='local_workspace'&&UUID.test(q.progress_id)){
    const {progress_id,...params}=q;
    if(!hasDeskIO()||!diskAction(params))return reply(await deskAction(params));
    try{return reply(await deskIO({op:'action',q:params},async msg=>{progress.set(progress_id,msg.progress as CopyProgress)}))}
    finally{progress.delete(progress_id)}
   }
   if(endpoint==='action'&&hasDeskIO()&&diskAction(q))return reply(await deskIO({op:'action',q}));
   if(endpoint==='action')return reply(await deskAction(q));
   if(endpoint==='shutdown'){
    if(!sessions.size&&!renderBusy()&&diskBusy())await finishDeskTick();
    if(res.destroyed)return;
    if(migrationActive())fail('正在迁移，请等待完成');
    if(renderBusy()||diskBusy())fail('渲染或文件处理尚未结束，请稍后再关闭工作台');
    if(sessions.size)fail('仍有工作台托管的终端，请先正常结束并回收成果');
    res.once('finish',()=>{server.close();server.closeAllConnections()});return reply({ok:true})
   }
   if(endpoint==='new'&&hasDeskIO()&&(upload||q.files?.length))return reply(await deskIO({op:'new',q,content:upload?.content}));
   if(endpoint==='new')return reply(submitDesk(q,upload?.content));
   if(endpoint==='bind'){
    if(sessions.has(q.job_id))fail('任务正在启动，请刷新后核对');
    if(hasDeskIO())return reply(await deskIO({op:'bind',q,content:upload?.content}));
    return reply(bindDraftBundle(q,upload?.content));
   }
   if(endpoint==='rebuild'){
    const checked=hasDeskIO()?await deskIO<Parameters<typeof approveRebuild>[1]>({op:'rebuild',q}):undefined;
    syncRegisteredSites();
    const prepared=approveRebuild(q,checked);
    launchRebuild(prepared);
    return reply(prepared.receipt);
   }
   if(endpoint==='recover'){
    if(!UUID.test(id)||sessions.has(id)||current()?.instance!==instance)fail('请在最新工作台核对当前终端');
    syncRegisteredSites();
    const prepared=await recoverSameSite(id);
    launchRebuild(prepared);
    return reply(prepared.receipt);
   }
   const s=sessions.get(id);
   if(endpoint==='detail'){
    const job=read(id),can_native_attach=process.platform==='win32'&&!rehearsal&&job.status==='interrupted'&&
     recoveryInfo(job).can_owner_resume;
    const terminal={resources:resources(job)??null,staging:stagingFor(id)??null,native_terminal:process.platform==='win32'&&!rehearsal,
     can_native_attach,native_attached:!!s&&closeView.attached(s),
     can_after_reply:!!s?.keys&&!rehearsal&&!s.controlled(),can_steer_live:s?.canSteer?.()===true};
    const fast=q.view==='live';
    const preview=fast&&s&&previewDelta(id,true,q,lastDetails.get(s));
    if(preview)return reply({...preview,fields:{...preview.fields,...terminal,execution_phase:rehearsal?undefined:executionPhase(job)}});
    const can_upgrade=!s&&!!job.pid&&job.pid!==process.pid&&current()?.instance===instance&&!!earlierDesk(job);
    const delta=fast&&liveDetail(job,!!s,q.live_key,q.event);
    const data=delta||describe(id,!!s,job,q.view==='inputs');
    if(s&&data.live_key)lastDetails.set(s,{key:data.live_key,event:data.event!,live:true,at:Date.now()});
    const entries=delta?delta.fields.queue:'queue' in data?data.queue:undefined;
    const after_reply_id=s?.afterReplyId(Array.isArray(entries)?entries:undefined)??null;
    return reply(delta?{...delta,fields:{...delta.fields,...terminal,can_upgrade,after_reply_id}}:{...data,...terminal,can_upgrade,after_reply_id});
   }
   if(['renderFile','artifact','changes-patch','recovery-file','changes-zip','recovery-zip'].includes(endpoint)){
    const file=hasDeskIO()?await deskIO<ReturnType<typeof download>>({op:'download',route:endpoint,q}):download(endpoint,q);
    const {name,data}=file;
    if('hash' in file){
     res.setHeader('X-Relay-SHA256',file.hash);
     res.setHeader('X-Relay-Source',file.source);
    }
    res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':data.length,
     'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(name).replaceAll("'","%27")});
    return res.end(data);
   }
   const r=read(id);
   if(endpoint==='attach'){
    if(r.backend!=='codex'||cancelled(id)||q.revision!==r.revision||
       q.expected_version!==undefined&&q.expected_version!==r.event||r.context?.terminal?.halted&&r.status!=='interrupted')
     fail('任务版本已变化或无法接管');
    if(!sessions.has(id)&&r.status==='interrupted'){
     if(current()?.instance!==instance)fail('请在最新工作台接管终端');
     syncRegisteredSites();
     const prepared=await recoverSameSite(id,true);
     launchRebuild(prepared);
    }
    const until=Date.now()+120000;
    let view=sessions.get(id);
    while((!view?.keys||sessions.get(id)!==view)&&Date.now()<until){
     await delay(100);
     view=sessions.get(id);
    }
    if(!view?.keys||sessions.get(id)!==view)fail('终端还在恢复，请刷新任务后再接管');
    return reply(await closeView.openNative(view));
   }
   if(endpoint==='effort'){
    if(s)return reply(s.chooseEffort(q));
    if(!UUID.test(q.operation_id)||r.status!=='awaiting_confirmation'||q.expected_version!==r.event)
     fail('请核对待确认任务的最新版本');
    const proof=confirmEffort(r,{effort:q.effort,revision:q.revision,generation:r.generation??0,operation:q.operation_id},undefined);
    persist(r,q.expected_version,[{kind:'approval',data:proof}]);
    return reply({ok:true,effort:r.job.effort,revision:r.revision});
   }
   if(endpoint==='confirm'){
    startDesk(id,q.revision,q.expected_version,false,rehearsal&&q.demo_locale==='en');
    return reply({ok:true})
   }
   if(endpoint==='control'){
    if(!s)fail('终端未连接');
    try{return reply(s.lease.control(q))}catch{fail('控制权已过期或终端已由其他页面接管')}
   }
   if(endpoint==='screen'){
    if(!s)return reply({live:false});
    if(q.viewport)s.viewports.poll(q.viewport);
    if(q.rows!==undefined||q.cols!==undefined){
     terminalSize(s,q);
    }
    return reply({live:true,...s.screen.since(q.after??0)})
   }
   if(endpoint==='keys'){
    terminalInput(s,q);return reply({ok:true})
   }
   if(endpoint==='draft'){
    if(!s){
     q.operation_id??=randomUUID();
     const receipt=()=>({ok:true,...messageReceipt(id,q.operation_id,q)});
     const previous=receipt();
     if(previous.state!=='unknown')return reply(previous);
     if(q.upgrade===true&&r.pid&&r.pid!==process.pid&&current()?.instance===instance&&earlierDesk(r)&&!q.messageId){
      syncRegisteredSites();
      return reply({ok:true,...requestAgentMessage(r,q.text,q.operation_id,q.expected_version,instance,'user')});
     }
     if(q.after_reply===true||q.steer_now===true)fail('原终端已离线，请刷新后选择唤醒并发送');
     if(r.pid)fail('待本人在原终端确认，请复制队首消息到该终端发送。未代发按键。');
     const head=messages(id)[0];
     const direct=!head&&q.messageId===undefined&&Number.isSafeInteger(q.expected_version);
     if(!r.context?.restorable||!['answered','sleeping'].includes(r.status)||cancelled(id)||
       !direct&&(!head||head.id!==q.messageId||head.message!==q.text||head.delivery_id))
      fail('请先核对休眠任务和队首消息');
     requireActive(r);
     const attempt=prepareDraft(id,{...q,expected_version:q.expected_version??r.event});
     if(!attempt.fresh)return reply(receipt());
     wake(id,r.revision,attempt.message_id,attempt.delivery_id,q.text);
     return reply(receipt());
    }
    return reply(s.deliver(q));
   }
   if(q.revision!==undefined&&q.revision!==r.revision)fail('任务版本已变化');
   if(endpoint==='close'||endpoint==='cancel'){
    const result=requestStop(id,endpoint==='cancel'?'cancel':'finish',q.expected_version??r.event);
    return reply({ok:true,...result})
   }
   return reply({},400)
  }catch(e){reply({error:reason(e)},400)}
 });
 const closeView=terminalSocket(server,base,cookie,()=>origin,sessions,()=>!migrationActive(),()=>{last=Date.now()});
 server.on('close',()=>{cancelRenders();closeIdleWorkers();if(discover()?.instance===instance)fs.unlinkSync(address)});
 server.listen(0,'127.0.0.1',()=>{
  const a=server.address();if(!a||typeof a==='string')fail('本机工作台启动失败');
  origin='http://127.0.0.1:'+a.port;
  // Upgrade without terminating interactive sessions still owned by the old process.
  // A slow launcher may no longer own the lock after the expiry window.
  try{if(fs.readFileSync(lock,'utf8')!==String(process.pid)){server.close();return}}
  catch{server.close();return}
  const older=discover();
  if(older?.protocol===protocol&&older.instance!==stale?.instance){fs.unlinkSync(lock);server.close();return}
  if(older&&older.protocol!==protocol)fs.writeFileSync(archive(older.pid),JSON.stringify(older));
  server.once('close',startMonitoring());
  const tmp=address+'.'+instance+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify({instance,pid:process.pid,port:a.port,protocol,entry:path.join(root,serverFile)}));
  fs.renameSync(tmp,address);fs.unlinkSync(lock);
 });
 function finishView(id:string,view:DeskSession,release?:()=>void){
  if(sessions.get(id)===view)sessions.delete(id);
  try{closeView(view);view.finish('uncertain')}
  finally{try{release?.()}finally{requestRecovery(id)}}
 }
 function launchRebuild({receipt,launch}:Awaited<ReturnType<typeof recoverSameSite>>){
  if(!launch)return;
  const view=new DeskSession(receipt.id,launch.r.revision);
  sessions.set(receipt.id,view);
  void rebuildAttend(launch.r,view,launch)
   .finally(()=>finishView(receipt.id,view,launch.release))
   .catch(()=>process.emitWarning('同站恢复异常，请核对任务和检查点'));
 }
 function wake(id:string,revision:number,mid:string,delivery:string|undefined,text:string,permitted?:()=>boolean){
  const view=new DeskSession(id,revision);
  sessions.set(id,view);
  void resumeAttend(id,view,mid,delivery,text,permitted).catch(e=>{
   const a=read(id);
   if(!a.pid&&a.status==='answered'&&a.revision===view.revision){a.error=reason(e);persist(a,a.event)}
  }).finally(()=>finishView(id,view)).catch(()=>process.emitWarning('恢复状态待核对'));
 }
 function startDesk(id:string,revision:number,expected?:number,automatic=false,englishDemo=false){
  const r=read(id);
  if(sessions.has(id)||r.status!=='awaiting_confirmation'||(expected!==undefined&&expected!==r.event)||
     !revision||revision!==r.revision||cancelled(id))fail('请重新核对任务');
  requireActive(r,automatic?'workspace':'copy');
  requirePrerequisites(r);
  const view=new DeskSession(id,r.revision);
  sessions.set(id,view);
  void attend(id,view,englishDemo).catch(e=>{
   const a=read(id);
   if(a.status==='awaiting_confirmation'&&a.revision===view.revision){a.error=reason(e);persist(a,a.event)}
  }).finally(()=>finishView(id,view)).catch(()=>process.emitWarning('终端状态需要核对'));
 }
 const filesReady=messageSyncGate();
 const automatic=setInterval(()=>{
  if(migrationActive()||!server.listening||current()?.instance!==instance)return;
  try{
   refreshLocation();
   if(store().db.prepare("SELECT 1 FROM meta WHERE key GLOB 'auto:message:*' OR key GLOB 'upgrade:send:*' LIMIT 1").get()){
    last=Date.now();
    syncRegisteredSites();
    takeAgentMessages(instance,item=>{
     const {r,mid,delivery,text}=item;
     if(item.permitted&&!filesReady(r,mid))return false;
     const session=sessions.get(r.id);
     if(session)return session.deliverAgent(item);
     else if(!r.pid&&r.status==='answered')wake(r.id,r.revision,mid,delivery,text,item.permitted);
     else return false;
     return true;
    });
   }
   if(store().db.prepare("SELECT 1 FROM meta WHERE key GLOB 'auto:recover:*' LIMIT 1").get()){
    last=Date.now();
    syncRegisteredSites();
    void takeRecoveries(id=>sessions.has(id),launchRebuild).catch(()=>process.emitWarning('自动恢复待核对'));
   }
   takePersistent(instance);
   for(const job of takeAutoStarts()){
    try{syncRegisteredSites();startDesk(job.id,job.revision,job.event,true)}
    catch(e){
     const latest=read(job.id);
     if(latest.status==='awaiting_confirmation'&&latest.event===job.event){
      latest.error=reason(e);persist(latest,job.event)
     }
    }
   }
  }catch{/* The configured disk may be offline. Keep the panel available for recovery. */}
 },750);
 automatic.unref();
 server.once('close',()=>clearInterval(automatic));
 const idle=setInterval(()=>{if(!sessions.size&&!renderBusy()&&!diskBusy()&&Date.now()-last>3600000)server.close()},60000);idle.unref();
}
