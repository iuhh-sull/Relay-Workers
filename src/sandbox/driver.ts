import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import type {Compute} from '../../shared/compute.js';

export type SandboxDriverId='wsl'|'linux-bwrap'|'darwin-unsupported'|'unsupported'|'mock';

export interface SandboxCapabilities {
 readonly available:boolean;
 readonly mountIsolation:boolean;
 readonly networkIsolation:boolean;
 readonly commandIsolation:boolean;
 readonly cgroupLimits:boolean;
 readonly gpuPassthrough:boolean;
 readonly helperScripts:boolean;
}

export const UNSUPPORTED_CAPABILITIES:Readonly<SandboxCapabilities>=Object.freeze({
 available:false,
 mountIsolation:false,
 networkIsolation:false,
 commandIsolation:false,
 cgroupLimits:false,
 gpuPassthrough:false,
 helperScripts:false
});

export interface SandboxProbeResult {
 driver:SandboxDriverId;
 ok:boolean;
 stage:'ready'|'platform'|'wsl'|'wsl_components'|'bwrap'|'image'|'launch';
 capabilities:Readonly<SandboxCapabilities>;
 distro_error?:string;
 missing_tools:string[];
 retry_hint?:string;
 details?:Record<string,unknown>;
}

export interface SandboxLaunchSpec {
 id:string;
 seconds:number;
 diskBytes:number;
 loopback:boolean;
 profile:Compute;
 scriptPath:string;
 env:NodeJS.ProcessEnv;
}

export interface SandboxHandle {
 readonly child:ChildProcessWithoutNullStreams;
 stop():void;
}

export interface SandboxDriver {
 readonly id:SandboxDriverId;
 readonly capabilities:Readonly<SandboxCapabilities>;
 readonly unavailableMessage:string;
 supported(env?:NodeJS.ProcessEnv):boolean;
 resolveGuestPath(hostPath:string,env:NodeJS.ProcessEnv):string;
 probe(env:NodeJS.ProcessEnv):Promise<SandboxProbeResult>;
 launch(spec:SandboxLaunchSpec):SandboxHandle;
 scopeKey?(env:NodeJS.ProcessEnv):string;
}

export function launchRunArgs(spec:SandboxLaunchSpec):string[]{
 const p=spec.profile;
 return [
  'run',
  String(p.memory_gib),
  spec.loopback?'1':'0',
  String(spec.diskBytes),
  String(p.cpu_percent),
  p.image,
  p.revision??'current',
  String(p.disk_mib),
  p.gpu_access?'1':'0',
  p.workspace_cli?'1':'0',
  p.packages?'1':'0',
  String(p.vram_mib)
 ];
}
