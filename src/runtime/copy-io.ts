import {copyProgress} from '../permissions/copy-progress.js';
import type {Files} from '../permissions/bundle.js';
import {blocks,contentHash,equalContent,smallContent,diskSize} from '../permissions/file-content.js';
import {randomUUID} from 'node:crypto';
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
 // Only compare multi-block assets of the same size. Scope every source to
 // this one staging pass, including small jobs without periodic checkpoints.
 const sizes=new Map<number,number>(),sources=new Map<string,string>();
 for(const b of files.values())if(b.length>2*1024**2)sizes.set(b.length,(sizes.get(b.length)??0)+1);
 const stageId=checkpoint??randomUUID();
 const total=[...files.values()].reduce((sum,b)=>sum+b.length,0);
 let count=0,bytes=0,reused=0;
 const report=()=>copyProgress('snapshot',count,bytes,files.size,total,reused);
 report();
 for(const [name,b] of files){
  safeName(name);
  if(b.length===0||b.length<=2*1024**2&&Buffer.isBuffer(b)){
   await ask({op:'put',name,data:smallContent(b).toString('base64'),...marker});
   bytes+=b.length;count++;report();
   continue;
  }
  const digest=(sizes.get(b.length)??0)>1?contentHash(b):undefined;
  const identity=b.length+':'+digest,source=digest&&sources.get(identity);
  if(source){
   const receipt=await ask({op:'put_block',name,size:b.length,clone_from:source,sha256:digest,checkpoint_id:stageId});
   if(receipt.next!==b.length||receipt.sha256!==digest||!['reflink','copy'].includes(receipt.method))
    fail('副本素材复用校验失败');
   bytes+=b.length;reused+=b.length;count++;report();
   continue;
  }
  let offset=0;
  for(const block of blocks(b)){
   const res=await ask({op:'put_block',name,size:b.length,offset,data:block.toString('base64'),
    ...(offset+block.length===b.length?digest?{checkpoint_id:stageId}:marker:{})});
   offset+=block.length;bytes+=block.length;report();
   if(res.next!==offset)fail('副本写入位置不一致');
   // Older bridges omit clone_staged. Do not send them a new operation.
   if(offset===b.length&&digest&&res.clone_staged===1)sources.set(identity,name);
  }
  if(offset!==b.length)fail('副本写入不完整');
  count++;report();
 }
}
