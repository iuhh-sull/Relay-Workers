import {z} from 'zod';
import type {CopyReview,ReviewLine,ReviewFile} from '../../shared/copy-review.js';
import {reviewRanges} from '../privacy.js';
import {textFile,type Files} from '../permissions/bundle.js';
import {addRestricted,reviewItems,needsReview} from '../permissions/copy-report.js';
import {contentHash,smallContent} from '../permissions/file-content.js';
import {store} from '../storage/database.js';
import {fail} from '../core/errors.js';

export const skipKey=(id:string)=>'workspace:skips:'+id;
export function skipDigest(id:string,version:number,identity:string,provider:string,rules:string|undefined,file:string,hash:string){
 return store().vault.digest(JSON.stringify([id,version,identity,provider,rules,file,hash]));
}

export const reviewChoice=z.strictObject({proof:z.string().regex(/^[0-9a-f]{64}$/),expires:z.int().positive(),
 unavailable:z.array(z.int().min(0).max(19999)).max(20000).default([]),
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
export function reviewCopy(files:Files,context:unknown,choice:z.infer<typeof reviewChoice>,allowEmpty=false,exact=false){
 const hits=reviewItems(files).filter(hit=>files.has(hit.file));
 if(!hits.length){
  if(choice)fail('文件已变化，请重新核对清单');
  return;
 }
 const expires=choice?.expires??Date.now()+10*60*1000;
 const hashes=[...files].map(([name,data])=>[name,contentHash(data)]);
 const proof=(unavailable:number[])=>store().vault.digest(JSON.stringify(['local-copy-review:2',expires,context,hashes,hits,unavailable]));
 if(choice&&(choice.expires<Date.now()||choice.proof!==proof(choice.unavailable)))fail('文件或授权已变化，请重新核对清单');
 const selected=new Set(choice?.include);
 if(choice&&(choice.include.some(i=>i>=hits.length)||choice.unavailable.some(i=>selected.has(i))))fail('核对范围不一致');
 const items:ReviewFile[]=[];
 let remaining=2*1024*1024;
 for(const [i,{file,reason}] of hits.entries()){
  if(choice){
   if(!selected.has(i)){files.delete(file);addRestricted(files,{file,reason})}
   continue;
  }
  const data=files.get(file)!;
  const text=remaining>0&&data.length<=32*1024*1024?textFile(smallContent(data)):undefined;
  const lines=text===undefined?undefined:linesFor(text,file,remaining);
  if(lines)remaining-=lines.reduce((n,l)=>n+l.text.length+24,0);
  items.push({file,reason,lines:lines??[],unavailable:!lines?.length});
 }
 const minimum=exact?hits.length:!allowEmpty&&files.size===hits.length?1:0;
 if(!choice)return {copy_review:{proof:proof(items.flatMap((v,i)=>v.unavailable?[i]:[])),expires,items,minimum} satisfies CopyReview};
 if(exact&&selected.size!==hits.length)fail('指定文件或锁定清单不能部分导入，请重新核对范围');
 if(!files.size&&!allowEmpty)fail('没有可导入的文件，请检查忽略规则或选择其他目录');
 const report=files.copy_report!;
 report.warnings=report.warnings.filter(hit=>!needsReview(hit)||files.has(hit.file));
 report.warning_count-=hits.length-selected.size;
}
