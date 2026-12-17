import {exactReads,exactPage,taskSources,factSummary} from './task.js';
import {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';
import {checkText,fail,safeName} from '../policy.js';
import {once,store,transaction,type Store} from '../storage/database.js';
import {decodeMemory,normalize as norm,terms,type Memory} from './records.js';

const label=z.string().trim().min(1).max(128).transform(checkText);
const owner={assistant_id:label.optional(),project_id:label.optional(),job_id:label.optional()};
const read=z.strictObject({
 op:z.literal('retrieve'),...owner,query:z.string().trim().max(512).refine(q=>!q.includes('\0')).default(''),
 tags:z.array(label).max(32).default([]),file:z.string().transform(file=>safeName(file)).optional(),
 since:z.int().nonnegative().default(0),until:z.int().nonnegative().default(Number.MAX_SAFE_INTEGER),
 limit:z.int().min(1).max(200).default(50),offset:z.int().nonnegative().default(0)
});
const verify=z.strictObject({
 op:z.literal('verify'),...owner,id:z.uuid(),operation_id:label,expected_version:z.int().positive(),
 basis:z.enum(['instruction','decision','summary','fact']),fact_id:z.uuid().optional(),confirm:z.literal(true)
});
type Owner=Pick<z.infer<typeof read>,'assistant_id'|'project_id'|'job_id'>;
function scope(s:Store,p:Owner){return s.vault.digest(JSON.stringify([p.assistant_id,p.project_id,p.job_id]))}
function rank(m:Memory){
 if(m.basis==='instruction'&&m.confidence==='confirmed')return 1;
 if(m.pinned)return 2;
 if(m.confidence==='evidence'&&m.fact_id)return 3;
 if(m.basis==='decision'&&m.confidence==='confirmed')return 4;
 if(m.basis==='summary')return 5;
 return 6;
}

function link(s:Store,p:z.infer<typeof verify>){
 const key=scope(s,p);
 const row=s.db.prepare('SELECT * FROM memories WHERE id=? AND scope=?').get(p.id,key);
 if(!row)fail('记忆不存在');
 const m=decodeMemory(s,key,row);
 if(m.version!==p.expected_version)fail('记忆版本冲突');
 const now=Date.now();
 if(m.disabled||(m.expires_at!==null&&m.expires_at<=now))fail('记忆已禁用或过期');
 if(p.basis==='fact'){
  if(!p.job_id||!p.fact_id)fail('证据必须关联同一任务的事实');
  const f=s.db.prepare("SELECT * FROM facts WHERE id=? AND job=? AND kind IN ('artifact','execution')")
   .get(p.fact_id,p.job_id);
  if(!f)fail('未找到同任务的成果或执行证据');
  if(!factSummary(s,f,m))fail('执行未完成或缺少可核验的文件哈希');
 }else if(p.fact_id)fail('只有证据记忆可关联执行记录');
 m.basis=p.basis;m.fact_id=p.fact_id;
 m.confidence=p.basis==='fact'?'evidence':p.basis==='summary'?'unverified':'confirmed';
 m.verified_at=p.basis==='summary'?null:now;
 m.version++;m.updated_at=now;
 const body=s.vault.seal('memory:'+key+':'+m.id+':'+m.version,m);
 s.db.prepare('UPDATE memories SET version=?,updated=?,body=? WHERE id=? AND scope=?').run(m.version,now,body,m.id,key);
 return {id:m.id,version:m.version,confidence:m.confidence,verified_at:m.verified_at};
}
function retrieve(s:Store,p:z.infer<typeof read>){
 if(p.since>p.until)fail('时间范围无效');
 // Only combinations of the explicitly requested scopes are eligible.
 const keys=new Set<string>();
 for(const assistant_id of new Set([undefined,p.assistant_id]))
  for(const project_id of new Set([undefined,p.project_id]))
   for(const job_id of new Set([undefined,p.job_id]))
    if(assistant_id||project_id||job_id)keys.add(scope(s,{assistant_id,project_id,job_id}));
 const query=norm(p.query),words=query.split(/\s+/u).filter(Boolean);
 const supported=s.db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok").get()?.ok===1;
 const phrases=words.filter(w=>Array.from(w).length>=3);
 const index=supported&&phrases.length?new DatabaseSync(':memory:'):undefined;
 try{
  // Ephemeral, bounded batches. No query or decrypted text touches the on-disk SQLite database.
  index?.exec("PRAGMA temp_store=MEMORY; CREATE VIRTUAL TABLE docs USING fts5(text,tokenize='trigram')");
  const insert=index?.prepare('INSERT INTO docs(rowid,text) VALUES(?,?)');
  const match=index?.prepare('SELECT rowid FROM docs WHERE docs MATCH ?');
  const expression=phrases.map(q=>'"'+q.replaceAll('"','""')+'"').join(' AND ');
  const tokens=[...new Set([...terms(s,'',p.tags,p.file),...words.flatMap(word=>terms(s,word,[]))])].slice(0,64);
  const filter=tokens.length?' AND id IN (SELECT id FROM terms WHERE term IN ('+tokens.map(()=>'?').join(',')+
   ') GROUP BY id HAVING count(*)=?)':'';
  const rows=s.db.prepare('SELECT * FROM memories WHERE scope IN ('+[...keys].map(()=>'?').join(',')+
   ') AND updated BETWEEN ? AND ? AND disabled=0 AND (expires IS NULL OR expires>?)'+filter);
  type Hit=Memory&{priority:number};
  const hits:Hit[]=[],batch:Memory[]=[];
  // Keep conflict membership independent of the result page, without retaining full texts.
  const groups=new Map<string,{winner:string,priority:number,at:number,ids:string[]}>();
  const size=p.offset+p.limit;
  const sort=(a:Hit,b:Hit)=>a.priority-b.priority||
   (b.verified_at??b.updated_at)-(a.verified_at??a.updated_at)||a.id.localeCompare(b.id);
  let total=0;
  const push=(m:Memory)=>{
   const text=norm(m.text);
   if(!words.every(w=>text.includes(w)))return;
   total++;
   const priority=rank(m),at=m.verified_at??m.updated_at;
   if(m.topic){
    const group=groups.get(m.topic)??{winner:m.id,priority,at,ids:[]};
    if(priority<group.priority||(priority===group.priority&&
      (at>group.at||(at===group.at&&m.id.localeCompare(group.winner)<0)))){
     group.winner=m.id;group.priority=priority;group.at=at;
    }
    group.ids.push(m.id);
    groups.set(m.topic,group);
   }
   hits.push({...m,priority});
   if(hits.length>=size+128){hits.sort(sort);hits.length=size}
  };
  const flush=()=>{
   if(!batch.length||!match)return;
   for(const row of match.all(expression))push(batch[Number(row.rowid)-1]);
   index!.exec('DELETE FROM docs');batch.length=0;
  };
  for(const row of rows.iterate(...keys,p.since,p.until,Date.now(),...tokens,...(tokens.length?[tokens.length]:[]))){
   const item=decodeMemory(s,String(row.scope),row);
   if((p.file&&item.file!==p.file)||p.tags.some(tag=>!item.tags.some(t=>norm(t)===norm(tag))))continue;
   if(insert){
    insert.run(batch.push(item),norm(item.text));
    if(batch.length===128)flush();
   }else push(item);
  }
  flush();
  hits.sort(sort);
  const items=hits.slice(p.offset,p.offset+p.limit);
  const topics=new Set(items.map(m=>m.topic).filter((t):t is string=>!!t));
  const conflicts=Array.from(topics,topic=>{
   const {winner,ids}=groups.get(topic)!;
   return {topic,winner,alternatives:ids.filter(id=>id!==winner)};
  }).filter(x=>x.alternatives.length);
  return {items,total,conflicts,engine:index?'fts5':'terms',local_only:true};
 }finally{index?.close()}
}
export function localMemoryAction(input:unknown){
 const p=z.discriminatedUnion('op',[read,verify,...exactReads]).parse(input);
 if(p.op==='task_page'||p.op==='assistant_page'||p.op==='project_page')return exactPage(store(),p);
 if(p.op==='task_sources')return taskSources(store(),p);
 if(!p.assistant_id&&!p.project_id&&!p.job_id)fail('请指定记忆归属');
 if(p.op==='retrieve')return retrieve(store(),p);
 return transaction(s=>once(s,'memory-verify:'+scope(s,p),p.operation_id,p,()=>link(s,p)));
}
