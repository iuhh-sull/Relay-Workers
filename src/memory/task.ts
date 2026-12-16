import {createHash} from 'node:crypto';
import {z} from 'zod';
import {checkText,clean,fail} from '../policy.js';
import type {Store} from '../storage/database.js';
import {decodeMemory,normalize,type Memory} from './records.js';

// Local desk only. Use the existing exact scope, never the union of layers
// returned by local retrieval. A page token is not an authorization grant.
const paging={
 query:z.string().trim().max(512).default(''),
 offset:z.int().nonnegative().default(0),limit:z.int().min(1).max(100).default(50),
 snapshot:z.strictObject({
  ceiling:z.int().nonnegative(),revision:z.string().regex(/^[0-9a-f]{64}$/)
 }).optional()
};
const name=z.string().trim().min(1).max(128).transform(checkText);
const page=z.strictObject({...paging,op:z.literal('task_page'),job_id:z.uuid(),export:z.boolean().default(false)});
const assistant=z.strictObject({...paging,op:z.literal('assistant_page'),assistant_id:name});
const project=z.strictObject({...paging,op:z.literal('project_page'),project_id:name});
const evidence=z.strictObject({
 op:z.literal('task_sources'),job_id:z.uuid(),id:z.uuid(),expected_version:z.int().positive(),
 before:z.int().positive().optional()
});
export const exactReads=[page,assistant,project,evidence] as const;

export function exactPage(s:Store,p:z.infer<typeof page|typeof assistant|typeof project>){
 const job_id=p.op==='task_page'?p.job_id:undefined;
 const assistant_id=p.op==='assistant_page'?p.assistant_id:undefined;
 const project_id=p.op==='project_page'?p.project_id:undefined;
 const exporting=p.op==='task_page'&&p.export;
 const owner={job_id,assistant_id,project_id};
 if(p.offset&&!p.snapshot)fail('翻页缺少原记忆版本，请刷新');
 if(exporting&&p.query)fail('完整导出不能附带搜索条件');
 const scope=s.vault.digest(JSON.stringify([assistant_id,project_id,job_id]));
 const query=normalize(p.query);
 // Keeping the metadata cursor open holds one SQLite read snapshot. Later inserts are beyond
 // this rowid ceiling even when pinned or timestamped in the same millisecond.
 // The digest detects expiry, edits, removals, and rowid reuse before returning.
 const rows=s.db.prepare('SELECT rowid AS n,id,updated,expires,pinned,disabled,version FROM memories WHERE scope=? AND rowid<=? '+
  'AND (expires IS NULL OR expires>?)'+(exporting?' AND disabled=0':'')+' ORDER BY pinned DESC,updated DESC,id');
 const content=s.db.prepare('SELECT body FROM memories WHERE scope=? AND rowid=?');
 const hash=createHash('sha256');
 const items:unknown[]=[];
 let ceiling=0,total=0,expires=Infinity;
 for(const row of rows.iterate(scope,p.snapshot?.ceiling??Number.MAX_SAFE_INTEGER,Date.now())){
  ceiling=Math.max(ceiling,Number(row.n));
  if(row.expires!==null)expires=Math.min(expires,Number(row.expires));
  hash.update(JSON.stringify([row.n,row.id,row.version,row.updated,row.pinned,row.disabled,row.expires]));
  const visible=total>=p.offset&&items.length<p.limit;
  if(query||visible){
   const m=decodeMemory(s,scope,{...row,...content.get(scope,row.n)});
   // Old encrypted rows may omit all owner fields. Their authenticated label
   // already binds them to this exact scope. Only fill the returned projection.
   if((m.job_id!==undefined&&m.job_id!==job_id)||(m.assistant_id!==undefined&&m.assistant_id!==assistant_id)||
      (m.project_id!==undefined&&m.project_id!==project_id))fail('记忆归属不匹配');
   if(query&&!normalize(m.text).includes(query))continue;
   if(visible)items.push(exporting?{
    id:m.id,text:clean(m.text),tags:m.tags.map(clean),kind:m.kind,created_at:m.created_at,updated_at:m.updated_at
   }:{...m,...owner});
  }
  total++;
 }
 const revision=s.vault.digest(JSON.stringify(['exact-memory',scope,query,exporting,ceiling,hash.digest('hex')]));
 if(p.snapshot&&(p.snapshot.revision!==revision||p.snapshot.ceiling!==ceiling)||p.offset>total||expires<=Date.now())
  fail('记忆已更改或过期，请刷新后重新核对');
 return {...owner,query:p.query,export:exporting,offset:p.offset,limit:p.limit,total,items,snapshot:{ceiling,revision}};
}

// Share eligibility checks with verification. Only display a narrow summary,
// never pass raw command output, conversation content, or unrelated files.
export function factSummary(s:Store,f:Record<string,unknown>,m:Memory){
 const label=['fact',f.job,f.seq,f.generation,f.id,f.kind].join(':');
 const {data}=s.vault.open<{data:any}>(label,f.body);
 const info={id:f.id,event:f.seq,kind:f.kind};
 if(f.kind==='artifact'){
  const files=Array.isArray(data?.files)?data.files.filter((x:any)=>
   (!m.file||x?.file===m.file)&&typeof x?.sha256==='string'&&/^[0-9a-f]{64}$/.test(x.sha256)):[];
  if(files.length)return {...info,file:typeof files[0].file==='string'?clean(files[0].file):'未标注文件名',sha256:files[0].sha256,count:files.length};
 }else if(f.kind==='execution'&&data?.state==='finished'&&data.execution_id&&Number.isInteger(data.code)&&!data.timeout)
  return {...info,code:data.code,execution_id:clean(String(data.execution_id))};
}
export function taskSources(s:Store,p:z.infer<typeof evidence>){
 const scope=s.vault.digest(JSON.stringify([undefined,undefined,p.job_id]));
 const row=s.db.prepare('SELECT * FROM memories WHERE scope=? AND id=?').get(scope,p.id);
 if(!row)fail('记忆不存在');
 const m=decodeMemory(s,scope,row);
 if(m.version!==p.expected_version||m.disabled||m.expires_at!==null&&m.expires_at<=Date.now())
  fail('记忆已变化、禁用或过期，请刷新');
 const rows=s.db.prepare("SELECT * FROM facts WHERE job=? AND serial<? AND kind IN ('artifact','execution') ORDER BY serial DESC");
 const items=[];
 let before:number|undefined;
 for(const f of rows.iterate(p.job_id,p.before??Number.MAX_SAFE_INTEGER)){
  const item=factSummary(s,f,m);
  if(!item)continue;
  if(items.length===30){before=Number(f.serial)+1;break}
  items.push(item);
 }
 return {job_id:p.job_id,id:p.id,version:m.version,items,before};
}
