import {PackageDownloads} from './transport/package-download.js';
import {allowedTools} from './permissions/live-tools.js';
import {reserveBox} from './orchestration/compute.js';
import type {Compute} from '../shared/compute.js';
import {stageCopy} from './runtime/copy-io.js';
import type {RecordJob} from './state.js';
import {collectCopy} from './artifacts/collect.js';
import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {sandboxSettings} from './application/sandbox.js';
import {setTimeout as delay} from 'node:timers/promises';
import {safeEnv} from './gateway.js';
import {type Files,root,fail,WorkerError} from './policy.js';
import type {SandboxDriver,SandboxHandle} from './sandbox/driver.js';
import {activeSandboxDriver} from './sandbox/registry.js';

export type Relay=(r:{body:string,headers:Record<string,string>},emit?:(data:string)=>void)=>Promise<{code:number,data:string}>
import {bridgeErrors,BridgeError} from './runtime/bridge-error.js';
export {BridgeError};
export class Box {
 readonly id=randomUUID();
 readonly driver:SandboxDriver;
 private handle:SandboxHandle;
 private child:ChildProcessWithoutNullStreams;
 private downloads?:PackageDownloads;
 private dropping=false;
 private noise=0;
 private pending?:{id:string,renew:()=>void,resolve:(v:any)=>void,reject:(e:unknown)=>void};
 private closed=false;
 private exhausted=false;
 private storageFull=false;
 private msg='';
 readonly effective?:Compute;
 constructor(seconds=60,signal?:AbortSignal,diskBytes=0,task?:RecordJob,driver:SandboxDriver=activeSandboxDriver()){
  this.driver=driver;
  if(signal?.aborted)fail('沙箱启动已取消');
  const env=safeEnv();
  if(!driver.supported(env))fail(driver.unavailableMessage);
  const settings=sandboxSettings();
  const grant=task&&allowedTools(task).run==='allow';
  const request=task?.compute&&!grant?{id:task.id,compute:{...task.compute,gpu_access:false,packages:false,workspace_cli:false}}:task;
  const release=reserveBox(request??{id:this.id},this.id,diskBytes);
  const profile=this.effective=release.effective;
  try{
   this.handle=driver.launch({
    id:this.id,
    seconds:seconds?seconds+30:0,
    diskBytes,
    loopback:settings.loopback,
    profile,
    scriptPath:path.join(root,'sandbox','launch.sh'),
    env
   });
   this.child=this.handle.child;
   if(profile.packages&&task&&grant){
    this.downloads=new PackageDownloads(profile.package_hosts,
     ()=>!this.closed&&!signal?.aborted&&allowedTools(task).run==='allow',
     frame=>new Promise<void>((resolve,reject)=>{
      if(!this.child.stdin.writable)return reject(Error('download channel closed'));
      this.child.stdin.write(JSON.stringify({registry_reply:frame})+'\n',error=>error?reject(error):resolve());
     }));
   }
   this.child.once('close',()=>{this.downloads?.close();try{release()}catch{process.emitWarning('沙箱资源记录等待清理')}});
  }catch(error){release();throw error}
  this.child.on('error',()=>this.stop());
  this.child.stdin.on('error',()=>this.stop());
  // Only recognize systemd's own result, never echo stderr or infer an OOM
  // from SIGKILL alone (which can also be a user cancellation).
  let status='';
  this.child.stderr.setEncoding('utf8').on('data',(chunk:string)=>{
   status+=chunk;
   if(status.includes('relay-workspace-full'))this.storageFull=true;
   if(/(?:^|[\r\n])Finished with result: oom-kill\.?\r?\n/.test(status))this.exhausted=true;
   status=status.slice(-128);
  });
  this.child.stdout.on('error',()=>this.stop());
  this.child.stderr.on('error',()=>this.stop());
  this.child.stdout.setEncoding('utf8').on('data',(s:string)=>{
    // stop() has explicitly rejected the last request. Its final in-flight
    // reply is expected while the child drains stdout before closing.
    if(this.closed&&!this.pending)return;
    const parts=s.split('\n');
    for(const [index,chunk] of parts.entries()){
     if(!this.dropping)this.msg+=chunk;
     if(this.msg.length>48000000){this.msg='';this.dropping=true}
     if(index===parts.length-1){
      if(this.msg.length>65536&&this.msg.startsWith('{'))this.pending?.renew();
      break;
     }
     const line=this.msg;this.msg='';
     if(this.dropping){this.dropping=false;this.warn();continue}
     let obj;
     try{obj=JSON.parse(line)}catch{this.warn();continue}
     if(obj?.registry_request&&this.downloads&&!obj.rpc_id){
      this.pending?.renew();
      void this.downloads.handle(obj.registry_request).catch(()=>this.stop());
      continue;
     }
     const p=this.pending;
     if(!p||!obj||obj.rpc_id!==p.id){this.warn();continue}
     this.pending=undefined;
     delete obj.rpc_id;
     if(obj.error)p.reject(new BridgeError(Object.hasOwn(bridgeErrors,obj.error)?obj.error:'bridge_error'));
     else p.resolve(obj);
    }
  });
  this.child.on('close',()=>{this.closed=true;this.pending?.reject(this.storageFull?new BridgeError('storage_full'):this.exhausted?new BridgeError('sandbox_oom'):new WorkerError('隔离进程已退出，请检查 WSL 与镜像'));this.pending=undefined});
  const abort=()=>this.stop();
  signal?.addEventListener('abort',abort,{once:true});
  this.child.once('close',()=>signal?.removeEventListener('abort',abort));
 }
 private warn(){
  if(++this.noise===1)process.emitWarning('已忽略桥接输出中的非协议行或过期回执');
 }
 async ask(q:Record<string,unknown>,progress?:(signal:'timeout'|'data')=>void):Promise<any>{
  const id=randomUUID(),data=JSON.stringify({...q,rpc_id:id})+'\n';
  if(Buffer.byteLength(data)>48000000)fail('容器请求过大');
  const timeout=q.op==='exec'?Number(q.seconds)?Number(q.seconds)*1000+30000:0:
    ['get','put','list','put_block','digest','sync_put','sync_block','sync_delta'].includes(String(q.op))?120000:q.op==='poll'?5000:30000;
  // Only poll is repeatable. The Python bridge caches the completed reply
  // under this exact ID, including frames, key acknowledgements and decisions.
  for(let n=0;;n++){
   if(this.closed)throw new BridgeError(this.storageFull?'storage_full':this.exhausted?'sandbox_oom':'offline');
   if(this.pending)fail('容器忙，请等待当前操作');
   let timer:ReturnType<typeof setTimeout>|undefined;
   try{
    return await new Promise<any>((resolve,reject)=>{
     const renew=()=>{
      if(!timeout)return;
      clearTimeout(timer);
      timer=setTimeout(()=>{
       if(this.pending?.id!==id)return;
       this.pending=undefined;
       reject(new BridgeError('rpc_timeout',q.op==='poll'));
      },timeout);
     };
     this.pending={id,renew:()=>{renew();progress?.('data')},resolve,reject};
     renew();
     try{this.child.stdin.write(data)}catch{this.pending=undefined;reject(new BridgeError('offline'))}
    })
   }catch(e){
    if(e instanceof BridgeError&&e.code==='rpc_timeout')progress?.('timeout');
    if(!(e instanceof BridgeError&&e.transient)||n>=2||this.closed)throw e;
    await delay(125*(n+1))
   }finally{clearTimeout(timer)}
  }
 }
 cachePackages(key:string,revision:string){this.downloads?.cachePackages(key,revision)}
 syncDelta=false;
 syncRanges=false;
 syncSparse=false;
 async info(requireExecution=false,checkPty=false){
  const res=await this.ask({op:'info',check_pty:checkPty});
  if(!res.loopback_only||!res.clean)fail('沙箱启动检查未通过');
  if(!res.packages_enabled)this.downloads?.close();
  if(res.loopback_requested&&!res.loopback)fail(this.effective?.packages?
    '软件源下载需要私有回环、Landlock ABI 4 和 libseccomp2。可在本次设置中关闭软件源下载，保留工作区 CLI。':
    '容器私有回环测试不可用，请检查 Landlock ABI 4、libseccomp2 与独立网络，或在设置中关闭私有回环');
  if(requireExecution&&res.command_isolation!==true)
   fail('命令隔离不可用，请检查 WSL 的 Landlock ABI 3 与镜像 libseccomp2，或选择读写副本');
  this.syncDelta=res.sync_delta===1;
  this.syncRanges=this.syncDelta&&res.sync_ranges===1;
  this.syncSparse=this.syncDelta&&res.sync_sparse===1;
  return res
 }
 private originals=new Set<string>();
 private baseline?:Files;
 private checkpointId?:string;
 async stage(files:Files,source?:{r:RecordJob,base:Files}){
  this.originals=new Set(files.keys());
  let bytes=0;
  const expanded=!!this.effective?.workspace_cli||files.size>500||[...files.keys()].some(name=>/\.pyd$/i.test(name))||[...files.values()].some(b=>!Buffer.isBuffer(b)||(bytes+=b.length)>67108864);
  this.baseline=expanded?new Map(files):undefined;
  this.checkpointId=expanded?randomUUID():undefined;
  await stageCopy(files,this.checkpointId,q=>this.ask(q),source);
 }
 get syncCheckpoint(){return this.checkpointId??=randomUUID()}
 addInputs(inputs:Files,original:Files){
  this.baseline??=new Map(original);
  for(const [name,data] of inputs){
   this.originals.add(name);
   this.baseline.set(name,data);
  }
 }
 async collect(mode?:'checkpoint'):Promise<Files>{
  return collectCopy(q=>this.ask(q),this.originals,this.baseline,mode==='checkpoint'?this.checkpointId:undefined);
 }
 async close(){
  if(this.closed)return;
  this.downloads?.close();
  this.child.stdin.end();
  await new Promise<void>(r=>{const t=setTimeout(()=>{this.stop();r()},2000);this.child.once('close',()=>{clearTimeout(t);r()})})
 }
 stop(){
  if(this.closed)return;
  this.closed=true;
  this.pending?.reject(new WorkerError('已停止沙箱'));this.pending=undefined;
  this.downloads?.close();
  this.handle.stop();
 }
}
export async function inspectBox(driver:SandboxDriver=activeSandboxDriver()){
 let box:Box|undefined;
 try{
  box=new Box(60,undefined,0,undefined,driver);
  const info=await box.info(false,true);
  const missing_tools=['codex','codex-code-mode-host','python3'].filter(t=>!info.available?.includes(t));
  const stage=missing_tools.length?'components':!info.control_check?'pty':!info.command_isolation?'isolation':'ready';
  return {...info,ok:stage==='ready',stage,missing_tools,landlock_abi:info.landlock_abi??null,
   driver:driver.id,capabilities:driver.capabilities,
   retry_hint:stage==='ready'?undefined:'检查沙箱镜像组件、Landlock ABI 3 和 libseccomp2'};
 }catch(e){
  const diagnosis=await driver.probe(safeEnv());
  return {...diagnosis,ok:false,bridge_error:e instanceof BridgeError?e.code:undefined,landlock_abi:null};
 }finally{await box?.close()}
}
