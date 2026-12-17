import {decodeMemory as decode,normalize,terms,protectedMemory,type Memory} from './records.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {checkText,clean,fail,safeName} from '../policy.js';
import {once,store,transaction,type Store} from '../storage/database.js';

const label=z.string().trim().min(1).max(128).transform(checkText);
const timestamp=z.number().int().nonnegative();
const action=z.object({
 op:z.enum(['list','search','get','add','update','pin','disable','delete','export','cleanup']).default('list'),
 assistant_id:label.optional(),project_id:label.optional(),job_id:label.optional(),
 id:z.string().uuid().optional(),operation_id:label.optional(),expected_version:timestamp.optional(),
 kind:z.enum(['context','session','assistant','project','task','handoff','archive']).optional(),
 text:z.string().trim().min(1).max(16000).transform(checkText).optional(),
 tags:z.array(label).max(32).optional(),file:z.string().transform(file=>safeName(file)).optional(),
 source:label.optional(),evidence:z.string().max(2000).transform(checkText).optional(),topic:label.optional(),
 expires_at:timestamp.nullable().optional(),pinned:z.boolean().optional(),disabled:z.boolean().optional(),
 query:z.string().max(512).optional(),include_disabled:z.boolean().default(false),
 since:timestamp.optional(),until:timestamp.optional(),limit:z.number().int().min(1).max(200).default(50),
 offset:timestamp.default(0),temporary:z.boolean().default(false)
});
type Input=z.infer<typeof action>;
function get(s:Store,scope:string,p:Input){
 if(!p.id)fail('缺少记忆编号');
 const row=s.db.prepare('SELECT * FROM memories WHERE scope=? AND id=?').get(scope,p.id);
 if(!row)fail('记忆不存在');
 return decode(s,scope,row);
}
function search(s:Store,scope:string,p:Input){
 const query=normalize(p.query??'');
 const tokens=[...new Set(terms(s,query,p.tags??[],p.file))].slice(0,64);
 const where=['scope=?','(expires IS NULL OR expires>?)','updated BETWEEN ? AND ?'];
 const args:(string|number)[]=[scope,Date.now(),p.since??0,p.until??Number.MAX_SAFE_INTEGER];
 if(!p.include_disabled||p.op==='export')where.push('disabled=0');
 if(tokens.length){
  where.push('id IN (SELECT id FROM terms WHERE term IN ('+tokens.map(()=>'?').join(',')+
   ') GROUP BY id HAVING count(*)=?)');
  args.push(...tokens,tokens.length);
 }
 const rows=s.db.prepare('SELECT * FROM memories WHERE '+where.join(' AND ')+' ORDER BY pinned DESC,updated DESC,id');
 const items:Memory[]=[];
 let skip=p.offset;
 for(const row of rows.iterate(...args)){
  const item=decode(s,scope,row);
  if((p.kind&&item.kind!==p.kind)||(p.file&&item.file!==p.file)||!normalize(item.text).includes(query)||
     p.tags?.some(t=>!item.tags.some(x=>normalize(x)===normalize(t))))continue;
  if(skip>0){skip--;continue}
  items.push(item);
  if(items.length===p.limit)break;
 }
 if(p.op==='export')return {items:items.map(m=>({
  id:m.id,text:clean(m.text),tags:m.tags.map(clean),kind:m.kind,created_at:m.created_at,updated_at:m.updated_at
 }))};
 return {items};
}
function write(s:Store,scope:string,p:Input){
 const now=Date.now(),db=s.db;
 if(p.op==='cleanup'){
  if(p.id||p.kind||p.file||p.query||p.tags?.length)fail('清理仅支持指定归属和更新时间范围');
  const rows=db.prepare('SELECT * FROM memories WHERE scope=? AND expires<=? AND updated BETWEEN ? AND ?')
   .all(scope,now,p.since??0,p.until??Number.MAX_SAFE_INTEGER);
  const remove=db.prepare('DELETE FROM memories WHERE id=? AND scope=?');
  let deleted=0;
  for(const row of rows){
   const item=decode(s,scope,row);
   if(!protectedMemory(s,item))deleted+=Number(remove.run(item.id,scope).changes);
  }
  return {deleted};
 }
 const old=p.op==='add'?undefined:get(s,scope,p);
 if(p.expected_version!==undefined&&p.expected_version!==(old?.version??0))fail('记忆版本冲突，请刷新');
 if(old&&p.op==='delete'){
  db.prepare('DELETE FROM memories WHERE id=? AND scope=?').run(old.id,scope);
  return {id:old.id,deleted:true};
 }
 if(old?.expires_at!=null&&old.expires_at<=now)fail('记忆已过期');
 if(p.op==='add'&&!p.text)fail('缺少记忆正文');
 const initial:Memory=old??{
  id:randomUUID(),version:0,created_at:now,updated_at:now,expires_at:null,
  kind:p.kind??(p.job_id?'task':p.project_id?'project':'assistant'),text:p.text!,tags:[],
  assistant_id:p.assistant_id,project_id:p.project_id,job_id:p.job_id,verified_at:null,
  source:'local',source_note:p.source,pinned:false,disabled:false,sharing:'private',confidence:'unverified'
 };
 const item={...initial,version:initial.version+1,updated_at:now};
 if(p.op==='pin')item.pinned=p.pinned??true;
 else if(p.op==='disable')item.disabled=p.disabled??true;
 else {
  item.text=p.text??item.text;
  item.tags=p.tags??item.tags;
  item.file=p.file??item.file;
  item.evidence=p.evidence??item.evidence;
  item.topic=p.topic??item.topic;
  item.pinned=p.pinned??item.pinned;
  item.disabled=p.disabled??item.disabled;
  if(p.expires_at!==undefined)item.expires_at=p.expires_at;
 }
 if(old&&p.op==='update'){
  item.confidence='unverified';item.verified_at=null;
  delete item.basis;delete item.fact_id;
 }
 const body=s.vault.seal('memory:'+scope+':'+item.id+':'+item.version,item);
 db.prepare(`INSERT INTO memories VALUES (?,?,?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,expires=excluded.expires,pinned=excluded.pinned,
   disabled=excluded.disabled,version=excluded.version,body=excluded.body`)
  .run(item.id,scope,now,item.expires_at,Number(item.pinned),Number(item.disabled),item.version,body);
 if(!old||item.text!==old.text||item.tags!==old.tags||item.file!==old.file){
  db.prepare('DELETE FROM terms WHERE id=?').run(item.id);
  const insert=db.prepare('INSERT OR IGNORE INTO terms VALUES (?,?)');
  for(const t of terms(s,item.text,item.tags,item.file))insert.run(t,item.id);
 }
 // Operation receipts contain no text so that deletion does not preserve another copy.
 return {id:item.id,version:item.version,updated_at:item.updated_at};
}

export function memoryAction(input:any):unknown {
 const p=action.parse({...input,operation_id:input?.operation_id??input?.operationId,
  expected_version:input?.expected_version??input?.expectedVersion});
 if(p.since!==undefined&&p.until!==undefined&&p.since>p.until)fail('记忆时间范围无效');
 if(!p.assistant_id&&!p.project_id&&!p.job_id)fail('请指定记忆所属助手、项目或任务');
 if(input?.shared||input?.share||input?.sharing&&input.sharing!=='private')fail('记忆未授权共享');
 if(p.temporary){
  if(['list','search','export'].includes(p.op))return {items:[]};
  fail('临时模式禁用长期记忆');
 }
 const s=store();
 const scope=s.vault.digest(JSON.stringify([p.assistant_id,p.project_id,p.job_id]));
 if(['list','search','export'].includes(p.op))return search(s,scope,p);
 if(p.op==='get'){
  const item=get(s,scope,p);
  if((item.expires_at!==null&&item.expires_at<=Date.now())||(item.disabled&&!p.include_disabled))
   fail('记忆已过期或禁用');
  return item;
 }
 return transaction(tx=>once(tx,'memory:'+scope,p.operation_id,p,()=>write(tx,scope,p)));
}

export {localMemoryAction} from './local.js';
export {action as memoryInput};
