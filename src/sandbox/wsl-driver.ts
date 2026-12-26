import {spawn,type ChildProcessWithoutNullStreams,type SpawnOptionsWithoutStdio} from 'node:child_process';
import path from 'node:path';
import {diagnoseWsl,wslArgs,wslPath} from '../config/windows.js';
import {fail} from '../core/errors.js';
import {launchRunArgs,type SandboxCapabilities,type SandboxDriver,type SandboxHandle,type SandboxLaunchSpec,type SandboxProbeResult} from './driver.js';

export interface WslDriverDeps {
 platform?:NodeJS.Platform;
 spawn?:(command:string,args:readonly string[],options:SpawnOptionsWithoutStdio)=>ChildProcessWithoutNullStreams;
 spawnDetached?:(command:string,args:readonly string[],options:{windowsHide:boolean,stdio:'ignore',env:NodeJS.ProcessEnv,timeout:number})=>{on:(ev:'error',cb:()=>void)=>unknown,unref:()=>unknown};
 wslArgs?:(env?:NodeJS.ProcessEnv)=>string[];
 wslPath?:(file:string,env:NodeJS.ProcessEnv)=>string;
 diagnoseWsl?:(env:NodeJS.ProcessEnv)=>Promise<{stage:SandboxProbeResult['stage'],distro_error:string|undefined,missing_tools:string[]}>;
}

export const WSL_CAPABILITIES:Readonly<SandboxCapabilities>=Object.freeze({
 available:true,
 mountIsolation:true,
 networkIsolation:true,
 commandIsolation:true,
 cgroupLimits:true,
 gpuPassthrough:true,
 helperScripts:true
});

export class WslSandboxDriver implements SandboxDriver {
 readonly id='wsl' as const;
 readonly capabilities=WSL_CAPABILITIES;
 readonly unavailableMessage='当前平台未提供 Windows WSL 环境';
 private readonly deps:Required<WslDriverDeps>;
 constructor(deps:WslDriverDeps={}){
  this.deps={
   platform:deps.platform??process.platform,
   spawn:deps.spawn??((cmd,args,opts)=>spawn(cmd,args,opts)),
   spawnDetached:deps.spawnDetached??((cmd,args,opts)=>spawn(cmd,args,opts)),
   wslArgs:deps.wslArgs??wslArgs,
   wslPath:deps.wslPath??((file,env)=>wslPath(file,env)),
   diagnoseWsl:deps.diagnoseWsl??diagnoseWsl
  };
 }
 supported(env:NodeJS.ProcessEnv=process.env){
  return this.deps.platform==='win32'&&Boolean(env.SystemRoot);
 }
 resolveGuestPath(hostPath:string,env:NodeJS.ProcessEnv){
  if(!this.supported(env))fail(this.unavailableMessage);
  return this.deps.wslPath(hostPath,env);
 }
 scopeKey(env:NodeJS.ProcessEnv=process.env){
  return 'wsl:'+this.deps.wslArgs(env).join(' ');
 }
 launch(spec:SandboxLaunchSpec):SandboxHandle{
  if(!this.supported(spec.env))fail(this.unavailableMessage);
  const exe=path.win32.join(spec.env.SystemRoot!,'System32','wsl.exe');
  const script=this.resolveGuestPath(spec.scriptPath,spec.env);
  const baseArgs=[...this.deps.wslArgs(spec.env),'--exec','/bin/bash',script,spec.id,String(spec.seconds)];
  const child=this.deps.spawn(exe,[...baseArgs,...launchRunArgs(spec)],{windowsHide:true,env:spec.env,stdio:'pipe'});
  let stopped=false;
  return {
   child,
   stop:()=>{
    if(stopped)return;
    stopped=true;
    child.kill();
    const s=this.deps.spawnDetached(exe,[...baseArgs,'stop'],{windowsHide:true,stdio:'ignore',env:spec.env,timeout:8000});
    s.on('error',()=>{});
    s.unref();
   }
  };
 }
 async probe(env:NodeJS.ProcessEnv):Promise<SandboxProbeResult>{
  if(!this.supported(env)){
   return {
    driver:this.id,
    ok:false,
    stage:'platform',
    capabilities:this.capabilities,
    distro_error:'windows_required',
    missing_tools:[],
    retry_hint:'检查 WSL 发行版、systemd、bwrap 和隔离镜像。可用 RELAY_WSL_DISTRO 指定 Ubuntu。'
   };
  }
  const diagnosis=await this.deps.diagnoseWsl(env);
  return {
   driver:this.id,
   ok:false,
   ...diagnosis,
   capabilities:this.capabilities,
   retry_hint:'检查 WSL 发行版、systemd、bwrap 和隔离镜像。可用 RELAY_WSL_DISTRO 指定 Ubuntu。'
  };
 }
}
