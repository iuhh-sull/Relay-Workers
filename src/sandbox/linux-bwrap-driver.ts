import {execFile,spawn,type ChildProcessWithoutNullStreams,type SpawnOptionsWithoutStdio} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import {fail} from '../core/errors.js';
import {launchRunArgs,type SandboxCapabilities,type SandboxDriver,type SandboxHandle,type SandboxLaunchSpec,type SandboxProbeResult} from './driver.js';
import {buildLinuxProbeScript,parseLinuxCheck} from './linux-probe.js';

export interface LinuxBwrapDriverDeps {
 platform?:NodeJS.Platform;
 bashPath?:string;
 shPath?:string;
 spawn?:(command:string,args:readonly string[],options:SpawnOptionsWithoutStdio)=>ChildProcessWithoutNullStreams;
 spawnDetached?:(command:string,args:readonly string[],options:{stdio:'ignore',env:NodeJS.ProcessEnv,timeout:number})=>{on:(ev:'error',cb:()=>void)=>unknown,unref:()=>unknown};
 runProbe?:(sh:string,script:string,env:NodeJS.ProcessEnv)=>Promise<string>;
}

export const LINUX_BWRAP_CAPABILITIES:Readonly<SandboxCapabilities>=Object.freeze({
 available:true,
 mountIsolation:true,
 networkIsolation:true,
 commandIsolation:true,
 cgroupLimits:true,
 gpuPassthrough:false,
 helperScripts:true
});

async function defaultRunProbe(sh:string,script:string,env:NodeJS.ProcessEnv){
 const req=promisify(execFile)(sh,['-c',script],{env,timeout:8000,maxBuffer:8192,encoding:'utf8'});
 req.child.stdin?.end();
 const {stdout}=await req;
 return stdout;
}

export class LinuxBwrapDriver implements SandboxDriver {
 readonly id='linux-bwrap' as const;
 readonly capabilities=LINUX_BWRAP_CAPABILITIES;
 readonly unavailableMessage='当前平台未提供原生 Linux bwrap 沙箱环境';
 private readonly deps:Required<LinuxBwrapDriverDeps>;
 constructor(deps:LinuxBwrapDriverDeps={}){
  this.deps={
   platform:deps.platform??process.platform,
   bashPath:deps.bashPath??'/bin/bash',
   shPath:deps.shPath??'/bin/sh',
   spawn:deps.spawn??((cmd,args,opts)=>spawn(cmd,args,opts)),
   spawnDetached:deps.spawnDetached??((cmd,args,opts)=>spawn(cmd,args,opts)),
   runProbe:deps.runProbe??defaultRunProbe
  };
 }
 supported(){
  return this.deps.platform==='linux';
 }
 resolveGuestPath(hostPath:string){
  if(!this.supported())fail(this.unavailableMessage);
  if(!path.posix.isAbsolute(hostPath)||/[\r\n\x00]/.test(hostPath))fail('沙箱脚本路径无效');
  return hostPath;
 }
 scopeKey(){
  return 'linux-bwrap';
 }
 launch(spec:SandboxLaunchSpec):SandboxHandle{
  if(!this.supported())fail(this.unavailableMessage);
  const script=this.resolveGuestPath(spec.scriptPath);
  const baseArgs=[script,spec.id,String(spec.seconds)];
  const child=this.deps.spawn(this.deps.bashPath,[...baseArgs,...launchRunArgs(spec)],{env:spec.env,stdio:'pipe'});
  let stopped=false;
  return {
   child,
   stop:()=>{
    if(stopped)return;
    stopped=true;
    child.kill();
    const s=this.deps.spawnDetached(this.deps.bashPath,[...baseArgs,'stop'],{stdio:'ignore',env:spec.env,timeout:8000});
    s.on('error',()=>{});
    s.unref();
   }
  };
 }
 async probe(env:NodeJS.ProcessEnv):Promise<SandboxProbeResult>{
  if(!this.supported()){
   return {
    driver:this.id,
    ok:false,
    stage:'platform',
    capabilities:this.capabilities,
    distro_error:'platform_unsupported',
    missing_tools:[],
    retry_hint:'原生 Linux bwrap 驱动仅适用于 Linux 宿主机。'
   };
  }
  const script=buildLinuxProbeScript({requireUbuntu:false});
  let stdout='';
  try{
   stdout=await this.deps.runProbe(this.deps.shPath,script,env);
  }catch{stdout=''}
  const diagnosis=parseLinuxCheck(stdout,this.id);
  return {
   driver:this.id,
   ok:false,
   ...diagnosis,
   capabilities:this.capabilities,
   retry_hint:'检查本机 Linux 的 bwrap、systemd --user、userns 权限与隔离镜像（~/.local/share/relay-workers-v2/current）。'
  };
 }
}
