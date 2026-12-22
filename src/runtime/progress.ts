import {changedFiles} from './copy-io.js';
import {changePreview} from './change-preview.js';
import {hasDeskIO,deskIO,type DiskDelta} from './desk-io.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fail,type Files} from '../policy.js';
import {access,dir,type RecordJob} from '../state.js';
import {atomicFile} from '../storage/crypto.js';
import {store} from '../storage/database.js';
import {settings} from '../context/continuity.js';
import {syncedSince} from './workspace-sync-state.js';

// Count regular model requests, not PTY polls, title requests or retries.
// The first request of each session establishes a recoverable starting point.
export function checkpointSchedule(large:boolean){
 let turns=0;
 return (r:RecordJob)=>{
  if(!large||turns++===0)return true;
  const policy=settings(r),step=policy.checkpoint_every??15;
  if(policy.periodic===false||turns<=step)return false;
  turns=1;
  return true;
 };
}

type Changes=[string,string|null][];
export type WorkPoint={
 schema:1,at:number,scope:string,sha256:string,changed:number,items:number,
 evidenceCount:number,slot?:0|1,localScope?:string,excluded?:Files['excluded'],inputLayers?:number
};
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const target=(id:string,slot?:0|1)=>path.join(dir(id),slot===1?'progress.next.enc':'progress.enc');
const label=(id:string,digest:string)=>'progress:'+id+':'+digest;

// Bind both the authority and the exact point in the conversation. Meter,
// status and queue cursors may change while waiting for the network.
function scope(r:RecordJob){
 const c=r.context;
 return hash(JSON.stringify([r.id,r.revision,r.generation??0,r.reply??0,r.interactions??0,r.staged,
  r.assistant_id,r.provider,r.model,r.job,c?.binding,c?.deadline,c?.configSnapshot,c?.included,c?.extensions,
  c?.latestUser,c?.requirements,c?.progress,...(c?.workspaceLayers?[c.workspaceLayers]:[])]));
}

// A previous copy does not authorize a network turn. It can be selected
// explicitly in the offline recovery dialog after checking its provenance.
function localScope(r:RecordJob){
 return hash(JSON.stringify([r.id,r.revision,r.staged,r.provider,r.backend,r.model,r.assistant_id,r.job,r.context?.included,...(r.context?.workspaceLayers?[r.context.workspaceLayers]:[])]));
}
// Only a local settings edit can carry an existing checkpoint forward. Match
// its original binding before updating the metadata, never rewrite the delta.
export function rebindProgress(previous:RecordJob,next:RecordJob){
 const c=next.context;
 if(!c)return;
 const layers=previous.context?.workspaceLayers?.length??0;
 const appended=(c.workspaceLayers?.length??0)>layers;
 if(c.workPoint){
  if(c.workPoint.scope!==scope(previous))fail('工作副本与原任务设置不符，未修改检查点');
  c.workPoint={...c.workPoint,scope:scope(next),localScope:localScope(next)};
  if(appended)c.workPoint.inputLayers??=layers;
 }
 if(c.localPoint){
  const point=c.localPoint;
  if(point.localScope?point.localScope!==localScope(previous):point.scope!==scope(previous))
   fail('保存的副本与原任务设置不符，未修改检查点');
  c.localPoint={...point,localScope:localScope(next)};
  if(appended)c.localPoint.inputLayers??=layers;
 }
}
export function retireWork(r:RecordJob){
 const c=r.context;
 if(!c?.workPoint)return;
 c.localPoint=c.workPoint;
 delete c.workPoint;
}

// Alternate two encrypted files. A crash or failed DB commit between writing
// the new delta and publishing its pointer cannot invalidate the previous one.
export async function freezeWork(r:RecordJob,base:Files,collect:()=>Promise<Files>,evidence:any[],reload=false){
 const c=r.context!;
 retireWork(r);
 delete c.changes;
 if(r.from||r.handoff||c.terminal?.uncertain||c.terminal?.pending?.length||c.awaitingInput&&!reload)return;
 let delta:DiskDelta={items:[]};
 const mode=access(r.job);
 if(mode==='write'||mode==='exec'||mode==='read'&&c.toolRuntime?.protocol===1){
  delta=changedFiles(base,await collect());
 }
 const {items:changes,excluded}=delta;
 const slot=c.localPoint&&c.localPoint.slot!==1?1:0;
 const recent=evidence.slice(-15);
 const sha256=hasDeskIO()&&changes.length?
  await deskIO<string>({op:'checkpoint',id:r.id,slot,changes,evidence:recent}):writeProgress(r.id,slot,changes,recent);
 const point:WorkPoint={schema:1,at:Date.now(),scope:scope(r),localScope:localScope(r),slot,sha256,changed:changes.length,
  items:r.interactions??0,evidenceCount:recent.length,excluded};
 c.workPoint=point;
 // A workbench preview is advisory, outside the recovery scope and hash.
 // A display or redaction failure must never invalidate the sealed delta.
 try{
  const preview=changePreview(r,base,delta,point);
  if(preview)c.changes=preview;
 }catch{/* Keep the checkpoint and omit the preview. */}
}

export function writeProgress(id:string,slot:0|1,items:DiskDelta['items'],evidence:unknown[]){
 const changes:Changes=items.map(([name,b])=>[name,b===null?null:
  Buffer.from(b.buffer,b.byteOffset,b.byteLength).toString('base64')]);
 const value={changes,evidence};
 const sha256=hash(JSON.stringify(value));
 if(changes.length||evidence.length){
  const body=store().vault.seal(label(id,sha256),value);
  atomicFile(target(id,slot),body);
 }
 return sha256;
}

export function thawWork(r:RecordJob,base:Files){
 const point:WorkPoint|undefined=r.context?.workPoint;
 if(!point||point.schema!==1||point.excluded||point.scope!==scope(r))fail('工作副本检查点与当前任务不符或仍有未回收文件');
 return decodeWork(r,base,point);
}
export function savedFiles(r:RecordJob,base:Files){
 return savedWork(r,base).files;
}
export function savedWork(r:RecordJob,base:Files){
 if(r.context?.workPoint){
  const point=r.context.workPoint;
  if(point.schema!==1||point.scope!==scope(r))fail('中断副本与当前任务不符');
  return decodeWork(r,base,point);
 }
 return previousWork(r,base);
}
export function previousWork(r:RecordJob,base:Files){
 const point:WorkPoint|undefined=r.context?.localPoint;
 if(!point||point.schema!==1||(point.localScope?point.localScope!==localScope(r):point.scope!==scope(r)))
  fail('中断副本与当前任务不符');
 return decodeWork(r,base,point);
}
function decodeWork(r:RecordJob,base:Files,point:WorkPoint){
 const files:Files=new Map(base);
 let superseded=0;
 let evidence:any[]=[];
 if(point.changed||point.evidenceCount){
  const file=target(r.id,point.slot),stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.size>128*1024*1024||fs.realpathSync.native(file)!==path.resolve(file))
   fail('工作副本检查点不可读');
  const saved=store().vault.open<{changes:Changes,evidence:any[]}>(label(r.id,point.sha256),fs.readFileSync(file,'utf8'));
  const {changes}=saved;
  if(changes.length!==point.changed||saved.evidence.length!==point.evidenceCount||
    hash(JSON.stringify(saved))!==point.sha256)fail('工作副本检查点校验失败');
  evidence=saved.evidence;
  const refreshed=point.inputLayers===undefined?undefined:syncedSince(r,point.inputLayers);
  for(const [name,value] of changes){
   if(refreshed?.has(name)){superseded++;continue}
   if(value===null)files.delete(name);
   else files.set(name,Buffer.from(value,'base64'));
  }
 }
 return {point,files,evidence,superseded};
}
