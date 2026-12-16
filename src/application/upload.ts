import {createHash} from 'node:crypto';
import {z} from 'zod';
import {fail} from '../core/errors.js';

// A length-prefixed JSON manifest followed by the selected files in order.
// No temporary paths or staging tokens survive a disconnect.
const manifest=z.object({
 files:z.array(z.strictObject({file:z.string().max(200),relative_path:z.string().max(200).optional(),
   bytes:z.int().min(0).max(32*1024*1024),sha256:z.string().regex(/^[0-9a-f]{64}$/)})).min(1).max(500)
}).catchall(z.unknown());
export async function readUpload(request:AsyncIterable<Buffer>){
 const chunks=request[Symbol.asyncIterator]();
 let pending:Buffer=Buffer.alloc(0);
 async function read(size:number){
  const result=Buffer.allocUnsafe(size);
  let offset=0;
  while(offset<size){
   if(!pending.length){
    const next=await chunks.next();
    if(next.done)fail('上传中断，副本不完整，未创建任务');
    pending=next.value;
   }
   const n=pending.copy(result,offset,0,Math.min(pending.length,size-offset));
   offset+=n;pending=pending.subarray(n);
  }
  return result;
 }
 const size=(await read(4)).readUInt32BE();
 if(!size||size>2*1024*1024)fail('上传清单过大或不完整');
 const {files,...params}=manifest.parse(JSON.parse((await read(size)).toString('utf8')));
 if(files.reduce((sum,file)=>sum+file.bytes,0)>64*1024*1024)fail('副本合计不能超过 64 MiB');
 const content:Buffer[]=[];
 for(const item of files){
  const bytes=await read(item.bytes);
  if(createHash('sha256').update(bytes).digest('hex')!==item.sha256)fail('副本已变化，请重新选择');
  content.push(bytes);
 }
 if(pending.length||!(await chunks.next()).done)fail('收到清单以外的内容，未创建任务');
 return {input:{...params,files:files.map(({file,relative_path})=>({file,relative_path,data:''}))},content};
}
