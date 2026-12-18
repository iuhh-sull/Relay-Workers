import {randomUUID} from 'node:crypto';
import {fail} from '../policy.js';
import type {RecordJob} from '../state.js';
import {store,type Store} from '../storage/database.js';
import {head} from './events.js';
import {recordOutcome} from './tool-outcomes.js';

const kinds=['conversation','session','approval','turn','attempt','interaction','message','tool_invocation',
 'execution','artifact','usage','handoff','recovery','reply'] as const;
export type Fact={kind:typeof kinds[number],data:unknown,linkedCall?:string};
type Entry=Fact&{id:string,job_id:string,event:number,generation:number,version:1};
function label(job:string,event:number,generation:number,id:string,kind:string){
 return ['fact',job,event,generation,id,kind].join(':');
}

// Each row has its own identity. A call_id from the model is evidence, never a local execution id.
export function writeFact(s:Store,job:string,event:number,generation:number,{kind,data}:Fact){
 if(!kinds.includes(kind)||data===undefined)fail('任务事实无效');
 const id=randomUUID();
 const body=s.vault.seal(label(job,event,generation,id,kind),{id,job_id:job,event,generation,kind,data,version:1});
 s.db.prepare('INSERT INTO facts(id,job,seq,kind,generation,body) VALUES(?,?,?,?,?,?)')
  .run(id,job,event,kind,generation,body);
}

export function factsSince(job:string,after=0,kind?:Fact['kind']){
 if(!Number.isSafeInteger(after)||after<0||kind!==undefined&&!kinds.includes(kind))fail('事实类型或游标无效');
 const s=store();
 head(s,job);
 const rows=s.db.prepare('SELECT * FROM facts WHERE job=? AND serial>?'+(kind?' AND kind=?':'')+
  ' ORDER BY serial LIMIT 80').all(job,after,...(kind?[kind]:[]));
 return rows.map(row=>{
  const name=label(job,Number(row.seq),Number(row.generation),String(row.id),String(row.kind));
  return {...s.vault.open<Entry>(name,row.body),cursor:Number(row.serial)};
 });
}

// Resolve a receipt whose owner exited after persisting the user's input.
// Match only facts recorded since this specific claim, never earlier turns
// containing the same user text.
export function inputRecorded(s:Store,job:string,after:number,text:string,generation?:number,before=Number.MAX_SAFE_INTEGER){
 const query=s.db.prepare("SELECT id,seq,generation,body FROM facts WHERE job=? AND kind='interaction' AND seq>? AND seq<? ORDER BY seq");
 for(const row of query.iterate(job,after,before)){
  if(generation!==undefined&&row.generation!==generation)continue;
  const name=label(job,Number(row.seq),Number(row.generation),String(row.id),'interaction');
  const {data}=s.vault.open<{data:{kind:string,text?:string}}>(name,row.body);
  if(data.kind==='user'&&data.text===text)return true;
 }
 return false;
}

// A wake records its first user input in the *new* generation. Only accept
// the fact if the very same event committed the matching wake handoff.
export function wakeInputRecorded(s:Store,job:string,after:number,text:string,from:number,before:number){
 const row=s.db.prepare(`SELECT i.id,i.seq,i.body,h.id AS handoff,h.body AS proof FROM facts AS i
  JOIN facts AS h ON h.job=i.job AND h.seq=i.seq AND h.generation=i.generation AND h.kind='handoff'
  WHERE i.job=? AND i.kind='interaction' AND i.generation=? AND i.seq>? AND i.seq<? ORDER BY i.serial LIMIT 1`)
  .get(job,from+1,after,before);
 if(!row)return false;
 const id=(key:unknown,kind:string)=>label(job,Number(row.seq),from+1,String(key),kind);
 const handoff=s.vault.open<{data:{from_generation:number,reason:string}}>(id(row.handoff,'handoff'),row.proof).data;
 const user=s.vault.open<{data:{kind:string,text:string}}>(id(row.id,'interaction'),row.body).data;
 return handoff.reason==='wake'&&handoff.from_generation===from&&user.kind==='user'&&user.text===text;
}

// This index lives in the same transaction as the interaction. It survives
// process restarts and session rollover, and contains no raw call IDs.
function reserveToolIds(s:Store,job:string,items:any[]){
 const calls=items.filter(item=>item.kind==='tool'&&typeof item.call_id==='string'&&item.call_id);
 if(!calls.length)return;
 const marker='tool-index:'+job;
 const insert=s.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)');
 const key=(id:string)=>'tool-call:'+s.vault.digest(JSON.stringify([job,id]));
 if(insert.run(marker,'1').changes){
  // The first reservation on a pre-index database includes older generations.
  const prior=s.db.prepare("SELECT id,seq,generation,body FROM facts WHERE job=? AND kind='interaction'");
  for(const row of prior.iterate(job)){
   const name=label(job,Number(row.seq),Number(row.generation),String(row.id),'interaction');
   const {data}=s.vault.open<{data:{kind:string,call_id?:string}}>(name,row.body);
   if(data.kind==='tool'&&data.call_id)insert.run(key(data.call_id),'1');
  }
 }
 for(const item of calls){
  if(!insert.run(key(item.call_id),'1').changes)fail('工具调用编号已提交，禁止重复执行，请核对执行记录');
 }
}

export function recordFacts(s:Store,prior:RecordJob|undefined,r:RecordJob,extra:Fact[]){
 const generation=r.generation??0;
 const add=(kind:Fact['kind'],data:unknown)=>writeFact(s,r.id,r.event!,generation,{kind,data});
 const changed=(a:unknown,b:unknown)=>JSON.stringify(a)!==JSON.stringify(b);
 if(!prior)add('conversation',{assistant_id:r.assistant_id,from:r.from,task:r.job.task,staged:r.staged});
 if(!prior||generation!==(prior.generation??0)){
  add('session',{provider:r.provider,model:r.model,configVersion:r.context?.configVersion,effort:r.job.effort});
  if(prior)add('handoff',{...r.context?.lastHandoff,from_generation:prior.generation??0,to_generation:generation,interactions:r.interactions});
 }
 if(prior?.status==='awaiting_confirmation'&&r.status==='running')
  add('approval',{revision:r.revision,provider:r.provider,model:r.model,staged:r.staged});
 if(r.meter.turns>(prior?.meter.turns??0))add('turn',{turn:r.meter.turns,provider:r.provider});
 if((r.meter.attempts??0)>(prior?.meter.attempts??0))
  add('attempt',{turn:r.meter.turns,attempt:r.meter.attempts,provider:r.provider});
 if(changed(prior?.meter,r.meter))add('usage',{provider:r.provider,meter:r.meter});
 const delta=(r.interactions??0)-(prior?.interactions??0);
 if(delta>0&&Array.isArray(r.context?.batch)){
  const items=r.context.batch.slice(-delta);
  reserveToolIds(s,r.id,items);
  for(const item of items)add('interaction',item);
 }
 const terminal=r.context?.terminal,previous=prior?.context?.terminal;
 if(changed(previous?.pending,terminal?.pending)&&terminal?.pending?.length)
  add('tool_invocation',{pending:terminal.pending});
 if(terminal&&changed(previous,terminal))add('execution',{terminal});
 if(r.retry&&changed(prior?.retry,r.retry))add('recovery',{retry:r.retry});
 if(r.result&&changed(prior?.result,r.result)){
  add('reply',{reply:r.reply,result:r.result});
  if(r.result.artifacts)add('artifact',{baseline:r.staged,files:r.result.artifacts,reply:r.reply});
 }
 if(r.handoff&&changed(prior?.handoff,r.handoff))add('handoff',r.handoff);
 for(const fact of extra){
  add(fact.kind,fact.data);
  if(fact.kind==='execution')recordOutcome(s,r.id,fact.data,fact.linkedCall);
 }
}
