import type {Files} from '../permissions/bundle.js';
import {blocks,equalContent,smallContent,diskSize} from '../permissions/file-content.js';
import {safeName} from '../permissions/material.js';
import {fail} from '../core/errors.js';
import {save} from '../task-policy.js';
import type {RecordJob} from '../state.js';
import {deskIO,hasDeskIO,type DiskDelta,type InputRef,type Pipe} from './desk-io.js';

// Pass only the changes. A multi-GiB input is identified by its immutable
// authenticated index and never cloned or serialized into the worker queue.
const ref=(r:RecordJob):InputRef=>({id:r.id,revision:r.revision,staged:r.staged});
export function changedFiles(base:Files,after:Files):DiskDelta{
 const items:DiskDelta['items']=[];
 if(base!==after){
  for(const [name,data] of after)if(!equalContent(base.get(name),data))items.push([name,smallContent(data)]);
  if(!after.excluded)for(const name of base.keys())if(!after.has(name))items.push([name,null]);
 }
 return {items,excluded:after.excluded};
}
export function applyChanges(base:Files,delta:DiskDelta){
 const files:Files=new Map(base);
 for(const [file,bytes] of delta.items){
  if(bytes===null)files.delete(file);
  else files.set(file,Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength));
 }
 if(delta.excluded)files.excluded=delta.excluded;
 return files;
}
export async function saveTurn(r:RecordJob,base:Files,after:Files,evidence:unknown[],turn:number){
 // An interrupted export is immutable and occupies a directory without
 // incrementing the logical reply count. Never overwrite it on recovery.
 const physical=turn+(r.context?.exportOffset??0);
 if(!Number.isSafeInteger(physical)||physical<turn)fail('成果位置无效');
 const out=hasDeskIO()&&diskSize(base)?
  await deskIO<ReturnType<typeof save>>({op:'save',ref:ref(r),delta:changedFiles(base,after),turn:physical,evidence}):
  save(r.id,base,after,r.job,evidence,physical);
 return physical===turn?out:{...out,storageTurn:physical};
}

export function stageCopy(files:Files,checkpoint:string|undefined,send:Pipe,source?:{r:RecordJob,base:Files}){
 if(source&&hasDeskIO()&&diskSize(files)){
  return deskIO<void>({op:'stage',ref:ref(source.r),delta:changedFiles(source.base,files),checkpoint},send);
 }
 return sendBlocks(files,checkpoint,send);
}
export async function sendBlocks(files:Files,checkpoint:string|undefined,ask:Pipe){
 const marker=checkpoint?{checkpoint_id:checkpoint}:{};
 for(const [name,b] of files){
  safeName(name);
  if(b.length===0||b.length<=2*1024**2&&Buffer.isBuffer(b)){
   await ask({op:'put',name,data:smallContent(b).toString('base64'),...marker});
   continue;
  }
  let offset=0;
  for(const block of blocks(b)){
   const res=await ask({op:'put_block',name,size:b.length,offset,data:block.toString('base64'),
    ...(offset+block.length===b.length?marker:{})});
   offset+=block.length;
   if(res.next!==offset)fail('副本写入位置不一致');
  }
  if(offset!==b.length)fail('副本写入不完整');
 }
}
