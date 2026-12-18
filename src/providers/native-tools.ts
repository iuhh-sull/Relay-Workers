import {CapabilityDenied,type Reason} from '../permissions/denial.js';
import {randomBytes} from 'node:crypto';
import type {LiveTools} from '../permissions/toolset.js';
import {safeName} from '../permissions/material.js';

export const isNativeCommand=(name:unknown):name is 'exec_command'|'write_stdin'=>
 name==='exec_command'||name==='write_stdin';

// Keep Codex's own unified_exec API, terminal and session table. The image
// supplies the command entry point. Never rely on the CLI honouring $SHELL
// or allow a command to be parsed by an unrestricted login shell first.
export function nativeCommand(name:'exec_command'|'write_stdin',args:any,live:LiveTools,kind:string){
 const reject=(why:Reason):never=>{throw new CapabilityDenied('run',why,
  why==='format'||why==='path'?'arguments':'policy',name,kind)};
 if(live.choice.run==='off')reject('disabled');
 if(!live.nativeExec||live.structured||live.available.run!=='allow'||live.choice.run!=='allow')reject('mode');
 if(!live.connected||!live.installed||!live.ready||!live.declared.includes('run'))reject('offline');
 if(!args||typeof args!=='object'||Array.isArray(args))reject('format');
 const fields=name==='exec_command'?['cmd','workdir','tty','login','shell','sandbox_permissions']:['session_id','chars'];
 if(Object.keys(args).some(k=>!fields.includes(k)&&k!=='yield_time_ms'&&k!=='max_output_tokens'))reject('format');
 for(const k of ['yield_time_ms','max_output_tokens'])if(Object.hasOwn(args,k)&&
   (!Number.isSafeInteger(args[k])||args[k]<0))reject('format');
 if(name==='write_stdin'){
  if(!Number.isSafeInteger(args.session_id)||args.session_id<0||
     (args.chars!==undefined&&typeof args.chars!=='string'))reject('format');
  return {args,run:undefined};
 }
 if(args.sandbox_permissions!==undefined&&args.sandbox_permissions!=='use_default')reject('disabled');
 if(args.shell!==undefined&&!['bash','/bin/bash','/usr/bin/bash'].includes(args.shell))reject('mode');
 if(typeof args.cmd!=='string'||!args.cmd.trim()||args.cmd.includes('\0')||
    ['tty','login'].some(k=>Object.hasOwn(args,k)&&typeof args[k]!=='boolean'))reject('format');
 let cwd='';
 if(args.workdir!==undefined){
  if(typeof args.workdir!=='string')reject('format');
  if(!['.','./','/work','/work/'].includes(args.workdir)){
   try{cwd=safeName(args.workdir.replace(/^\/work\//,'').replace(/^(?:\.\/)+/,'').replace(/\/$/,''),true)}
   catch{reject('path')}
  }
 }
 // Single-quote the entire user program as one argument to the fixed
 // launcher. Even an apply_patch heredoc must go through the same gate.
 // A key belongs to the fixed launcher, never to the shell program or its
 // argument digest. Two concurrent cells can run the exact same command.
 const permitId=live.dynamicSteps||live.agents?randomBytes(16).toString('hex'):undefined;
 const cmd='exec "$RELAY_TASK_SHELL" -c '+ "'"+args.cmd.replaceAll("'","'\\''")+"'"+(permitId?' '+permitId:'');
 if(Buffer.byteLength(cmd)>=131072)reject('format');
 const {tty,yield_time_ms,max_output_tokens}=args;
 return {args:{cmd,shell:'/bin/bash',login:false,workdir:cwd||'.',tty,yield_time_ms,max_output_tokens},
  run:{command:args.cmd,seconds:0,...(cwd?{cwd}:{})},permitId};
}
