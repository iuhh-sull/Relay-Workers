import {createHash,randomUUID} from 'node:crypto';
import {fail} from '../policy.js';
import {store,transaction,once,type Store} from '../storage/database.js';
import type {RecordJob} from '../state.js';
import {current} from './records.js';
import {append,head,mutate} from './events.js';
import {queue,type Message} from './queue.js';

export type TerminalSnapshot={generation:number,seq:number,data:string,rows?:number,cols?:number};
function validNumber(n:number){return Number.isSafeInteger(n)&&n>=0}
export function saveTerminalSnapshot(id:string,screen:TerminalSnapshot){
 if(!screen||!validNumber(screen.generation)||!validNumber(screen.seq)||typeof screen.data!=='string'||
   Buffer.byteLength(screen.data)>1048576||
   [screen.rows,screen.cols].some(n=>n!==undefined&&(!validNumber(n)||n<1||n>10000)))
  fail('终端快照无效或超限');
 const {generation,seq,data,rows,cols}=screen;
 transaction(s=>{
  head(s,id);
  if(generation<(current(s,id).generation??0))fail('终端快照世代过期');
  const body=s.vault.seal('screen:'+id+':'+generation+':'+seq,{generation,seq,data,rows,cols});
  const saved=s.db.prepare(`INSERT INTO screens VALUES(?,?,?,?)
   ON CONFLICT(job) DO UPDATE SET generation=excluded.generation,seq=excluded.seq,body=excluded.body
   WHERE excluded.generation>generation OR (excluded.generation=generation AND excluded.seq>seq)`)
   .run(id,generation,seq,body);
  if(!saved.changes)fail('终端快照世代或序号过期');
 });
}
export function readTerminalSnapshot(id:string){
 const s=store();
 head(s,id);
 const row=s.db.prepare('SELECT * FROM screens WHERE job=?').get(id);
 if(row)return s.vault.open<TerminalSnapshot>('screen:'+id+':'+row.generation+':'+row.seq,row.body);
}

type Saved={record:RecordJob,queue:Message[],reason:string};
function hash(data:string){return createHash('sha256').update(data).digest('hex')}
export function saveCheckpoint(s:Store,record:RecordJob,event:number,reason:string){
 const job=record.id;
 const value:Saved={record:{...record,event},queue:queue(s,job),reason};
 const id=randomUUID(),created_at=Date.now();
 const sha256=hash(JSON.stringify(value));
 const body=s.vault.seal('checkpoint:'+job+':'+id+':'+event,value);
 s.db.prepare('INSERT INTO checkpoints VALUES(?,?,?,?,?,?)').run(job,id,event,created_at,sha256,body);
 return {id,job_id:job,event,created_at,sha256,reason};
}
export function checkpointJob(id:string,expectedEvent?:number,operationId?:string){
 return mutate(id,s=>once(s,id,operationId,['checkpoint'],()=>{
  head(s,id,expectedEvent);
  const record=current(s,id);
  const event=append(s,id,'checkpoint');
  return saveCheckpoint(s,record,event,'manual');
 }));
}
export function readCheckpoint(id:string,checkpointId?:string){
 const s=store();
 head(s,id);
 const row=checkpointId===undefined
  ?s.db.prepare('SELECT * FROM checkpoints WHERE job=? ORDER BY seq DESC LIMIT 1').get(id)
  :s.db.prepare('SELECT * FROM checkpoints WHERE job=? AND id=?').get(id,checkpointId);
 if(!row)return;
 const value=s.vault.open<Saved>('checkpoint:'+id+':'+row.id+':'+row.seq,row.body);
 if(hash(JSON.stringify(value))!==row.sha256)fail('检查点校验失败');
 return {id:String(row.id),job_id:id,event:Number(row.seq),created_at:Number(row.created),sha256:String(row.sha256),...value};
}
