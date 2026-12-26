import path from 'node:path';
import fs from 'node:fs';
import {dataRoot} from '../config/paths.js';
import {fail} from '../policy.js';
import {stageFile} from '../storage/crypto.js';
import {store,transaction,type Store} from '../storage/database.js';
import {eventNotices,type Notice} from './notifications.js';

export const UUID=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function dir(id:string){
 if(typeof id!=='string'||!UUID.test(id))fail('任务编号无效');
 return path.join(dataRoot,'jobs',id);
}
export const cancelled=(id:string)=>fs.existsSync(path.join(dir(id),'cancel'));

export function head(s:Store,id:string,expected?:number){
 dir(id);
 const row=s.db.prepare('SELECT phase,seq,write_event FROM tasks WHERE id=?').get(id);
 if(!row)fail('任务不存在');
 if(expected!==undefined&&expected!==row.seq)fail('任务版本冲突，请刷新');
 return {phase:String(row.phase),seq:Number(row.seq),write:Number(row.write_event)};
}

// All task-related mutations allocate their cursor inside the same write transaction.
export function append(s:Store,id:string,kind:string,detail:object={},now=Date.now(),extra:Notice[]=[]){
 const {db,vault}=s;
 const row=db.prepare('UPDATE tasks SET seq=seq+1,updated=? WHERE id=? RETURNING seq,phase').get(now,id);
 if(!row)fail('任务不存在');
 const event=Number(row.seq);
 const notifications=eventNotices(kind,String(row.phase),detail,extra);
 const payload={...detail,kind,event,job_id:id,at:new Date(now).toISOString(),phase:row.phase,notifications};
 // SQLite may reuse the largest rowid after erasure. Never let a new
 // event fall behind an already connected workbench's global SSE cursor.
 db.prepare(`INSERT INTO events(rowid,job,seq,kind,at,phase,body)
   VALUES(max(coalesce((SELECT max(rowid) FROM events),0),
    coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key='events:floor'),0))+1,?,?,?,?,?,?)`)
   .run(id,event,kind,now,row.phase,vault.seal('event:'+id+':'+event,payload));
 db.prepare('INSERT OR IGNORE INTO outbox VALUES(?,?)').run(id,event);
 return event;
}

// Compare only unopened event positions. Per-task seq numbers cannot be
// compared across jobs, but append() maintains a global order on rowid.
export function firstUnreadPosition(s:Store,id:string,after:number){
 const row=s.db.prepare('SELECT rowid FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT 1').get(id,after);
 return row?Number(row.rowid):Infinity;
}

export function eventsSince(id:string,after:number):any[]{
 dir(id);
 if(!Number.isSafeInteger(after)||after<0)fail('事件游标无效');
 const {db,vault}=store();
 return db.prepare('SELECT seq,body FROM events WHERE job=? AND seq>? ORDER BY seq LIMIT 80')
  .all(id,after).map(row=>vault.open('event:'+id+':'+row.seq,row.body));
}

export function subscribeEvents(id:string,after:number,onEvent:(event:any)=>void,onError?:(error:unknown)=>void){
 head(store(),id);
 if(!Number.isSafeInteger(after)||after<0)fail('事件游标无效');
 let timer:NodeJS.Timeout|undefined,stopped=false;
 function stop(){stopped=true;clearTimeout(timer)}
 function poll(){
  if(stopped)return;
  try{
   const page=eventsSince(id,after);
   for(const event of page){
    if(stopped)return;
    onEvent(event);
    after=event.event;
   }
   if(!stopped)timer=setTimeout(poll,page.length===80?0:150);
  }catch(error){stop();if(onError)onError(error);else process.emitWarning('事件订阅中断，请从已确认游标重新订阅')}
 }
 timer=setTimeout(poll,0);
 return stop;
}

// These two files are projections for old watchers. The database retains the full stream.
// Stage and fsync outside the write transaction. A newer cursor supersedes stale output.
function project(id:string){
 const {db}=store(),folder=dir(id);
 const row=db.prepare('SELECT id,phase,seq,updated FROM tasks JOIN outbox ON id=job WHERE id=?').get(id);
 if(!row)return false;
 const recent=db.prepare('SELECT seq,at,kind,phase FROM events WHERE job=? AND seq<=? ORDER BY seq DESC LIMIT 80')
  .all(id,row.seq);
 const files:ReturnType<typeof stageFile>[]=[];
 try{
  files.push(stageFile(path.join(folder,'events.jsonl'),recent.reverse().map(e=>JSON.stringify({
   event:e.seq,at:new Date(Number(e.at)).toISOString(),kind:e.kind,phase:e.phase
  })+'\n').join('')));
  files.push(stageFile(path.join(folder,'task.json'),JSON.stringify({
   id,status:row.phase,event:row.seq,updated:new Date(Number(row.updated)).toISOString(),storage:'sqlite-v1'
  })));
  return transaction(()=>{
   if(!db.prepare('DELETE FROM outbox WHERE job=? AND (SELECT seq FROM tasks WHERE id=?)=?')
     .run(id,id,row.seq).changes)return false;
   for(const file of files)file.publish();
   return true;
  });
 }finally{for(const file of files)file.discard()}
}
export function flushOutbox(limit=100){
 if(!Number.isSafeInteger(limit)||limit<1)fail('投递数量无效');
 const pending=store().db.prepare('SELECT job FROM outbox ORDER BY rowid LIMIT ?').all(limit);
 let delivered=0;
 const errors:unknown[]=[];
 for(const item of pending){
  try{if(project(String(item.job)))delivered++}catch(error){errors.push(error)}
 }
 if(errors.length)throw new AggregateError(errors,'部分兼容文件投递失败');
 return delivered;
}
export function mutate<T>(id:string,fn:(s:Store)=>T){
 dir(id);
 const result=transaction(fn);
 // The authoritative commit has succeeded. A failed mirror must never trigger a replay.
 try{project(id)}catch{process.emitWarning('任务已入库，兼容文件更新待重试')}
 return result;
}
