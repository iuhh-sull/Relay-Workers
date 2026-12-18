import type {CopyProgress} from '../permissions/copy-progress.js';
import {Worker,isMainThread} from 'node:worker_threads';
import {dataRoot,storageSettings} from '../config/paths.js';
import {fail,reason,WorkerError} from '../core/errors.js';
import type {Files} from '../permissions/bundle.js';

export type DiskDelta={items:[string,Uint8Array|null][],excluded?:Files['excluded']};
export type VerifiedDelta=DiskDelta&{report?:Files['copy_report']};
export type InputRef={id:string,revision:number,staged:string};
export type DeskWork=
 |{op:'run'|'collect',q:unknown}
 |{op:'action',q:Record<string,any>}
 |{op:'new'|'bind',q:unknown,content?:readonly Uint8Array[]}
 |{op:'download',route:string,q:any}
 |{op:'schedule'}
 |{op:'checkpoint',id:string,slot:0|1,changes:DiskDelta['items'],evidence:unknown[]}
 |{op:'verify',ref:InputRef,event:number}
 |{op:'save',ref:InputRef,delta:DiskDelta,turn:number,evidence:unknown[]}
 |{op:'stage',ref:InputRef,delta:DiskDelta,checkpoint?:string}
 |{op:'sync-authorized',id:string,revision:number,mid?:string}
 |{op:'sync',id:string,layer:import('../state.js').WorkspaceLayer,checkpoint:string}
 |{op:'rebuild',q:unknown};
export type Pipe=(q:Record<string,unknown>)=>Promise<any>;
type Task={work:DeskWork,folder:string,revision:number,pipe?:Pipe,resolve:(v:any)=>void,reject:(e:unknown)=>void};
type Slot={worker:Worker,task?:Task,idle?:NodeJS.Timeout};
const staging=new Map<string,CopyProgress>();
export const stagingFor=(id:string)=>staging.get(id);
const slots=new Set<Slot>(),pending:Task[]=[];
let entry:URL|undefined;
export function enableDeskIO(url:URL){
 if(isMainThread)entry=url;
}
export const hasDeskIO=()=>!!entry;
export const diskBusy=()=>!!pending.length||[...slots].some(s=>s.task);

export function closeIdleWorkers(){
 for(const slot of slots)if(!slot.task){
  clearTimeout(slot.idle);
  slots.delete(slot);
  void slot.worker.terminate();
 }
}
function createSlot(){
 const worker=new Worker(entry!,{workerData:{relayDeskIO:1},execArgv:[]});
 const slot:Slot={worker};
 slots.add(slot);
 const lost=()=>{
  if(!slots.delete(slot))return;
  clearTimeout(slot.idle);
  // A write might already be committed. Never automatically replay it.
  slot.task?.reject(new WorkerError('后台文件操作中断，请核对任务回执'));
  pump();
 };
 worker.once('error',lost);
 worker.once('exit',lost);
 worker.on('message',async msg=>{
  const task=slot.task;
  if(!task)return;
  if(msg.progress){
   if(task.work.op==='stage')staging.set(task.work.ref.id,msg.progress);
   if(task.work.op==='run'||task.work.op==='action')void task.pipe?.({progress:msg.progress}).catch(()=>{});
   return;
  }
  if(msg.part){
   // Backpressure: the worker cannot open/read another block until the
   // isolated bridge has acknowledged this exact one.
   try{
    if(!task.pipe)fail('没有可用的副本传输通道');
    const result=await task.pipe(msg.part);
    worker.postMessage({ok:true,result});
   }catch(error){worker.postMessage({ok:false,error:reason(error)})}
   return;
  }
  slot.task=undefined;
  worker.unref();
  slot.idle=setTimeout(()=>{
   if(!slot.task&&slots.delete(slot))void worker.terminate();
  },60000).unref();
  if(msg.ok)task.resolve(msg.result);
  else task.reject(new WorkerError(msg.error));
  pump();
 });
 return slot;
}
function pump(){
 while(pending.length){
  let slot=[...slots].find(s=>!s.task);
  if(!slot&&slots.size>=2)return;
  const task=pending.shift()!;
  try{
   slot??=createSlot();
   clearTimeout(slot.idle);
   slot.task=task;
   slot.worker.ref();
   slot.worker.postMessage({work:task.work,folder:task.folder,revision:task.revision});
  }catch(e){
   if(slot){slots.delete(slot);void slot.worker.terminate()}
   task.reject(e);
  }
 }
}
export function deskIO<T>(work:DeskWork,pipe?:Pipe):Promise<T>{
 if(!entry)fail('后台文件服务未就绪');
 if(pending.length>=16)fail('后台文件队列已满，请稍后再试');
 return new Promise<T>((resolve,reject)=>{
  pending.push({work,pipe,resolve,reject,folder:dataRoot,revision:storageSettings().revision});
  pump();
 }).finally(()=>{if(work.op==='stage')staging.delete(work.ref.id)});
}
