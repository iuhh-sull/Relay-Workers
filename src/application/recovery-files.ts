import {smallContent,equalContent,contentHash} from '../permissions/file-content.js';
// Local recovery is an independent read path. It acquires no execution lease,
// changes no task status and cannot ask a model to resume a task.
import {createHash} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import {fail,safeName,textFile} from '../policy.js';
import {read,snapshot,type RecordJob} from '../state.js';
import {savedWork,type WorkPoint} from '../runtime/progress.js';
import {changesArchive} from '../artifacts/archive.js';

const hash=z.string().regex(/^[0-9a-f]{64}$/);
const stamp=z.strictObject({id:z.uuid(),revision:z.int().positive(),expected_version:z.int().positive(),point:hash});
const selected=stamp.extend({file:z.string().min(1).max(200),sha256:hash});
const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');

function candidate(r:RecordJob):WorkPoint|undefined{
 if(r.backend!=='codex'||r.pid||!['interrupted','closed','failed'].includes(r.status)||
    !r.job.output.includes('artifacts')||r.from||r.handoff)return;
 return r.context?.workPoint??r.context?.localPoint;
}
export function recoveryFilesInfo(r:RecordJob){
 const point=candidate(r);
 if(point?.changed)return {point:point.sha256,at:point.at,changed:point.changed,excluded:point.excluded,
  uncertain:!!(r.context?.terminal?.uncertain||r.context?.terminal?.pending?.length)};
}

function open(q:z.infer<typeof stamp>){
 const r=read(q.id),point=candidate(r);
 if(!point?.changed||r.revision!==q.revision||r.event!==q.expected_version||point.sha256!==q.point)
  fail('中断副本或任务已变化，请重新核对');
 const original=snapshot(r);
 const {files,superseded}=savedWork(r,original);
 return {files,original,point,r,superseded};
}

function list({files,original,point,superseded}:ReturnType<typeof open>){
 const changes=[];
 for(const file of new Set([...original.keys(),...files.keys()])){
  const before=original.get(file),after=files.get(file);
  if(equalContent(before,after))continue;
  changes.push({file:safeName(file),status:after?before?'modified':'added':'deleted',
   bytes:after?.length??0,sha256:after?contentHash(after):'',text:!!after&&textFile(after)!==undefined});
 }
 if(changes.length+superseded!==point.changed)fail('中断副本的文件数量不一致');
 return changes;
}
export function recoveryFiles(input:unknown){
 const q=stamp.parse(input),saved=open(q);
 return {...q,at:saved.point.at,changes:list(saved),partial:true};
}
export function recoveryArchive(input:unknown){
 const q=stamp.parse(input),saved=open(q);
 return changesArchive({kind:'recovery',id:q.id,source:q.point,excluded:saved.point.excluded,
  uncertain:recoveryFilesInfo(saved.r)?.uncertain},list(saved),item=>smallContent(saved.files.get(item.file)!));
}
export function recoveryFile(input:unknown){
 const q=selected.parse(input);
 const {files,original}=open(q);
 const file=safeName(q.file),data=files.get(file);
 if(!Buffer.isBuffer(data)||data.length>33554432||equalContent(original.get(file),data)||digest(data)!==q.sha256)
  fail('请选择中断副本清单中的变更文件');
 // Never send a path to the browser. Serving this as an attachment keeps
 // generated HTML, scripts and binary model files out of the page origin.
 return {name:path.basename(file),data};
}
