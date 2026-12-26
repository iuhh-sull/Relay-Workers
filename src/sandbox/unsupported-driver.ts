import {statSync} from 'node:fs';
import path from 'node:path';
import {fail} from '../core/errors.js';
import {UNSUPPORTED_CAPABILITIES,type SandboxDriver,type SandboxHandle,type SandboxLaunchSpec,type SandboxProbeResult} from './driver.js';

function binaryPresent(name:string,env:NodeJS.ProcessEnv,exists:(file:string)=>boolean,extraDirs:string[]=[]){
 const dirs=[...(env.PATH??'').split(':').filter(Boolean),...extraDirs];
 return dirs.some(dir=>exists(path.posix.join(dir,name)));
}

const defaultExists=(file:string)=>Boolean(statSync(file,{throwIfNoEntry:false})?.isFile());

export class DarwinUnsupportedDriver implements SandboxDriver {
 readonly id='darwin-unsupported' as const;
 readonly capabilities=UNSUPPORTED_CAPABILITIES;
 readonly unavailableMessage='macOS 暂未启用内置隔离沙箱，请使用 Windows WSL2 或原生 Linux bwrap';
 constructor(private readonly exists:(file:string)=>boolean=defaultExists){}
 supported(){return false}
 resolveGuestPath():string{return fail(this.unavailableMessage)}
 launch(_spec:SandboxLaunchSpec):SandboxHandle{return fail(this.unavailableMessage)}
 scopeKey(){return 'darwin-unsupported'}
 async probe(env:NodeJS.ProcessEnv):Promise<SandboxProbeResult>{
  const limactl=binaryPresent('limactl',env,this.exists,['/opt/homebrew/bin','/usr/local/bin']);
  const apple_container=binaryPresent('container',env,this.exists,['/usr/local/bin','/opt/homebrew/bin']);
  const sandbox_exec_deprecated=this.exists('/usr/bin/sandbox-exec');
  return {
   driver:this.id,
   ok:false,
   stage:'platform',
   capabilities:this.capabilities,
   distro_error:'macos_vm_required',
   missing_tools:[],
   retry_hint:'macOS 需独立 Linux microVM（如 Lima / Virtualization.framework）驱动；当前版本支持 Windows WSL2 与原生 Linux bwrap。',
   details:{limactl,apple_container,sandbox_exec_deprecated}
  };
 }
}

export class UnsupportedSandboxDriver implements SandboxDriver {
 readonly id='unsupported' as const;
 readonly capabilities=UNSUPPORTED_CAPABILITIES;
 readonly unavailableMessage='当前平台未提供隔离沙箱驱动';
 supported(){return false}
 resolveGuestPath():string{return fail(this.unavailableMessage)}
 launch(_spec:SandboxLaunchSpec):SandboxHandle{return fail(this.unavailableMessage)}
 scopeKey(){return 'unsupported'}
 async probe():Promise<SandboxProbeResult>{
  return {
   driver:this.id,
   ok:false,
   stage:'platform',
   capabilities:this.capabilities,
   distro_error:'platform_unsupported',
   missing_tools:[],
   retry_hint:'当前版本仅支持 Windows WSL2 与原生 Linux bwrap 沙箱驱动。'
  };
 }
}
