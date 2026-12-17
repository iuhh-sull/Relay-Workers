import {execFile} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import path from 'node:path';
import {promisify} from 'node:util';
import type {DeskSession} from '../application/delivery.js';
import {WorkerError,fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';
import {root} from '../config/paths.js';
import {powerShell} from '../config/windows.js';
import {safeEnv} from '../gateway.js';

type Launcher=(id:string,url:string,token:string)=>Promise<void>;
const launch:Launcher=async(id,url,token)=>{
 if(process.platform!=='win32'||rehearsal)fail('本机不支持独立接管，请选择页内接管');
 // Keep the one-use ticket out of argv, disk, browser responses and the CLI.
 await promisify(execFile)(powerShell(),['-NoProfile','-NonInteractive','-File',path.join(root,'open.ps1'),
  '-JobId',id,'-Node',process.execPath,'-Attach'],{cwd:root,windowsHide:true,timeout:9000,
   env:{...safeEnv(),RELAY_ATTACH_URL:url,RELAY_ATTACH_TOKEN:token}});
};
type Pending={token:string,until:number,finish:(ok:boolean)=>void};

// Bind each launch to the exact in-memory session. Acquire only when a console
// has a working TTY and sends watch, never on launch or from an HTTP query.
export class NativeWindows {
 private pending=new Map<DeskSession,Pending>();
 private connected=new Map<DeskSession,string>();
 constructor(private start:Launcher=launch){}
 attached(view:DeskSession){return this.connected.has(view)&&view.controlled()}
 async open(view:DeskSession,url:string){
  if(!view.keys)fail('终端尚未就绪，请稍后再试');
  if(view.controlled()||this.pending.has(view))fail('终端已接管或正在打开，请先归还');
  const token=randomBytes(32).toString('hex');
  return new Promise<{ok:true}>((resolve,reject)=>{
   const finish=(ok:boolean)=>{
    if(this.pending.get(view)!==ticket)return;
    clearTimeout(timer);
    this.pending.delete(view);
    if(ok)resolve({ok:true});
    else reject(new WorkerError('本地终端未连接，请选择页内接管'));
   };
   const timer=setTimeout(()=>finish(false),12000);
   const ticket={token,until:Date.now()+12000,finish};
   this.pending.set(view,ticket);
   void this.start(view.id,url,token).catch(()=>finish(false));
  });
 }
 consume(view:DeskSession,authorization:string|undefined){
  const ticket=this.pending.get(view);
  if(!ticket?.token||Date.now()>=ticket.until||authorization!=='Bearer '+ticket.token)return;
  ticket.token='';
  const owner=randomUUID();
  let generation:number|undefined;
  return {
   acquire:()=>{
    if(this.pending.get(view)!==ticket||Date.now()>=ticket.until||!view.keys||generation!==undefined)
     fail('本地终端接管已过期');
    generation=view.lease.control({op:'acquire',owner}).generation;
    this.connected.set(view,owner);
    ticket.finish(true);
   },
   credentials:()=>({owner,generation}),
   renew:()=>view.lease.control({op:'renew',owner,generation}),
   release:()=>{
    ticket.finish(false);
    if(this.connected.get(view)!==owner)return;
    this.connected.delete(view);
    try{view.lease.control({op:'release',owner,generation})}catch{/* expired or replaced */}
   }
  };
 }
 cancel(session?:DeskSession){
  for(const [view,ticket] of this.pending)if(!session||session===view)ticket.finish(false);
 }
}
