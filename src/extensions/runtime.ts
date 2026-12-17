import {type Content,smallContent} from '../permissions/file-content.js';
import {assistantId} from '../config/fields.js';
import {checkText,fail,reason,safeName,textFile} from '../task-policy.js';
import {read,type Entry} from './index.js';
import {approval,forget,hashBytes,remember,type Receipt as Evidence} from './receipts.js';

import {store} from '../storage/database.js';
import {timingSafeEqual} from 'node:crypto';
export type Receipt=Evidence&{mac:string};
function sign(input:InstructionContext,r:Evidence){
 return store().vault.digest(JSON.stringify(['relay-instruction-v1',assistantId.parse(input.assistant_id),
  input.project,input.provider,input.purpose,r.id,r.kind,r.digest,r.sha256,r.generation,r.grant,r.at]));
}
export type InstructionContext={assistant_id?:string,project?:string,provider:string,purpose:string};
function verify(ctx:InstructionContext,e:Entry){
 const assistant=assistantId.parse(ctx.assistant_id);
 const m=e.manifest;
 if(!ctx.project||ctx.purpose!=='task-instructions'||!e.enabled||!['skill','rules'].includes(m.kind))
  fail('项目、用途或扩展状态不符');
 if(m.files.length!==1||!/\.md$/i.test(m.files[0])||m.scripts.length||m.dependencies.length)
  fail('说明加载器仅接受独立 Markdown 文件，执行规则需单独适配');
 if(!m.permissions.includes('read'))fail('清单未声明读取权限');
 const scope={project:ctx.project,provider:ctx.provider,purpose:ctx.purpose,source:'project',
  tool:m.id,operation:'read',resource:safeName(m.files[0]),digest:e.digest};
 const receipt:Evidence={id:m.id,kind:m.kind,digest:e.digest,sha256:m.sha256,generation:e.generation??0,
  grant:approval(assistant,scope),at:Date.now()};
 return {receipt,scope};
}

// Only immutable task snapshot bytes are eligible. No path supplied by a manifest is opened.
export function loadInstructions(input:InstructionContext,files:ReadonlyMap<string,Content>,selected?:ReadonlySet<string>){
 const receipts:Receipt[]=[],issues:{id:string,reason:string}[]=[],parts:string[]=[],resources:string[]=[];
 let size=0;
 if(!input.project)return {text:'',receipts,issues,resources};
 const assistant=assistantId.parse(input.assistant_id);
 for(const e of read(assistant).data){
  const {id,kind,sha256}=e.manifest;
  if(!e.enabled||!['skill','rules'].includes(kind)||selected&&!selected.has(id))continue;
  try{
   const {receipt,scope}=verify(input,e);
   const entry=files.get(scope.resource);
   const bytes=entry&&smallContent(entry,32768);
   if(!bytes||bytes.length>32768||size+bytes.length>65536)fail('说明文件缺失或容量超限');
   if(hashBytes(bytes)!==sha256)fail('已批准的说明文件哈希不符');
   const text=textFile(bytes);
   // Accept Windows line endings only as pairs, without normalizing signed bytes.
   if(!text?.trim()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(text))fail('说明文件须为有效 UTF-8 纯文本');
   const note='项目说明 ['+id+']，限当前任务，不更改权限或渠道。\n'+checkText(text);
   const signed={...receipt,mac:sign(input,receipt)};
   parts.push(note);
   resources.push(scope.resource);
   size+=bytes.length;
   receipts.push(signed);
   remember(assistant,scope,signed);
  }catch(error){
   forget(assistant,id);
   issues.push({id,reason:reason(error)});
  }
 }
 return {text:parts.join('\n\n'),receipts,issues,resources};
}
export function checkInstructionReceipts(input:InstructionContext,receipts:readonly Receipt[]){
 if(!receipts.length)return;
 const entries=read(assistantId.parse(input.assistant_id)).data;
 for(const receipt of receipts){
  const e=entries.find(e=>e.manifest.id===receipt.id)??fail('说明扩展已移除');
  const live=verify(input,e).receipt;
  if(live.kind!==receipt.kind||live.digest!==receipt.digest||live.sha256!==receipt.sha256||
    live.generation!==receipt.generation||live.grant!==receipt.grant||!Number.isSafeInteger(receipt.at)||
    typeof receipt.mac!=='string'||!/^[0-9a-f]{64}$/.test(receipt.mac)||
    !timingSafeEqual(Buffer.from(receipt.mac,'hex'),Buffer.from(sign(input,receipt),'hex')))
   fail('说明回执认证失败，或版本与授权已变化，请重新核对任务');
 }
}
