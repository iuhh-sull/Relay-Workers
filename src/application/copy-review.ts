import {z} from 'zod';
import type {CopyReview,ReviewLine,ReviewFile} from '../../shared/copy-review.js';
import {hasProtectedMarker,maskProtected} from '../permissions/protected-copy.js';
import {MiB,standardCapacity} from '../../shared/project-capacity.js';
import {reviewRanges} from '../privacy.js';
import {textFile,type Files} from '../permissions/bundle.js';
import type {Workspace} from '../permissions/workspaces.js';
import {addRestricted,reviewItems,needsReview,recordInput,type CopyFinding} from '../permissions/copy-report.js';
import {blocks,contentHash,equalContent,smallContent,type Content} from '../permissions/file-content.js';
import {store} from '../storage/database.js';
import {fail} from '../core/errors.js';

type MaskScope=Pick<Workspace,'identity'|'bundle'|'provider'|'destination'|'assistant_id'>;
export function protectedDigest(w:MaskScope){
 const binding=JSON.stringify(['protected-scope:1',w.identity,w.bundle,w.provider,w.destination,w.assistant_id]);
 return (text:string)=>store().vault.digest(binding+'\0'+text);
}

// Keep literal values inside this scan only. A copy in a comment, note or
// another assignment must not pass by relying on the field-name classifier.
// A streaming file may split a UTF-8 sequence or a credential across chunks.
function repeated(data:Content,values:Buffer[],overlap:number){
 let tail:Buffer=Buffer.alloc(0);
 for(const block of blocks(data)){
  const bytes=tail.length?Buffer.concat([tail,block]):block;
  if(values.some(value=>bytes.includes(value)))return true;
  if(overlap)tail=bytes.subarray(Math.max(0,bytes.length-overlap));
 }
 return false;
}
const unmaskedAlias=new WeakSet<CopyFinding>();
export function maskedCandidates(w:MaskScope,files:Files,base?:Files){
 const hits=reviewItems(files),result=new Map<string,Buffer>();
 if(!hits.length)return result;
 const known=new Set<string>(),digest=protectedDigest(w);
 const classified=new Map(hits.map(hit=>[hit.file,hit]));
 for(const hit of hits){
  const raw=files.get(hit.file);
  if(!raw||hit.reason!=='credentials'||raw.length>MiB||unmaskedAlias.has(hit))continue;
  const view=maskProtected(hit.file,smallContent(raw),digest,known);
  if(view)result.set(hit.file,view);
  // Returning an empty mask map would still admit unchecked plain files
  // during incremental sync. Stop before publishing any part of the batch.
  if(known.size>128)fail('同批凭据值超过 128 个，无法核对跨文件重复值，请缩小导入范围');
 }
 // Short literals such as "1" would withhold almost every source file.
 // Their own assignment and same-file repetitions are still checked.
 const needles=[...known].map(value=>Buffer.from(value)).filter(b=>b.length>=8);
 if(!needles.length)return result;
 const overlap=needles.reduce((n,v)=>Math.max(n,v.length-1),0);
 for(const [file,raw] of files){
  const hit=classified.get(file),projected=result.get(file);
  if(hit&&!projected||base?.has(file)&&equalContent(base.get(file),raw))continue;
  if(!repeated(projected??raw,needles,overlap))continue;
  if(hit){
   unmaskedAlias.add(hit);
   result.delete(file);
  }else recordInput(files,file,{file,reason:'credentials'});
 }
 return result;
}

// Reuse only an identical masked view. A changed value (or different
// visible text) needs a fresh local decision before any bytes are sent.
export function retainMaskedBase(w:MaskScope,base:Files,files:Files,confirmed?:ReadonlyMap<string,string|null>){
 for(const [file,projected] of maskedCandidates(w,files,base)){
  const before=base.get(file);
  if(!before||before.length>MiB)continue;
  const hash=contentHash(projected);
  if(hash===contentHash(before)||hash===confirmed?.get(file)&&hasProtectedMarker(smallContent(before)))files.set(file,before);
 }
}

export function verifyMaskedCapacity(files:Files,capacity=standardCapacity,base?:Files){
 let bytes=0;
 if(base)for(const data of base.values())bytes+=data.length;
 for(const [file,data] of files){
  bytes+=Math.max(0,data.length-(base?.get(file)?.length??0));
  if(data.length>capacity.file_mib*MiB||bytes>capacity.total_mib*MiB)fail('脱敏后超出工作区容量，请调整选择');
 }
}

export const skipKey=(id:string)=>'workspace:skips:'+id;
export function skipDigest(id:string,version:number,identity:string,provider:string,rules:string|undefined,file:string,hash:string){
 return store().vault.digest(JSON.stringify([id,version,identity,provider,rules,file,hash]));
}

export const reviewChoice=z.strictObject({proof:z.string().regex(/^[0-9a-f]{64}$/),expires:z.int().positive(),
 unavailable:z.array(z.int().min(0).max(19999)).max(20000).default([]),
 remember:z.boolean().optional(),
 protect:z.array(z.int().min(0).max(19999)).max(20000).optional(),
 include:z.array(z.int().min(0).max(19999)).max(20000)}).optional();
export function splitReview(input:unknown){
 if(!input||typeof input!=='object'||!('copy_choice' in input))return {request:input,choice:undefined};
 const {copy_choice,...request}=input;
 return {request,choice:reviewChoice.parse(copy_choice)};
}

function linesFor(text:string,file:string,remaining:number){
 const spans=reviewRanges(text,file);
 if(!spans?.length)return;
 const lines:ReviewLine[]=[];
 let start=0,line=1;
 for(const hit of spans){
  while(start<hit.end){
   const lf=text.indexOf('\n',start);
   const next=lf<0?text.length:lf;
   if(next>=hit.start){
    const end=text[next-1]==='\r'?next-1:next;
    let row=lines.at(-1);
    if(row?.line!==line){
     remaining-=end-start+24;
     if(remaining<0||lines.length>=2048)return;
     row={line,text:text.slice(start,end),spans:[]};
     lines.push(row);
    }
    const left=Math.max(hit.start-start,0),right=Math.min(hit.end,end)-start;
    const last=row.spans.at(-1);
    if(last&&left<=last[1])last[1]=Math.max(last[1],right);
    else if(right>left)row.spans.push([left,right]);
   }
   if(next>=hit.end)break;
   start=next+1;line++;
  }
 }
 return lines;
}

// Only local panel operations can obtain or consume a proof. Do not place
// the preview or original lines in Files, a job, an operation or an event.
export function reviewCopy(files:Files,context:unknown,choice:z.infer<typeof reviewChoice>,allowEmpty=false,exact=false,allowMask:MaskScope|false=false,remember?:string[]){
 const candidates=allowMask?maskedCandidates(allowMask,files):undefined;
 const hits=reviewItems(files).filter(hit=>files.has(hit.file));
 if(!hits.length){
  if(choice)fail('文件已变化，请重新核对清单');
  return;
 }
 const expires=choice?.expires??Date.now()+10*60*1000;
 const hashes=[...files].map(([name,data])=>[name,contentHash(data)]);
 const proof=(unavailable:number[])=>store().vault.digest(JSON.stringify(['local-copy-review:3',expires,allowMask,!!remember,context,hashes,hits,unavailable]));
 if(choice&&(choice.expires<Date.now()||choice.proof!==proof(choice.unavailable)))fail('文件或授权已变化，请重新核对清单');
 const protect=new Set(choice?.protect),selected=new Set([...(choice?.include??[]),...protect]);
 if(choice&&(!allowMask&&protect.size||selected.size!==choice.include.length+(choice.protect?.length??0)||
    [...selected].some(i=>i>=hits.length)||choice.unavailable.some(i=>selected.has(i))))fail('核对范围不一致');
 if(choice?.remember&&(!remember||!protect.size))fail('本次不能记住脱敏选择');
 const items:ReviewFile[]=[];
 let remaining=2*1024*1024;
 for(const [i,{file,reason}] of hits.entries()){
  const data=files.get(file)!;
  const masked=candidates?.get(file);
  if(choice){
   if(!selected.has(i)){files.delete(file);addRestricted(files,{file,reason})}
   else if(protect.has(i)){
    if(!masked)fail('该文件无法安全脱敏，请重新核对');
    files.set(file,masked);
    if(choice.remember)remember!.push(file);
   }
   continue;
  }
  const text=remaining>0&&data.length<=32*1024*1024?textFile(smallContent(data)):undefined;
  const lines=text===undefined?undefined:linesFor(text,file,remaining);
  if(lines)remaining-=lines.reduce((n,l)=>n+l.text.length+24,0);
  items.push({file,reason,lines:lines??[],unavailable:!lines?.length,...(masked&&lines?.length?{protectable:true}:{})});
 }
 const minimum=exact?hits.length:!allowEmpty&&files.size===hits.length?1:0;
 if(!choice)return {copy_review:{proof:proof(items.flatMap((v,i)=>v.unavailable?[i]:[])),expires,items,minimum,...(remember&&items.some(x=>x.protectable)?{rememberable:true}:{})} satisfies CopyReview};
 if(exact&&selected.size!==hits.length)fail('指定文件或锁定清单不能部分导入，请重新核对范围');
 if(!files.size&&!allowEmpty)fail('没有可导入的文件，请检查忽略规则或选择其他目录');
 const report=files.copy_report!;
 report.warnings=report.warnings.filter(hit=>!needsReview(hit)||files.has(hit.file));
 report.warning_count-=hits.length-selected.size;
}
