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
import {randomBytes,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {attend,resumeAttend,rebuildAttend} from './attend.js';
import {approveRebuild} from './application/rebuild.js';
import {deskIO,diskBusy,hasDeskIO,closeIdleWorkers} from './runtime/desk-io.js';
import {diskAction,download} from './application/desk-worker.js';
import {root,state,fail,reason} from './policy.js';
import {read,persist,UUID,messages,cancelled,recoverOrphans,flushOutbox,previewChanges} from './state.js';
import {safeEnv} from './gateway.js';
import {liveDetail,previewDelta} from './application/live-detail.js';
import {listJobs,describe,deskAction,changedJobs} from './application/workbench.js';
import {historyVersion} from './storage/history.js';
import {store} from './storage/database.js';
import {startMonitoring} from './diagnostics/monitor.js';
import {DeskSession} from './application/delivery.js';
import {requestAgentMessage,takeAgentMessages} from './application/agent-message.js';
import {canUpgrade} from './application/desk-upgrade.js';
import {messageReceipt,prepareDraft} from './sessions/queue.js';
import {confirmEffort} from './runtime/effort.js';
import {serverFile,rehearsal} from './core/variant.js';

const address=path.join(state,'desk.json');
const sessions=new Map<string,DeskSession>();
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const protocol=38;
const archive=(pid:number)=>path.join(state,'desk-'+pid+'.json');
function discover(file=address){
 try{
  const v=JSON.parse(fs.readFileSync(file,'utf8'));
  if(!Number.isInteger(v.port)||!Number.isInteger(v.pid)||v.port<1024||v.port>65535||!UUID.test(v.instance))return;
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
function earlierDesk(r:ReturnType<typeof read>){
 const d=owner(r);
 return d&&Number.isInteger(d.protocol)&&d.protocol>=30&&d.protocol<protocol&&canUpgrade(r);
}
let launching:Promise<void>|undefined;
export async function panel(id?:string){
 fs.mkdirSync(state,{recursive:true,mode:0o700});
 if(id){const r=read(id),d=owner(r);if(d&&!earlierDesk(r))return urlFor(d,id)}
 if(!current()){
  if(!launching)launching=(async()=>{
   const c=spawn(process.execPath,[path.join(root,serverFile),'desk'],{cwd:state,
    env:{...safeEnv(),LOCALAPPDATA:path.dirname(state)},stdio:'ignore',windowsHide:true,detached:true});
   c.on('error',()=>{});c.unref();
   for(let n=0;n<60&&!current();n++)await delay(100)
  })().finally(()=>{launching=undefined});
  await launching;
 }
 const d=current();if(!d)fail('工作台启动失败，可用 manage.ps1 Resume 打开本机终端');
 return urlFor(d,id)
}
export function stopPanel(){/* Independent panel lifetime. */}
export async function followProject(id:string,message:string,operation:string,expected:number){
 await panel();
 const desk=current(),r=read(id);
 if(!desk)fail('工作台启动失败，请稍后再试');
 const upgrade=r.pid&&r.pid!==desk.pid;
 if(upgrade&&!earlierDesk(r))fail('原终端正在接管或有待核对的操作，请在原任务查看');
 const result=requestAgentMessage(r,message,operation,expected,desk.instance,upgrade?'agent':undefined);
 return {...result,event:result.version,panel:urlFor(desk,id)};
}
export async function serveDesk(){
 if(current())return;
 fs.mkdirSync(state,{recursive:true});
 const lock=path.join(state,'desk-start.lock');
 try{fs.writeFileSync(lock,String(process.pid),{flag:'wx'})}catch{
  if(Date.now()-fs.statSync(lock).mtimeMs<20000)return;
  fs.unlinkSync(lock);fs.writeFileSync(lock,String(process.pid),{flag:'wx'})
 }
 const instance=randomUUID(),base='/w/'+instance+'/',cookie=randomBytes(24).toString('hex');
 let origin='',last=Date.now();
 const staticFiles:Record<string,string>={'index.html':'text/html','style.css':'text/css','terminal.css':'text/css','terminal.js':'text/javascript','fit.js':'text/javascript','app.js':'text/javascript'};
 syncRegisteredSites();
 recoverOrphans();
 try{flushOutbox()}catch{process.emitWarning('兼容文件待重试')}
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
    for await(const b of req){if((length+=b.length)>(endpoint==='new'?12*1024*1024:262144))fail('输入过长');chunks.push(b)}
    q=JSON.parse(Buffer.concat(chunks).toString());
   }
   last=Date.now();
   if(migrationActive())fail('正在迁移，请等待完成');
   if(endpoint==='storage'){
    if(q.op==='apply'){
     if(diskBusy())fail('文件正在处理，请稍后再切换保存位置');
     closeIdleWorkers();
    }
    return reply(await storageAction(q,!!sessions.size));
   }
   refreshLocation();
   const id=q.id;
   if(['list','action','new','bind','confirm','detail','rebuild'].includes(endpoint))syncRegisteredSites();
   if(endpoint==='list')return reply(listJobs(q.offset,q.limit,q.bucket,q.history_after));
   if(endpoint==='action'&&q.action==='local_history'&&['delete','purge'].includes(q.op)&&sessions.has(q.job_id))
    fail('终端仍在运行或正在收尾，请先保存并结束');
   if(endpoint==='action'&&hasDeskIO()&&diskAction(q))return reply(await deskIO({op:'action',q}));
   if(endpoint==='action')return reply(await deskAction(q));
   if(endpoint==='shutdown'){
    if(diskBusy())fail('文件正在处理，请稍后再关闭工作台');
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
    const {receipt,launch}=approveRebuild(q,checked);
    if(launch){
     const view=new DeskSession(receipt.id,launch.r.revision);
     sessions.set(receipt.id,view);
     void rebuildAttend(launch.r,view,launch).finally(()=>{
      sessions.delete(receipt.id);closeView(view);
      try{view.finish('uncertain')}finally{launch.release()}
     }).catch(()=>process.emitWarning('同站恢复异常，请核对任务和检查点'));
    }
    return reply(receipt);
   }
   const s=sessions.get(id);
   if(endpoint==='detail'){
    const terminal={native_terminal:!!s&&process.platform==='win32'&&!rehearsal,native_attached:!!s&&closeView.attached(s),
     can_after_reply:!!s?.keys&&!rehearsal&&!s.controlled(),can_steer_live:s?.canSteer?.()===true};
    const fast=q.view==='live';
    const preview=fast&&s&&previewDelta(id,true,q,lastDetails.get(s));
    if(preview)return reply({...preview,fields:{...preview.fields,...terminal}});
    const job=read(id);
    const can_upgrade=!s&&!!job.pid&&job.pid!==process.pid&&current()?.instance===instance&&!!earlierDesk(job);
    const delta=fast&&liveDetail(job,!!s,q.live_key,q.event);
    const data=delta||describe(id,!!s,job);
    if(s&&data.live_key)lastDetails.set(s,{key:data.live_key,event:data.event!,live:true,at:Date.now()});
    const entries=delta?delta.fields.queue:'queue' in data?data.queue:undefined;
    const after_reply_id=s?.afterReplyId(Array.isArray(entries)?entries:undefined)??null;
    return reply(delta?{...delta,fields:{...delta.fields,...terminal,can_upgrade,after_reply_id}}:{...data,...terminal,can_upgrade,after_reply_id});
   }
   if(['artifact','changes-patch','recovery-file','changes-zip','recovery-zip'].includes(endpoint)){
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
    if(!s||r.backend!=='codex'||s.revision!==q.revision||r.revision!==s.revision||cancelled(id)||r.context?.terminal?.halted)
     fail('终端未连接或任务版本已变化');
    return reply(await closeView.openNative(s));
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
    startDesk(id,q.revision,q.expected_version);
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
 server.on('close',()=>{closeIdleWorkers();if(discover()?.instance===instance)fs.unlinkSync(address)});
 server.listen(0,'127.0.0.1',()=>{
  const a=server.address();if(!a||typeof a==='string')fail('本机工作台启动失败');
  origin='http://127.0.0.1:'+a.port;
  // Upgrade without terminating interactive sessions still owned by the old process.
  const older=discover();
  if(older?.protocol===protocol){fs.unlinkSync(lock);server.close();return}
  if(older)fs.writeFileSync(archive(older.pid),JSON.stringify(older));
  server.once('close',startMonitoring());
  const tmp=address+'.'+instance+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify({instance,pid:process.pid,port:a.port,protocol,entry:path.join(root,serverFile)}));
  fs.renameSync(tmp,address);fs.unlinkSync(lock);
 });
 function wake(id:string,revision:number,mid:string,delivery:string|undefined,text:string,permitted?:()=>boolean){
  const view=new DeskSession(id,revision);
  sessions.set(id,view);
  void resumeAttend(id,view,mid,delivery,text,permitted).catch(e=>{
   const a=read(id);
   if(!a.pid&&a.status==='answered'&&a.revision===view.revision){a.error=reason(e);persist(a,a.event)}
  }).finally(()=>{sessions.delete(id);closeView(view);view.finish('uncertain')}).catch(()=>process.emitWarning('恢复状态待核对'));
 }
 function startDesk(id:string,revision:number,expected?:number,automatic=false){
  const r=read(id);
  if(sessions.has(id)||r.status!=='awaiting_confirmation'||(expected!==undefined&&expected!==r.event)||
     !revision||revision!==r.revision||cancelled(id))fail('请重新核对任务');
  requireActive(r,automatic?'workspace':'copy');
  requirePrerequisites(r);
  const view=new DeskSession(id,r.revision);
  sessions.set(id,view);
  void attend(id,view).catch(e=>{
   const a=read(id);
   if(a.status==='awaiting_confirmation'&&a.revision===view.revision){a.error=reason(e);persist(a,a.event)}
  }).finally(()=>{sessions.delete(id);closeView(view);view.finish('uncertain')}).catch(()=>process.emitWarning('终端状态需要核对'));
 }
 const automatic=setInterval(()=>{
  if(migrationActive()||!server.listening||current()?.instance!==instance)return;
  try{
   refreshLocation();
   if(store().db.prepare("SELECT 1 FROM meta WHERE key GLOB 'auto:message:*' OR key GLOB 'upgrade:send:*' LIMIT 1").get()){
    last=Date.now();
    syncRegisteredSites();
    takeAgentMessages(instance,item=>{
     const {r,mid,delivery,text}=item;
     const session=sessions.get(r.id);
     if(session)session.deliverAgent(item);
     else if(!r.pid&&r.status==='answered')wake(r.id,r.revision,mid,delivery,text,item.permitted);
    });
   }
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
 const idle=setInterval(()=>{if(!sessions.size&&!diskBusy()&&Date.now()-last>3600000)server.close()},60000);idle.unref();
}
