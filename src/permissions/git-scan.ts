import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface GitProbeOptions {
 enabled?:boolean;
 timeoutMs?:number;
 maxBuffer?:number;
}

function cleanGitEnv(env:NodeJS.ProcessEnv=process.env):NodeJS.ProcessEnv{
 const keep=process.platform==='win32'?['Path','PATH','SystemRoot','WINDIR','ComSpec']:['PATH'];
 const base:NodeJS.ProcessEnv={};
 for(const k of keep)if(env[k]!==undefined)base[k]=env[k];
 return {
  ...base,
  GIT_OPTIONAL_LOCKS:'0',
  GIT_TERMINAL_PROMPT:'0',
  GIT_CONFIG_NOSYSTEM:'1',
  GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
  GIT_LFS_SKIP_SMUDGE:'1',
  GIT_ASKPASS:''
 };
}

function sameFolder(a:string,b:string){
 const pa=path.resolve(a),pb=path.resolve(b);
 return process.platform==='win32'?pa.toLowerCase()===pb.toLowerCase():pa===pb;
}

// Strictly read-only candidate enumeration for ordinary Git repositories.
// Never writes .git/index, never holds optional locks, never runs fsmonitor,
// and never loads user/system gitconfig. Returns undefined to transparently
// fall back to full directory walk on any edge case or error.
export function probeGitFiles(folder:string,options:GitProbeOptions={}):string[]|undefined{
 if(options.enabled===false||process.env.RELAY_GIT_FAST_SCAN==='0')return;
 const dotGit=fs.lstatSync(path.join(folder,'.git'),{throwIfNoEntry:false});
 if(!dotGit||!dotGit.isDirectory()||dotGit.isSymbolicLink())return;
 if(fs.lstatSync(path.join(folder,'.gitmodules'),{throwIfNoEntry:false}))return;

 const env=cleanGitEnv();
 const common=['--no-optional-locks','-C',folder,'-c','core.fsmonitor=false','-c','core.untrackedCache=false'];
 try{
  const rev=execFileSync('git',[...common,'rev-parse','--is-inside-work-tree','--show-toplevel'],{
   env,shell:false,windowsHide:true,timeout:2000,maxBuffer:65536,encoding:'utf8',stdio:['ignore','pipe','ignore']
  }).trim().split(/\r?\n/);
  if(rev.length<2||rev[0]!=='true'||!sameFolder(rev[1],folder))return;

  const raw=execFileSync('git',[
   ...common,'-c','core.quotePath=false',
   'ls-files','-z','--cached','--others',
   '--exclude-per-directory=.gitignore','--exclude=.git','--exclude=node_modules'
  ],{
   env,shell:false,windowsHide:true,
   timeout:options.timeoutMs??3000,
   maxBuffer:options.maxBuffer??32*1024*1024,
   encoding:'utf8',
   stdio:['ignore','pipe','ignore']
  });
  const seen=new Set<string>();
  const out:string[]=[];
  for(const item of raw.split('\0')){
   if(!item||seen.has(item))continue;
   seen.add(item);
   out.push(item);
  }
  return out;
 }catch{
  return;
 }
}

// Negation patterns or rules mentioning rule filenames themselves can cause
// git ls-files exclusion sets to diverge from directory-tree walking.
export function gitIgnoreRequiresWalk(text:string){
 return /(?:^|[\r\n])\s*!/.test(text)||/\.(?:gitignore|relayignore|relayprivacy)/i.test(text);
}
