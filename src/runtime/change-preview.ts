import {createTwoFilesPatch} from 'diff';
import {textFile,type Files} from '../permissions/bundle.js';
import {safeName} from '../permissions/material.js';
import {redact,copyFinding} from '../privacy.js';
import type {RecordJob} from '../state.js';
import type {ChangePreview,ChangeRow} from '../../shared/change-preview.js';
import type {DiskDelta} from './desk-io.js';
import type {WorkPoint} from './progress.js';

type Preview={job:string,revision:number,generation:number,reply:number,pid:number,point:string,preview:ChangePreview};
const controls=/[\u202a-\u202e\u2066-\u2069]/;
function sanitized(text:string,name:string){
 const clean=redact(text);
 if(controls.test(clean)||copyFinding(clean,false,name))return;
 return clean;
}

// Called only after the recovery delta has been sealed. Never open a streamed
// asset here. Limit the amount of diff work on the foreground terminal loop.
export function changePreview(r:RecordJob,base:Files,delta:DiskDelta,point:WorkPoint):Preview|undefined{
 const patch=r.job.output.includes('patch');
 if(!r.pid||r.status!=='running'||!delta.items.length||!patch&&!r.job.output.includes('artifacts'))return;
 const preview:ChangePreview={at:point.at,count:delta.items.length,files:[],incomplete:!!delta.excluded||undefined};
 const until=performance.now()+24;
 let read=0,remaining=12288,attempts=0;
 for(const [file,after] of delta.items.slice(0,24)){
  try{if(controls.test(file)||redact(safeName(file))!==file||copyFinding(file))continue}catch{continue}
  const before=base.get(file);
  const row:ChangeRow={file,status:after===null?'deleted':before?'modified':'added',
   before:before?.length??0,after:after?.length??0};
  const cost=Buffer.byteLength(JSON.stringify(row))+24;
  if(cost>remaining)break;
  remaining-=cost;
  preview.files.push(row);
  if(!patch)continue;
  const size=row.before+row.after;
  if(before&&!Buffer.isBuffer(before)||size>32768){row.skipped='large';continue}
  if(remaining<128||read+size>65536||attempts>=6||attempts>0&&performance.now()>=until){row.skipped='budget';continue}
  attempts++;read+=size;
  const a=before?textFile(before):'',b=after===null?'':textFile(Buffer.from(after.buffer,after.byteOffset,after.byteLength));
  if(a===undefined||b===undefined){row.skipped='binary';continue}
  // Mask both complete sides before computing hunks. Truncating first can
  // leave a fragment of a credential or expose part of a multiline block.
  const left=sanitized(a,file),right=sanitized(b,file);
  if(left===undefined||right===undefined||left===right&&a!==b){row.skipped='private';continue}
  if(left===right)continue;
  const piece=createTwoFilesPatch(before?'a/'+file:'/dev/null',after!==null?'b/'+file:'/dev/null',
   left,right,'','',{context:2,maxEditLength:180,timeout:5});
  const bytes=piece?Buffer.byteLength(JSON.stringify(piece)):Infinity;
  if(!piece||bytes>remaining||piece.split('\n',201).length>200){row.skipped='budget';continue}
  remaining-=bytes;
  preview.patch=(preview.patch??'')+piece;
 }
 if(!preview.files.length)return;
 return {job:r.id,revision:r.revision,generation:r.generation??0,reply:r.reply??0,pid:r.pid,point:point.sha256,preview};
}

// A subsequent tool retires the last verified point while it works. The
// previous point remains useful for display only within the same live turn.
export function currentChanges(r:RecordJob){
 const saved:Preview|undefined=r.context?.changes;
 if(r.status!=='running'||!r.pid||r.context?.terminal?.uncertain||!saved?.preview?.files?.length||saved.job!==r.id||saved.pid!==r.pid||
   saved.revision!==r.revision||saved.generation!==(r.generation??0)||saved.reply!==(r.reply??0))return;
 const last:WorkPoint|undefined=r.context?.workPoint??r.context?.localPoint;
 if(last?.sha256!==saved.point||last.at!==saved.preview.at||last.changed!==saved.preview.count)return;
 return saved.preview;
}
