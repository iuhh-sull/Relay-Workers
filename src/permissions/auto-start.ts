import {checkDelegation} from '../config/compute.js';
import {type Content,contentHash} from './file-content.js';
import type {RecordJob} from '../state.js';
import {config,inputs,type Job} from '../task-policy.js';
import {destination} from '../config/site-access.js';
import {assistantCeiling,scopeConflict,type Ceiling} from './assistant.js';
import {workspace,workspaceIssue,emptyProjectGrant} from './workspaces.js';
import {access} from './task.js';
import {getLocal,setLocal} from './live-tools.js';
import {current} from '../sessions/records.js';
import {store,transaction,type Store} from '../storage/database.js';
import {fail} from '../core/errors.js';
import {rehearsal} from '../core/variant.js';

type Pinned={version:number,sites:[string,string][],copies:[string,Record<string,string>][]};
const pinsKey=(s:Store,id:string)=>'auto:grants:'+s.vault.digest(id);
const sha=contentHash;

// Legacy inbox folders are mutable. A local grant is tied to the exact files
// and actual site bindings that were present when the grant was made.
export function pinBundles(s:Store,id:string,version:number,policy:Ceiling|null){
 const bundles=policy?.auto_start_bundles??[];
 const k=pinsKey(s,id);
 if(!bundles.length){s.db.prepare('DELETE FROM meta WHERE key=?').run(k);return}
 const sites=(policy?.providers??[]).filter(name=>config.providers[name].backend==='codex');
 if(!sites.length||policy?.max_access==='text')fail('请为自动开始选择交互站点和文件权限');
 const pins:Pinned={version,sites:sites.map(name=>[name,destination(config.providers[name])]),copies:[]};
 for(const bundle of bundles){
  if(workspace(bundle,s))fail('本机项目请在工作区管理中设置');
  const files=inputs({bundle,provider:sites[0],network:'disabled'} as Job);
  if(!files.size)fail('空副本不能开启自动开始');
  pins.copies.push([bundle,Object.fromEntries([...files].map(([name,data])=>[name,sha(data)]))]);
 }
 setLocal(s,k,pins);
}

type Permit={event:number,revision:number,staged:string,ceiling:number,project?:number,destination:string,tools:number};
type Ticket={permit:Permit,until:number};
const queueKey=(id:string)=>'auto:pending:'+id;
function grant(r:RecordJob,s:Store,files?:Map<string,Content>):Permit|undefined{
 const j=r.job,assistant=r.assistant_id??'default';
 if(rehearsal||r.status!=='awaiting_confirmation'||r.backend!=='codex'||r.pid||r.from||r.handoff||
    !j.bundle||!r.event||!access(j)||j.classification!=='approved-copy'||j.workspace!=='isolated-copy'||
    j.fallback||j.approved_providers.length!==1||j.approved_providers[0]!==r.provider)return;
 const rule=assistantCeiling(assistant);
 if(scopeConflict(j,r.provider,rule)||rule.version!==(r.context?.configSnapshot?.ceiling?.version??0))return;
 const target=config.providers[r.provider],dest=r.context?.destination;
 if(!target||destination(target)!==dest)return;
 const w=workspace(j.bundle,s);
 if(w){
  if(r.compute)try{checkDelegation(r.compute,w.compute)}catch{return}
  if(w.mode==='confirm'||workspaceIssue(w,j,target)||r.context?.workspaceVersion!==w.version)return;
  if(files&&!files.size&&!emptyProjectGrant(w,j))return;
 }else{
  if(r.compute?.agents.max_threads||r.compute&&(r.compute.gpu!=='off'||r.compute.gpu_access||r.compute.packages||r.compute.workspace_cli))return;
  // Static inbox grants never included consent to search the public web.
  if(j.network!=='disabled')return;
  if(!rule.policy?.auto_start_bundles?.includes(j.bundle)||!rule.policy.providers?.includes(r.provider))return;
  const pins=getLocal<Pinned>(s,pinsKey(s,assistant));
  if(!pins||pins.version!==rule.version||!pins.sites.some(([name,value])=>name===r.provider&&value===dest))return;
  const manifest=pins.copies.find(([name])=>name===j.bundle)?.[1];
  if(!manifest)return;
  if(files&&(!files.size||!j.selected_files&&Object.keys(manifest).length!==files.size||
     [...files].some(([name,bytes])=>manifest[name]!==sha(bytes))))return;
 }
 const tools=getLocal<{version:number}>(s,'tools:job:'+r.id)?.version??0;
 return {event:r.event,revision:r.revision,staged:r.staged,ceiling:rule.version,project:w?.version,destination:dest,tools};
}
// Caller publishes this exact job revision and its receipt in the same
// transaction. Replaying an operation must not enqueue a second ticket.
export function queueAutoStart(s:Store,r:RecordJob,files:Map<string,Content>){
 if(!r.job.bundle||r.backend!=='codex'||rehearsal)return false;
 const match=grant(r,s,files);
 if(!match)return false;
 setLocal(s,queueKey(r.id),{permit:match,until:Date.now()+120_000});
 return true;
}
export function requestAutoStart(r:RecordJob,files:Map<string,Content>){
 if(!r.job.bundle||r.backend!=='codex'||rehearsal)return false;
 return transaction(s=>current(s,r.id).event===r.event&&queueAutoStart(s,r,files));
}
export function pendingAutoStart(id:string){
 return !!getLocal<Ticket>(store(),queueKey(id));
}
// The approved task and its file grant are unchanged by a queued follow-up.
// Move only this exact auto-start cursor, inside the message transaction.
export function advanceAutoStart(s:Store,r:RecordJob,event:number){
 if(r.status!=='awaiting_confirmation'||event!==Number(r.event)+1)return;
 const key=queueKey(r.id),ticket=getLocal<Ticket>(s,key);
 if(!ticket||ticket.permit.event!==r.event||ticket.permit.revision!==r.revision)return;
 ticket.permit.event=event;
 setLocal(s,key,ticket);
}
// No scan of historical job directories. Taking a ticket is an atomic,
// single-use step across desks. On an interrupted launch keep the draft.
export function takeAutoStarts(now=Date.now()){
 const rows=store().db.prepare("SELECT key FROM meta WHERE key GLOB 'auto:pending:*' ORDER BY key LIMIT 16").all();
 const accepted:RecordJob[]=[];
 for(const row of rows){
  const key=String(row.key),id=key.slice('auto:pending:'.length);
  const next=transaction(s=>{
   const ticket=getLocal<Ticket>(s,key);
   if(!ticket)return;
   s.db.prepare('DELETE FROM meta WHERE key=?').run(key);
   if(ticket.until<now)return;
   try{
    const r=current(s,id);
    if(JSON.stringify(grant(r,s))===JSON.stringify(ticket.permit))return r;
   }catch{/* Removed or revoked after scheduling. */}
  });
  if(next)accepted.push(next);
 }
 return accepted;
}
