import type {RecordJob} from '../state.js';
import {fail} from '../policy.js';
import type {Store} from '../storage/database.js';
import {purged} from '../storage/history.js';

export function decode(s:Store,row:Record<string,unknown>){
 const r=s.vault.open<RecordJob>('task:'+row.id+':'+row.write_event,row.body);
 if(r.id!==row.id||r.status!==row.phase)fail('任务索引与正文不一致');
 r.event=Number(row.seq);
 r.updated=new Date(Number(row.updated)).toISOString();
 // A local handoff must not replace a waiting terminal's task body. Its
 // independent pointer and the two linked events commit together.
 if(r.job.fallback||r.from){
  const key='transfer:link:'+r.id;
  const linked=s.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
  if(linked)r.handoff=s.vault.open<RecordJob['handoff']>(key,linked.value);
 }
 if(r.handoff&&purged(s,r.handoff.id))delete r.handoff;
 if(r.from&&purged(s,r.from.id))delete r.from;
 return r;
}

export function current(s:Store,id:string){
 const row=s.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
 if(!row)fail('任务不存在');
 return decode(s,row);
}

// The caller appends the event in this transaction. Only the latest task body owns the write cursor.
export function put(s:Store,r:RecordJob,seq:number,now:number){
 if(seq===0&&purged(s,r.id))fail('会话已永久删除，不能用旧操作编号重建');
 const event=seq+1,updated=new Date(now).toISOString();
 const next={...r,event,updated};
 const body=s.vault.seal('task:'+r.id+':'+event,next);
 s.db.prepare('DELETE FROM meta WHERE key=?').run('preview:'+r.id);
 s.db.prepare(`INSERT INTO tasks VALUES(?,?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET phase=excluded.phase,body=excluded.body,write_event=excluded.write_event`)
  .run(r.id,r.status,now,seq,event,body);
 return next;
}
