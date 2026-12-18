import {markers,settings,idleDelay} from '../context/continuity.js';
import {requirePrerequisites} from '../orchestration/dependencies.js';
import {requireActive} from '../permissions/active.js';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {clean,fail} from '../policy.js';
import type {RecordJob} from '../state.js';
import {store,transaction,type Store} from '../storage/database.js';
import {purged,type Bucket} from '../storage/history.js';
import {append,cancelled,dir,mutate} from './events.js';
import {current,decode,put} from './records.js';
import {settle} from './queue.js';
import {recordFacts,writeFact,type Fact} from './facts.js';
import {taskNotices} from './notifications.js';
import {saveCheckpoint} from './checkpoints.js';
import {running,checkLease,reserveTurn,clearTurn} from '../orchestration/leases.js';
export {capacity} from '../orchestration/leases.js';

function stopAgentReport(context?:Record<string,any>){
 const report=context?.agents;
 if(!report)return;
 report.active=0;report.queued=0;
 for(const thread of report.threads)if(thread.status==='running'||thread.status==='queued')thread.status='cancelled';
}
function live(r:RecordJob){
 if(cancelled(r.id))r.status='cancelled';
 else if(r.pid&&r.status==='running'&&!running(r.pid)){
  stopAgentReport(r.context);
  r.status='interrupted';
  r.error='工作进程意外关闭，需核对未完成执行';
 }
 return r;
}
export function read(id:string):RecordJob {
 const folder=dir(id),s=store();
 const row=s.db.prepare("SELECT t.*,m.value AS preview FROM tasks t LEFT JOIN meta m ON m.key='preview:'||t.id WHERE t.id=?").get(id);
 if(row){
  const r=decode(s,row);
  if(row.preview)r.preview_text=s.vault.open<string>('preview:'+id+':'+row.write_event,row.preview)||undefined;
  return live(r);
 }
 if(purged(s,id))fail('会话已永久删除');
 // Direct lookup only. No directory traversal or writes to v1 records.
 const file=path.join(folder,'task.json');
 if(!fs.existsSync(file))fail('任务不存在');
 const old=JSON.parse(fs.readFileSync(file,'utf8'));
 if(old.id!==id||old.storage||!old.job||!old.meter)fail('任务索引缺失，请检查备份');
 return live(old);
}
export function listRecords(limit=100,offset=0):RecordJob[]{
 if(!Number.isSafeInteger(limit)||limit<0||!Number.isSafeInteger(offset)||offset<0)fail('分页参数无效');
 const s=store();
 return s.db.prepare('SELECT * FROM tasks ORDER BY updated DESC,id LIMIT ? OFFSET ?')
  .all(limit,offset).map(row=>live(decode(s,row)));
}
// Filter before LIMIT. A buried record filed from a later page should be
// immediately visible at the top of its destination, even after a restart.
export function deskRecords(limit:number,offset:number,bucket:Bucket){
 if(!Number.isSafeInteger(offset)||offset<0)fail('分页参数无效');
 const s=store();
 const query=bucket==='main'?
  `SELECT t.*,h.version AS record_version FROM tasks t LEFT JOIN desk_history h ON h.job=t.id
   WHERE h.bucket IS NULL OR h.bucket='main' ORDER BY t.updated DESC,t.id`:
  `SELECT t.*,h.version AS record_version FROM desk_history h JOIN tasks t ON t.id=h.job
   WHERE h.bucket=? ORDER BY h.version DESC`;
 return s.db.prepare(query+' LIMIT ? OFFSET ?').all(...(bucket==='main'?[]:[bucket]),limit,offset)
  .map(row=>({...live(decode(s,row)),bucket,record_version:Number(row.record_version??0)}));
}
// This is a transient UI projection. A preview must never advance seq,
// rewrite the authoritative record or update a task's idle clock.
export function persistPreview(r:RecordJob){
 const id=r.id;
 dir(id);
 transaction(s=>{
  const row=s.db.prepare('SELECT seq,write_event,phase FROM tasks WHERE id=?').get(id);
  if(!row||row.phase==='cancelled'||cancelled(id)||(r.event??-1)<Number(row.write_event)||(r.event??-1)>Number(row.seq))return;
  const key='preview:'+id;
  s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)')
   .run(key,s.vault.seal(key+':'+row.write_event,r.preview_text?.slice(-32000)??''));
 });
}
// The first 16 base64 characters are the fresh IV. Compare them only in
// the local desk process and send the existing cursor with no preview body.
export function previewChanges(seen:Map<string,string>){
 const rows=store().db.prepare(`SELECT id,seq,substr(value,1,16) AS stamp FROM meta
  JOIN tasks ON id=substr(key,9) WHERE key GLOB 'preview:*'`).all();
 const changes:{id:string,event:number}[]=[];
 for(const row of rows)if(seen.get(String(row.id))!==row.stamp)changes.push({id:String(row.id),event:Number(row.seq)});
 seen.clear();
 for(const row of rows)seen.set(String(row.id),String(row.stamp));
 return changes;
}
function milestone(previous:RecordJob|undefined,next:RecordJob){
 if(previous?.pid&&!next.pid&&next.status==='interrupted')return 'offline';
 if(previous&&(previous.generation??0)!==(next.generation??0))return 'generation';
 if(previous?.status!==next.status&&['interrupted','paused','sleeping','answered','completed','failed','cancelled','closed'].includes(next.status))
  return 'status';
 if(next.retry&&next.retry.attempt!==previous?.retry?.attempt)return 'retry';
 const terminal=next.context?.terminal;
 if(JSON.stringify(terminal?.pending)!==JSON.stringify(previous?.context?.terminal?.pending)&&previous)
  return terminal?.pending?.length?'tool-pending':'tool-result';
 const prior=previous?.context?.window??previous?.interactions??0;
 const count=next.context?.window??next.interactions??0;
 if(!Number.isSafeInteger(count)||count<=prior)return;
 const points=markers(next);
 const policy=settings(next),step=policy.checkpoint_every??15;
 const boundary=Math.floor(count/step)*step;
 if(policy.periodic!==false&&boundary>prior)return 'interaction-'+boundary;
 for(const n of [points.verify,points.prepare]){
  if(n!==undefined&&prior<n&&count>=n)return 'interaction-'+n;
 }
 if(next.context?.batch?.some((item:any)=>item.kind==='user'))return 'user-input';
 if(previous?.context?.progress!==next.context?.progress)return 'tool-result';
}
export function persist(rec:RecordJob,expectedEvent?:number,facts:Fact[]=[]){
 const id=rec.id;
 const result=mutate(id,s=>{
  const row=s.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  const previous=row?decode(s,row):undefined;
  const seq=Number(row?.seq??0);
  if(expectedEvent!==undefined&&expectedEvent!==seq)fail('任务版本冲突，请刷新');
  if(row&&previous){
   const cursor=rec.event??-1;
   if(!Number.isSafeInteger(cursor)||cursor<Number(row.write_event)||cursor>seq)
    fail('任务写入冲突，请重新读取');
   if((rec.interactions??0)<(previous.interactions??0))fail('累计交互计数不可回退');
   if((rec.generation??0)<(previous.generation??0)||rec.revision<previous.revision)
    fail('任务世代或确认版本过期');
   if(previous.staged!==rec.staged)fail('输入快照标识不可变');
   if(previous.provider!==rec.provider&&previous.context?.autoRoute){
    // Transfer an active seat without briefly consuming a second global slot.
    const binding=previous.context.autoRoute.find((p:{id:string})=>p.id===rec.provider);
    if(!previous.job.fallback||!previous.job.approved_providers.includes(rec.provider)||!binding||
       rec.context?.destination!==binding.destination||previous.model!==rec.model||
       previous.pid!==process.pid||rec.pid!==previous.pid||previous.status!=='running'||rec.status!=='running')
     fail('候选站点或任务状态已变更');
    requireActive(rec);
    const owner=s.db.prepare('DELETE FROM leases WHERE job=? AND pid=? RETURNING ticket').get(id,process.pid);
    if(!owner)fail('运行席位已释放');
    const pool=checkLease(s,rec.provider,{id});
    s.db.prepare('INSERT INTO leases VALUES(?,?,?,?)').run(id,pool,process.pid,owner.ticket);
   }
   if((previous.status==='cancelled'||cancelled(id))&&rec.status!=='cancelled')fail('任务已取消，拒绝迟到写入');
   if(previous.status!==rec.status){
    // A reserved startup or follow-up becomes a running task atomically.
    // In-place tool reloads can also start a fresh request from an idle PTY.
    if(rec.status==='running'&&rec.pid===process.pid){
     const slot=s.db.prepare(`SELECT l.pid,l.ticket,m.value AS turn FROM leases l
      LEFT JOIN meta m ON m.key='scheduler:turn:'||l.job WHERE l.job=?`).get(id);
     if(slot&&slot.pid!==process.pid)fail('终端已由其他进程接管');
     if(slot&&slot.ticket!==slot.turn)checkLease(s,rec.provider,{id});
    }
    clearTurn(s,id);
   }
  }else if(rec.event||fs.existsSync(path.join(dir(id),'task.json')))fail('旧任务只读，禁止覆盖');
  const now=Date.now();
  // Another window can enqueue while the terminal is closing. Settle the
  // final state and inspect the queue under the same SQLite writer lock.
  const retain=rec.backend==='codex'&&rec.status==='completed'&&!rec.pid&&
   previous?.status==='answered'&&previous.context?.restorable&&
   rec.result?.answer&&!rec.result.partial&&!rec.result.export_error&&
   !!s.db.prepare('SELECT 1 FROM messages WHERE job=? LIMIT 1').get(id);
  const final=retain?{...rec,status:'answered',context:{...rec.context,restorable:true}}:rec;
  const next=put(s,final,seq,now);
  const {updated,event}=next;
  const reason=retain?'queued-on-close':milestone(previous,next);
  const detail={
   reason:next.error?clean(next.error).slice(0,140):undefined,reply:next.reply||0,
   activity:next.activity.at(-1),turns:next.meter.turns,requested:next.job.effort,reported:next.meter.effort,
   interactions:next.interactions,generation:next.generation,checkpoint:reason,
   answer:['answered','completed'].includes(next.status)?clean(String(next.result?.answer??'')).slice(0,1200):undefined
  };
  append(s,id,row?'task.updated':'task.created',detail,now,previous?taskNotices(previous,next,facts):[]);
  if(next.job.persistent){
   const key='persistent:active:'+id;
   if(next.status==='answered'&&next.reply&&next.reply!==(previous?.reply??0)&&!next.result?.partial)
    s.db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').run(key,s.vault.seal(key,{reply:next.reply,at:now+1200}));
   else if(['completed','closed','cancelled','failed'].includes(next.status))
    s.db.prepare('DELETE FROM meta WHERE key=?').run(key);
  }
  recordFacts(s,previous,next,facts);
  if(reason||facts.length)saveCheckpoint(s,next,event,reason??'evidence');
  return {event,updated,...(retain?{status:next.status,context:next.context}:{})};
 });
 Object.assign(rec,result);
}

// Runtime must also confirm there is no pending input/approval before releasing any resources.
export function sleepJob(id:string,expectedEvent:number,now=Date.now(),
 forSettings?:(s:Store,r:RecordJob)=>RecordJob){
 return mutate(id,s=>{
  const r=current(s,id);
  if(expectedEvent!==r.event)fail('任务版本冲突，请刷新');
  const terminal=r.context?.terminal;
  if(!Number.isSafeInteger(now)||!forSettings&&now-Date.parse(r.updated)<idleDelay(r)||r.status!=='answered'||
    r.retry||r.result?.partial||r.result?.export_error||r.result?.excluded||!r.result?.answer||
    r.context?.approval||r.context?.paused||r.context?.revoked||
    ['running','uncertain'].includes(r.context?.compact?.state)||
    ['started','uncertain'].includes(r.context?.sdkExecution?.state)||
    terminal?.controlled||terminal?.approval||terminal?.uncertain||terminal?.retryable||terminal?.pending?.length||
    cancelled(id)||['pause','retry','finish'].some(name=>fs.existsSync(path.join(dir(id),name)))||
    s.db.prepare('SELECT 1 FROM messages WHERE job=? LIMIT 1').get(id))
   fail('尚未满足安全休眠条件');
  const prepared=forSettings?forSettings(s,r):r;
  const next=put(s,{...prepared,status:'sleeping',pid:undefined},expectedEvent,now);
  append(s,id,'task.sleeping',forSettings?{reason:'settings'}:{},now);
  return saveCheckpoint(s,next,next.event,forSettings?'settings':'idle');
 });
}
// The cancellation transaction records the decision while the worker can
// still be running. Only the matching ticket's owner (or dead-owner cleanup)
// can confirm release. Start from the latest committed record, never the
// worker's pre-cancellation copy, which may contain an uncommitted answer.
function releaseLease(s:Store,id:string,pid:number,ticket:string){
 const removed=s.db.prepare('DELETE FROM leases WHERE job=? AND pid=? AND ticket=?').run(id,pid,ticket);
 if(!removed.changes)return false;
 clearTurn(s,id,ticket);
 const row=s.db.prepare("SELECT * FROM tasks WHERE id=? AND phase='cancelled'").get(id);
 if(!row)return false;
 const prior=decode(s,row);
 if(prior.pid!==pid)return false;
 const context:Record<string,any>={...prior.context,restorable:false};
 if(prior.context?.agents)context.agents=structuredClone(prior.context.agents);
 stopAgentReport(context);
 const facts:Fact[]=[];
 if(context.terminal)context.terminal={...context.terminal,controlled:false,retryable:false};
 if(context.sdkExecution?.state==='started'){
  context.sdkExecution={...context.sdkExecution,state:'uncertain'};
  facts.push({kind:'execution',data:context.sdkExecution});
 }
 const now=Date.now(),next=put(s,{...prior,pid:undefined,retry:undefined,context},prior.event!,now);
 const event=append(s,id,'task.updated',{checkpoint:'release'},now,taskNotices(prior,next,facts));
 recordFacts(s,prior,next,facts);
 saveCheckpoint(s,next,event,'release');
 return true;
}

export function lease(id:string){
 dir(id);
 const ticket=randomUUID();
 transaction(s=>{
  const {db}=s,r=current(s,id),provider=r.provider;
  if(cancelled(id)||['closed','completed','cancelled','failed','sleeping'].includes(r.status))fail('当前任务不可执行');
  requireActive(r);
  requirePrerequisites(r);
  const pool=checkLease(s,provider,{id,releaseDead:releaseLease});
  db.prepare('INSERT INTO leases VALUES(?,?,?,?)').run(id,pool,process.pid,ticket);
  if(r.status!=='running')reserveTurn(s,id,ticket);
 });
 return ()=>{mutate(id,s=>releaseLease(s,id,process.pid,ticket))};
}

// Desktop startup reconciliation never sends a message or restarts a process.
// Recheck owner and cursor inside each short write transaction. Never steal a live slot.
export function recoverOrphans(onInterrupted?:(id:string)=>unknown){
 const {db}=store();
 const candidates=db.prepare(`SELECT job FROM leases
  UNION SELECT job FROM deliveries WHERE state='claimed'
  UNION SELECT id FROM tasks WHERE phase IN ('running','answered','paused','interrupted')`).all();
 const result={leases:0,deliveries:0,tasks:0};
 for(const candidate of candidates){
  const id=String(candidate.job);
  let interrupted=false;
  mutate(id,s=>{
   const slot=db.prepare('SELECT * FROM leases WHERE job=?').get(id);
   if(slot&&!running(Number(slot.pid))){
    if(releaseLease(s,id,Number(slot.pid),String(slot.ticket)))result.tasks++;
    result.leases++;
   }
   const d=db.prepare("SELECT id,pid FROM deliveries WHERE job=? AND state='claimed'").get(id);
   if(d&&!running(Number(d.pid))){
    settle(s,id,String(d.id),'uncertain');
    result.deliveries++;
   }
   const r=current(s,id);
   const compact=r.context?.compact;
   const lostCompaction=compact?.state==='running'&&!running(compact.ownerPid??r.pid);
   if(!['running','answered','paused','interrupted'].includes(r.status)||(!lostCompaction&&(!r.pid||running(r.pid))))return;
   const prior=structuredClone(r);
   if(lostCompaction)compact.state='uncertain';
   if(r.context?.sdkExecution?.state==='started')r.context.sdkExecution.state='uncertain';
   const terminal=r.context?.terminal;
   const uncertain=!!(terminal?.pending?.length||terminal?.uncertain||lostCompaction||r.context?.sdkExecution?.state==='uncertain');
   if(cancelled(id))r.status='cancelled';
   else if(r.status!=='answered'||uncertain||r.retry||r.result?.partial||!r.result?.answer){
    r.status='interrupted';
    r.error='工作进程意外关闭，需核对未完成执行';
    if(prior.status==='running'&&r.backend==='codex'&&r.context){
     interrupted=true;
     r.context.recoveryCause=terminal?.controlled?'controlled':'orphan';
    }
   }
   if(!r.pid||!running(r.pid)){
    r.pid=undefined;
    stopAgentReport(r.context);
   }
   // The PTY and its control lease died with this process. A pending
   // execution or approval stays unresolved until separately reconciled.
   if(terminal){
    terminal.retryable=false;
    if(!r.pid)terminal.controlled=false;
   }
   const now=Date.now(),next=put(s,r,r.event!,now);
   const notices=taskNotices(prior,next,[]);
   if(prior.context?.sdkExecution?.state==='started'&&!notices.some(n=>n.kind==='tool.uncertain'))
    notices.push({kind:'tool.uncertain'});
   const event=append(s,id,'task.orphaned',{uncertain,replayed:false},now,notices);
   writeFact(s,id,event,r.generation??0,{kind:'recovery',data:{uncertain,replayed:false,status:r.status}});
   saveCheckpoint(s,next,event,'orphaned');
   result.tasks++;
  });
  // Registration may reconcile a receipt and acquire its own write lock.
  if(interrupted)onInterrupted?.(id);
 }
 return result;
}
