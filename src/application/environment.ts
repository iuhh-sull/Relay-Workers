import {z} from 'zod';
import {inspectBox} from '../box.js';
import {rehearsal} from '../core/variant.js';
import {activeSandboxDriver,resolveSandboxDriver} from '../sandbox/registry.js';

// This explicit, local-only check does not look up credentials, query a
// provider, mount project files or reuse a live task's terminal.
const request=z.strictObject({op:z.literal('inspect')});
const tools=['python3','pytest','gcc','g++','cmake','make','git','node','rustc','java',
 'blender','ffmpeg','convert','pdftotext','libreoffice','tesseract'];
type Probe={ok:boolean,available?:string[],clean?:boolean,loopback_only?:boolean,
 command_isolation?:boolean,control_check?:boolean,stage?:string,distro_error?:string,
 memory_gib?:number,loopback?:boolean,missing_tools?:string[],landlock_abi?:number|null,driver?:string};
export function environmentReport(info:Probe|undefined,platform:NodeJS.Platform=process.platform,demo=rehearsal,supported?:boolean){
 const driver=resolveSandboxDriver(platform);
 const platformSupported=supported??driver.supported(platform==='win32'?{SystemRoot:process.env.SystemRoot||'C:\\Windows'}:process.env);
 const available=Array.isArray(info?.available)?info.available:[];
 const sandbox=info?.clean===true&&info.loopback_only===true;
 const cli=sandbox&&['codex','codex-code-mode-host'].every(name=>available.includes(name));
 const terminal=cli&&info?.control_check===true;
 const execution=terminal&&info?.command_isolation===true;
 const reason=demo?'demo':!platformSupported?'platform':!sandbox?'sandbox':!cli?'cli':
   !terminal?'terminal':!execution?'execution':'ready';
 return {local_only:true,reason,platform,driver:info?.driver??driver.id,node:process.versions.node,
  stage:info?.stage,distro_error:info?.distro_error,missing_tools:info?.missing_tools??[],landlock_abi:info?.landlock_abi,
  memory_gib:info?.memory_gib,loopback:info?.loopback,sandbox,cli,terminal,execution,tools:sandbox?tools.filter(t=>available.includes(t)):[]};
}
let pending:Promise<ReturnType<typeof environmentReport>>|undefined;
export async function localEnvironment(input:unknown){
 request.parse(input);
 const driver=activeSandboxDriver();
 const supported=driver.supported();
 if(rehearsal||!supported)return environmentReport(undefined,process.platform,rehearsal,supported);
 return pending??=inspectBox(driver).then(info=>environmentReport(info,process.platform,rehearsal,supported)).finally(()=>{pending=undefined});
}
