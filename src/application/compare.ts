import {contentHash,equalContent,type Content} from '../permissions/file-content.js';
import {z} from 'zod';
import {createTwoFilesPatch} from 'diff';
import {read,snapshot,type RecordJob} from '../state.js';
import {clean,fail,safeName,textFile} from '../policy.js';
import {answerKey,checkFor,decisionFor} from '../artifacts/outcome.js';
import {answerBase,inspect} from '../artifacts/review.js';
import {store} from '../storage/database.js';
import {head} from '../sessions/events.js';

const stamp=z.strictObject({job_id:z.uuid(),expected_version:z.int().positive(),reply:z.int().nonnegative()});
const request=z.strictObject({left:stamp,right:stamp,file:z.string().min(1).max(200).optional()});
const normalize=(name:string)=>safeName(name).normalize('NFC').toLowerCase();
const digest=(value:Content|undefined)=>value===undefined?null:contentHash(value);

function summary(r:RecordJob){
 const verification=checkFor(r),decision=decisionFor(r);
 return {job_id:r.id,version:r.event,reply:r.reply??0,assistant_id:r.assistant_id,provider:r.provider,model:r.model,
  effort:r.job.effort??'default',answer:clean(r.result.answer),decision:decision?.decision,verified:verification?.verified,
  tests_passed:verification?.tests_passed,tokens:r.meter.used||null,attempts:r.meter.attempts??null};
}

// Compare sealed snapshots, never inbox files that might have since changed.
// Missing on one side is not a deletion unless that manifest records a deletion.
function side(q:z.infer<typeof stamp>){
 const r=read(q.job_id);
 if(!answerKey(r)||r.event!==q.expected_version||(r.reply??0)!==q.reply)
  fail('比较的答复尚未完成或已更新，请重新选择');
 const base=answerBase(r,snapshot(r));
 const {files,changes,unverified}=inspect(r,base);
 const names=new Map<string,string>();
 for(const name of new Set([...base.keys(),...files.keys(),...changes.map(c=>c.file)])){
  const key=normalize(name);
  if(names.has(key))fail('副本内有重名文件，请逐项核对');
  names.set(key,name);
 }
 const modified=new Map(changes.map(c=>[normalize(c.file),c]));
 const complete=!unverified.length&&(!changes.length||!!r.result.manifest_sha256);
 const item=(key:string)=>{
  const name=names.get(key),change=modified.get(key);
  const result=name?files.get(name):undefined;
  const before=name?base.get(name):undefined;
  return {name,before,result,info:{file:name??null,baseline:digest(before),sha256:complete?digest(result):null,
   status:change?.status??(name?'unchanged':'absent')}};
 };
 return {complete,changes:modified,summary:{...summary(r),complete,unverified:complete?[]:unverified.length?unverified:['未绑定完整清单']},item};
}
type Side=ReturnType<typeof side>;
function compare(a:Side,b:Side,key:string){
 const left=a.item(key).info,right=b.item(key).info;
 const file=left.file??right.file!;
 const state=!a.complete||!b.complete?'unknown':
  left.file&&right.file&&left.file!==right.file?'path':
  left.baseline!==right.baseline?'different_base':
  left.sha256===right.sha256?'same':
  !a.changes.has(key)?'right_only':!b.changes.has(key)?'left_only':'conflict';
 return {file,left,right,state};
}
function render(file:string,a?:Content,b?:Content){
 if(equalContent(a,b))return {reason:'两份最终内容相同，没有文本差异'};
 if((a?.length??0)+(b?.length??0)>300000)return {reason:'文件较大，请分别下载后核对'};
 const left=a?textFile(a):'',right=b?textFile(b):'';
 if(left===undefined||right===undefined)return {reason:'二进制文件，请分别下载后核对'};
 const patch=createTwoFilesPatch(a?'A/'+file:'/dev/null',b?'B/'+file:'/dev/null',left,right,'','',
  {maxEditLength:1500,timeout:200});
 return patch?{patch:clean(patch)}:{reason:'差异较大，请分别下载后核对'};
}

export function localCompare(input:unknown){
 const q=request.parse(input);
 if(q.left.job_id===q.right.job_id)fail('请选择两份不同任务的答复');
 const a=side(q.left),b=side(q.right);
 const keys=new Set([...a.changes.keys(),...b.changes.keys()]);
 const rows=[...keys].map(key=>compare(a,b,key));
 const details=()=>{
  if(!q.file)return;
  const key=normalize(q.file);
  const row=rows.find(item=>item.file===q.file);
  if(!row||!keys.has(key)||['path','unknown'].includes(row.state))fail('文件范围不明确，请核对两边的变更清单');
  const left=a.item(key),right=b.item(key);
  return {file:q.file,...render(q.file,left.result,right.result)};
 };
 const result={left:a.summary,right:b.summary,rows,details:details(),applied:false};
 // Reject a concurrent follow-up. Never attach a diff to another answer.
 for(const target of [q.left,q.right])head(store(),target.job_id,target.expected_version);
 return result;
}
