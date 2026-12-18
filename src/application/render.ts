import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {rehearsal} from '../core/variant.js';
import {fail} from '../core/errors.js';
import {plain} from '../config/location.js';
import {dataRoot,requireCurrentLocation} from '../config/paths.js';
import {allowedTools,getLocal,setLocal} from '../permissions/live-tools.js';
import {activeIssue} from '../permissions/active.js';
import {safeName} from '../permissions/material.js';
import {contentHash,type Content} from '../permissions/file-content.js';
import {access,cancelled,dir,snapshot,type RecordJob} from '../state.js';
import {current} from '../sessions/records.js';
import {CapacityBusy,running} from '../orchestration/leases.js';
import {reserveRender} from '../orchestration/compute.js';
import {recordState} from '../storage/history.js';
import {once,operationResult,store,transaction,type Store} from '../storage/database.js';
import {openExport,sealedArtifacts} from '../artifacts/review.js';
import {checkFrame,invokeRenderer,renderSize,RenderFailed,type Progress,type RenderPlan} from './render-engine.js';

const id=z.uuid().toLowerCase(),target={job_id:id};
const sha=z.string().regex(/^[0-9a-f]{64}$/);
const start=z.strictObject({...target,op:z.literal('start'),operation_id:id,
 scene:z.string().min(1).max(200).regex(/\.blend$/i),source:z.enum(['input','output']).optional(),
 frame:z.int().min(1).max(1048574).default(1),samples:z.int().min(1).max(512).default(64),
 width:z.int().min(32).max(4096).default(1280),height:z.int().min(32).max(4096).default(720),
 revision:z.int().positive().optional(),reply:z.int().nonnegative().optional()
});
export const renderRequest=z.discriminatedUnion('op',[
 z.strictObject({...target,op:z.literal('list')}),z.strictObject({...target,op:z.literal('probe')}),
 z.strictObject({...target,op:z.literal('status'),operation_id:id.optional()}),
 start,z.strictObject({...target,op:z.literal('cancel'),operation_id:id})
]);
type Start=z.infer<typeof start>;
export type RenderStatus=Progress&{
 job_id:string,id:string,status:'running'|'completed'|'failed'|'cancelled',scene:string,source:'input'|'output',
 frame:number,samples:number,width:number,height:number,requested_mode:RenderPlan['mode'],
 progress:number,created:number,finished?:number,error?:string,bytes?:number,sha256?:string,
 memory_gib?:number,cpu_percent?:number,vram_mib?:number
};
type Journal={owner?:number,history:RenderStatus[]};
const key=(job:string)=>'render:'+job;
const owners=new Map<string,AbortController>();
export const renderBusy=()=>owners.size>0;
export function cancelRenders(){for(const operation of owners.values())operation.abort()}

function journal(s:Store,job:string):Journal{
 const doc=getLocal<Journal>(s,key(job))??{history:[]};
 const active=doc.history[0];
 if(active?.status==='running'&&(!doc.owner||!running(doc.owner))){
  active.status='failed';active.error='stale';active.finished=Date.now();
 }
 return doc;
}

function blocked(r:RecordJob){
 if(rehearsal||r.backend!=='codex'||!r.compute?.gpu||r.compute.gpu==='off')return 'disabled';
 if(access(r.job)!=='exec'||allowedTools(r).run!=='allow'||!r.job.output.includes('artifacts'))return 'restricted';
 if(recordState(store(),r.id).bucket!=='main'||cancelled(r.id)||activeIssue(r,'workspace'))return 'stale';
 if(!['running','answered','sleeping','completed','awaiting_confirmation'].includes(r.status))return 'unavailable';
}
function authorize(job:string,probe=false){
 const r=current(store(),job);
 const error=blocked(r);
 if(error)throw new RenderFailed(error);
 if(!probe&&r.status==='awaiting_confirmation')throw new RenderFailed('unconfirmed');
 return r;
}
function selection(r:RecordJob,effective=r.compute!):RenderPlan{
 const {gpu,revision,image,vram_mib,memory_gib,cpu_percent}=effective;
 return {mode:gpu==='cpu'?'cpu':gpu==='hybrid'?'hybrid':'gpu',
  backend:gpu==='optix'||gpu==='cuda'?gpu:'auto',image,image_revision:revision??'',vram_mib,memory_gib,cpu_percent};
}
function pinned(r:RecordJob){
 return JSON.stringify([r.revision,r.staged,r.context?.workspaceLayers,r.context?.included,selection(r)]);
}
function scenes(r:RecordJob){
 const source=snapshot(r,{lazy:true});
 const inputs=[...source.keys()].filter(file=>/\.blend$/i.test(file));
 const files=['completed','answered','sleeping'].includes(r.status)&&r.result?.manifest_sha256&&
  !r.result.partial&&!r.result.export_error?sealedArtifacts(r).filter(item=>
   item.status!=='deleted'&&/\.blend$/i.test(item.file)):[];
 const output=new Map(files.map(item=>[safeName(item.file),item.sha256]));
 const outputs=[...output.keys()];
 return {source,output,inputs,outputs,scenes:[...new Set([...outputs,...inputs])]};
}
function sceneFor(q:Start,r:RecordJob){
 if(q.width*q.height>8388608)fail('渲染像素超限');
 const files=scenes(r),name=safeName(q.scene);
 const source=q.source??(files.output.has(name)?'output':'input');
 if(q.revision!==undefined&&q.revision!==r.revision||source==='output'&&q.reply!==undefined&&q.reply!==(r.reply??0))
  throw new RenderFailed('stale');
 const digest=files.output.get(name);
 const data=source==='input'?files.source.get(name):
  digest?openExport(r,{reply:r.reply??0}).read(name,digest).data:undefined;
 if(!data||data.length<12)throw new RenderFailed('scene');
 return {source,data};
}

function renderFolder(job:string){
 const folder=dir(job);
 plain(path.dirname(folder),true);plain(folder,true);
 return folder;
}
function artifact(job:string,operation:string){return path.join(renderFolder(job),'render-'+id.parse(operation)+'.bin')}
const label=(job:string,operation:string)=>key(job)+':'+operation;

export function renderFile(input:unknown){
 const q=z.strictObject({...target,id,sha256:sha}).parse(input);
 const s=store();
 if(!['main','archive'].includes(recordState(s,q.job_id).bucket))fail('渲染记录不可用');
 const item=journal(s,q.job_id).history.find(row=>row.id===q.id);
 if(!item||item.status!=='completed'||item.sha256!==q.sha256||!item.bytes||item.bytes>renderSize)fail('渲染回执已变化');
 const file=artifact(q.job_id,q.id);
 if(plain(file).size!==item.bytes+28)fail('渲染文件已变化');
 const data=s.vault.openBytes(label(q.job_id,q.id),fs.readFileSync(file));
 if(data.length!==item.bytes||contentHash(data)!==item.sha256)fail('渲染文件已变化');
 checkFrame(data,item.width,item.height);
 return {name:'frame-'+item.frame+'-'+q.id.slice(0,8)+'.png',data};
}

function guard(r:RecordJob,operation:string,probe=false){
 const expected=pinned(r),location=dataRoot;
 const controller=new AbortController();
 owners.set(label(r.id,operation),controller);
 const check=(s:Store=store())=>{
  requireCurrentLocation();
  if(location!==dataRoot||controller.signal.aborted)throw new RenderFailed('cancelled');
  const now=authorize(r.id,probe);
  if(pinned(now)!==expected||now.status==='completed'&&r.status!=='completed')throw new RenderFailed('stale');
  if(!probe){
   const {owner,history}=journal(s,r.id);
   if(owner!==process.pid||history[0]?.id!==operation||history[0].status!=='running')throw new RenderFailed('cancelled');
  }
 };
 const timer=setInterval(()=>{try{check()}catch{controller.abort()}},1000);
 return {check,signal:controller.signal,close(){clearInterval(timer);owners.delete(label(r.id,operation))}};
}

async function probe(job:string){
 const operation=randomUUID();
 const r=authorize(job,true),hold=reserveRender(r,operation),watch=guard(r,operation,true);
 try{
  watch.check();
  const plan=selection(r,hold.effective);
  const {report}=await invokeRenderer({...plan,op:'probe'},undefined,watch.signal,()=>{});
  watch.check();
  return {job_id:job,ready:true,gpu_ready:report.engine!=='CPU',requested_mode:plan.mode,...report};
 }finally{watch.close();hold()}
}

async function perform(r:RecordJob,q:Start,input:Content,hold:ReturnType<typeof reserveRender>){
 const operation=q.operation_id,watch=guard(r,operation);
 const patch=(fields:Partial<RenderStatus>,closing=false)=>transaction(s=>{
  if(!closing)watch.check(s);
  const state=journal(s,r.id),entry=state.history[0];
  if(state.owner!==process.pid||entry?.id!==operation||entry.status!=='running')return;
  if(fields.mode!==undefined&&fields.mode!==entry.mode){
   delete entry.device;delete entry.engine;
  }
  Object.assign(entry,fields);
  if(entry.status!=='running'){entry.finished=Date.now();delete state.owner}
  setLocal(s,key(r.id),state);
 });
 let created:string|undefined;
 try{
  watch.check();
  const {width,height,frame,samples}=q;
  const result=await invokeRenderer({...selection(r,hold.effective),op:'start',width,height,frame,samples},
   input,watch.signal,event=>patch(event));
  watch.check();
  const file=artifact(r.id,operation);
  const encrypted=store().vault.sealBytes(label(r.id,operation),result.data);
  const fd=fs.openSync(file,'wx',0o600);
  created=file;
  try{fs.writeFileSync(fd,encrypted);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
  patch({...result.report,progress:100,status:'completed',sha256:result.sha256,bytes:result.data.length});
  created=undefined;
 }catch(err){
  if(created)try{fs.unlinkSync(created)}catch{/* task cleanup owns any unpublished file */}
  const stopped=watch.signal.aborted;
  patch({status:stopped?'cancelled':'failed',error:stopped?'cancelled':errorCode(err)},true);
 }finally{watch.close();hold()}
}

function launch(q:Start){
 const r=authorize(q.job_id),index=key(r.id),payload=['render',q],operation=q.operation_id;
 const replay=(s:Store)=>{
  const known=operationResult<{id:string}>(s,r.id,operation,payload);
  if(!known)return;
  return journal(s,r.id).history.find(item=>item.id===known.id)??fail('未找到渲染回执');
 };
 const previous=replay(store());
 if(previous)return previous;
 const {source,data}=sceneFor(q,r);
 const hold=reserveRender(r,operation,data.length+128*1024**2);
 let queued=false;
 try{
  const plan=selection(r,hold.effective);
  const entry:RenderStatus={job_id:r.id,id:operation,status:'running',progress:0,created:Date.now(),
   source,scene:q.scene,width:q.width,height:q.height,frame:q.frame,samples:q.samples,requested_mode:plan.mode,
   cpu_percent:plan.cpu_percent,memory_gib:plan.memory_gib,vram_mib:plan.vram_mib};
  const result=transaction(s=>{
   const replayed=replay(s);
   if(replayed)return replayed;
   const now=authorize(r.id);
   if(pinned(now)!==pinned(r)||source==='output'&&now.result?.manifest_sha256!==r.result?.manifest_sha256)
    throw new RenderFailed('stale');
   const doc=journal(s,r.id);
   if(doc.history[0]?.status==='running')throw new RenderFailed('busy');
   once(s,r.id,operation,payload,()=>({id:operation}));
   doc.history.unshift(entry);
   doc.owner=process.pid;
   setLocal(s,index,doc);
   return entry;
  });
  if(result===entry){
   queued=true;
   void perform(r,q,data,hold).catch(()=>{ /* A purged task cannot publish a receipt. */ });
  }
  return result;
 }finally{if(!queued)hold()}
}

function errorCode(error:unknown){
 if(error instanceof CapacityBusy)return 'capacity';
 return error instanceof RenderFailed?error.message:'unavailable';
}

export async function renderAction(input:unknown){
 const q=renderRequest.parse(input),job=q.job_id;
 if(rehearsal)fail('本地演练不运行渲染服务');
 if(q.op==='status'){
  const s=store();
  current(s,job);
  const {history}=journal(s,job);
  const item=q.operation_id?history.find(entry=>entry.id===q.operation_id):history[0];
  return {job_id:job,current:item};
 }
 if(q.op==='list'){
  const s=store(),r=current(s,job),reason=blocked(r);
  const {history}=journal(s,job);
  const {scenes:names,inputs,outputs}=reason?{scenes:[],inputs:[],outputs:[]}:scenes(r);
  return {job_id:job,enabled:!reason,reason,gpu:r.compute?.gpu??'off',scenes:names,inputs,outputs,revision:r.revision,reply:r.reply??0,
   confirmed:r.status!=='awaiting_confirmation',current:history[0],history:history.slice(0,20)};
 }
 if(q.op==='cancel'){
  const result=transaction(s=>{
   const doc=journal(s,job);
   const item=doc.history.find(entry=>entry.id===q.operation_id);
   if(!item)fail('未找到渲染回执');
   if(item.status==='running'){
    item.status='cancelled';item.finished=Date.now();item.error='cancelled';
    setLocal(s,key(job),doc);
   }
   return item;
  });
  owners.get(label(job,q.operation_id))?.abort();
  return result;
 }
 try{
  if(q.op==='probe')return await probe(job);
  return launch(q);
 }catch(e){
  if(q.op==='probe')return {job_id:job,ready:false,gpu_ready:false,error:errorCode(e)};
  if(e instanceof RenderFailed||e instanceof CapacityBusy)return {job_id:job,id:q.operation_id,status:'failed',error:errorCode(e)};
  throw e;
 }
}
