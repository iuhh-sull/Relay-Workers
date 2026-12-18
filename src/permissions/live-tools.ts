import {createHash} from 'node:crypto';
import type {RecordJob} from '../state.js';
import {boundWorkspace,messageWorkspace,workspaceIssue} from './workspaces.js';
import {access} from './task.js';
import {config} from '../task-policy.js';
import {store,type Store} from '../storage/database.js';
import {assistantCeiling,type Ceiling} from './assistant.js';
import {activeNames,boxNames,initialTools,isBox,level,none,type LiveTools,type Selection,type BoxName} from './toolset.js';

export type ToolPolicy={
 version:number,binding:string,choice:Selection,previous?:Selection,review_seconds?:number,previous_seconds?:number,
 reload?:{operation:string,generation:number},stop?:string
};
export type Inventory={
 protocol:1,terminal:'desk'|'standalone',declared:BoxName[],ready:boolean,connected:boolean,
 installed:boolean,structured:boolean,execution:boolean,review:boolean,loopback?:boolean,memory_gib?:number,components:string[],packages:string[],
 nativeExec?:boolean,dynamicSteps?:boolean,parallelSteps?:boolean,adapter?:'code'|'direct'|'none',code_entries?:{name:string,call_type:string}[],running?:string,applied?:number,reload?:{operation:string,state:string,message?:string}
};
export function binding(r:RecordJob){
 return createHash('sha256').update(JSON.stringify([r.id,r.context?.autoRoute??r.provider,r.model,r.assistant_id,r.revision,r.staged,r.context?.included])).digest('hex');
}
export function getLocal<T>(s:Store,key:string){
 const row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
 return row?s.vault.open<T>(key,row.value):undefined;
}
export function setLocal(s:Store,key:string,data:unknown){
 s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
  .run(key,s.vault.seal(key,data));
}
export const policyKey=(r:RecordJob)=>'tools:job:'+r.id;
export const defaultsKey=(s:Store,id:string)=>'tools:defaults:'+s.vault.digest(id);
export const savedDefaults=(s:Store,id:string)=>getLocal<{version:number,choice:Selection|null}>(s,defaultsKey(s,id))??{version:0,choice:null};
export function toolPolicy(r:RecordJob,s=store()):ToolPolicy{
 const snapshot=getLocal<ToolPolicy>(s,policyKey(r)),identity=binding(r);
 if(snapshot&&snapshot.binding===identity)return snapshot;
 // A task edit never resurrects an earlier expansion. Initial defaults may
 // only remove methods from the task the user actually reviewed.
 const initial=initialTools(r.job);
 const defaults:Selection|undefined=r.context?.toolDefaults;
 const base=defaults?intersect(initial,defaults):initial;
 const choice=snapshot?intersect(base,snapshot.choice):base;
 return {version:snapshot?.version??0,binding:identity,choice};
}
export function intersect(a:Selection,b:Selection):Selection{
 const write_file=a.write_file&&b.write_file,read_file=a.read_file&&b.read_file,list_files=a.list_files&&b.list_files;
 const run=!write_file||!read_file||!list_files||a.run==='off'||b.run==='off'?'off':
  a.run==='confirm'||b.run==='confirm'?'confirm':'allow';
 return {list_files,read_file,write_file,run,web_search:a.web_search&&b.web_search};
}
export function searchBlock(r:RecordJob,ceiling:Ceiling|null=assistantCeiling(r.assistant_id).policy){
 if(ceiling?.public_search===false)return '当前助手未开放公开搜索，请在独立助手中调整权限上限。';
 const j=r.job;
 if(!j.bundle)return;
 const version=r.context?.workspaceVersion;
 if(version===undefined){
  // Preserve individually selected files and separately reviewed static
  // inbox snapshots. A matching workspace name alone is never a grant.
  if(j.selected_files?.length||j.network==='public-search')return;
  return '固定副本需逐项选择文件或先在工作台核对搜索权限。';
 }
 const w=boundWorkspace(j.bundle,version);
 if(!w||workspaceIssue(w,j,config.providers[r.provider])||r.context?.destination!==w.destination)
  return '工作区授权已变化，原副本仍可使用，公开搜索已关闭。';
 if(!j.selected_files?.length&&w.public_search!==true)return '工作区未授权公开搜索，请在项目设置中开启';
}
export function maximum(r:RecordJob,ceiling:Ceiling|null=assistantCeiling(r.assistant_id).policy):Selection{
 const j=r.job,cap=ceiling?.max_access??'exec';
 const copy=j.workspace==='isolated-copy'&&cap!=='text';
 // A detached copy can still receive text. Narrow the tools when this
 // same project has since changed to read-only or command review.
 const version=r.context?.workspaceVersion;
 const latest=copy&&j.bundle&&version?messageWorkspace(j.bundle,version):undefined;
 const project=latest&&latest.version!==version&&latest.provider===r.provider&&
  latest.assistant_id===(r.assistant_id??'default')&&latest.destination===r.context?.destination?latest:undefined;
 const writable=copy&&j.role!=='reviewer'&&cap!=='read'&&project?.access!=='read';
 const exec=writable&&cap==='exec'&&(!project||project.access==='exec');
 return {list_files:copy,read_file:copy,write_file:writable,run:exec?project?.mode==='commands'?'confirm':'allow':'off',
   web_search:!searchBlock(r,ceiling)};
}
export function allowedTools(r:RecordJob){
 return intersect(toolPolicy(r).choice,maximum(r));
}
export function toolInventory(info:any,structured:boolean,desk:boolean):Inventory{
 const names=(data:unknown)=>Array.isArray(data)?data.filter(n=>typeof n==='string'&&/^[\w.+-]{1,64}$/.test(n)).slice(0,150):[];
 return {protocol:1,terminal:desk?'desk':'standalone',declared:[],ready:false,connected:true,installed:true,
  structured,execution:info.command_isolation===true,review:info.structured_commands===1,parallelSteps:info.parallel_steps===1,
  loopback:info.loopback===true,memory_gib:info.memory_gib,
  components:names(info.available),packages:names(Object.keys(info.components??{}))};
}
export function inventory(r:RecordJob):Inventory|undefined{return r.context?.toolRuntime}
export function automaticExecution(r:RecordJob){
 const j=r.job;
 if(!j.bundle||!r.context?.workspaceVersion||r.backend!=='codex'||j.command_review||access(j)!=='exec')return false;
 const w=boundWorkspace(j.bundle,r.context.workspaceVersion);
 return !!w&&w.mode==='auto'&&w.access==='exec'&&w.destination===r.context.destination&&!workspaceIssue(w,j,config.providers[r.provider]);
}
// Dynamic code uses the same isolated tool gates regardless of whether the
// workspace permits automatic task creation or follow-up messages.
export function dynamicExecution(r:RecordJob,choice:Selection){
 return r.backend==='codex'&&r.job.workspace==='isolated-copy'&&choice.run==='allow'&&
  choice.read_file&&choice.list_files&&choice.write_file;
}
export function liveTools(r:RecordJob,policy=toolPolicy(r),cap=maximum(r)):LiveTools{
 const inv=inventory(r),c=intersect(policy.choice,cap);
 const available=none(),declared=inv?.declared?.filter(isBox)??[];
 const connected=!!inv?.connected&&!!r.pid&&!r.context?.terminal?.halted;
 if(connected&&inv?.installed&&inv.ready&&inv.adapter!=='none'){
  for(const k of ['list_files','read_file','write_file'] as const)available[k]=c[k]&&declared.includes(k);
  if(inv.execution&&declared.includes('run')&&available.list_files&&available.read_file&&available.write_file&&
   (c.run==='confirm'?inv.structured&&inv.review:!inv.structured))available.run=c.run;
 }
 available.web_search=connected&&c.web_search;
 return {version:policy.version,choice:policy.choice,available,declared,ready:!!inv?.ready,installed:!!inv?.installed,
  connected,structured:!!inv?.structured,nativeExec:inv?.nativeExec===true&&available.run==='allow',
  dynamicSteps:inv?.dynamicSteps===true&&inv.nativeExec===true&&dynamicExecution(r,available)};
}
export function toolSummary(r:RecordJob){
 if(r.backend!=='codex'||!r.id||!r.job?.tools||!r.staged)return;
 const p=toolPolicy(r),i=inventory(r),s=liveTools(r,p);
 const enabled=activeNames(s.available,s.declared);
 const pending=activeNames(p.choice,s.declared).filter(n=>!enabled.includes(n)||n==='run'&&s.available.run!==p.choice.run);
 const running=!!r.pid;
 return {version:p.version,requested:p.choice,effective:s.available,enabled,pending:running?pending:[],
  terminal:running?(i?.terminal??'legacy'):'offline',connected:s.connected,protocol:i?.protocol,
  declared:s.declared,adapter:i?.adapter,code_entries:i?.code_entries,native_exec:s.nativeExec,command_running:running&&!!i?.running,
  dynamic_steps:!!s.dynamicSteps,parallel_steps:!!s.dynamicSteps&&i?.parallelSteps===true&&i.adapter==='code',
  reload:running&&p.reload&&i?.reload?.operation!==p.reload.operation?{state:'requested'}:i?.reload,
  last_denial:r.context?.lastToolDenial??r.context?.permissionNotice};
}
export function availableFrom(info:unknown){
 return boxNames.filter(k=>Array.isArray(info)&&info.includes(k));
}
