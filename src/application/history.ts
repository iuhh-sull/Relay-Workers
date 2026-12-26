import {legacyChain,legacyKey} from '../permissions/inherited-access.js';
import {comparisonKey,preserveSource,preserveComparisons} from './inheritance.js';
import {computeUsage} from '../orchestration/compute.js';
import {releaseAssets} from '../permissions/asset-store.js';
import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {fail} from '../core/errors.js';
import {plain} from '../config/location.js';
import {requireCurrentLocation} from '../config/paths.js';
import {store,transaction,type Store} from '../storage/database.js';
import {fileRecord,historyVersion,recordState} from '../storage/history.js';
import {dir,head,UUID} from '../sessions/events.js';
import {current,decode} from '../sessions/records.js';
import {terminal} from '../state.js';
import {running} from '../orchestration/leases.js';
import type {Scheduled} from '../orchestration/scheduler.js';
import {decodeMemory} from '../memory/records.js';

const target={job_id:z.string().regex(UUID),record_version:z.int().nonnegative()};
const command=z.discriminatedUnion('op',[
 z.strictObject({...target,op:z.enum(['archive','unarchive','restore'])}),
 z.strictObject({...target,op:z.enum(['delete','purge']),expected_version:z.int().positive(),confirmed:z.literal(true)}),
 z.strictObject({...target,op:z.literal('cleanup'),confirmed:z.literal(true)})
]);

// Only opaque identifiers are needed to evict records cached on older pages.
export function historyDelta(after?:number){
 const s=store(),history_version=historyVersion(s);
 if(after===undefined||after===history_version)return {history_version};
 if(!Number.isSafeInteger(after)||after<0)fail('会话列表版本无效');
 const moves=s.db.prepare('SELECT job AS id,bucket,version FROM desk_history WHERE version>? AND version<=? ORDER BY version LIMIT 501')
  .all(after,history_version);
 return after>history_version||moves.length>500?{history_version,reset_history:true}:{history_version,moves};
}
export function pendingCleanup(){
 return store().db.prepare("SELECT job AS id,version FROM desk_history WHERE bucket='purged' AND cleanup=1 ORDER BY version LIMIT 25").all();
}
function folderFor(id:string){
 const folder=dir(id);
 if(!fs.lstatSync(folder,{throwIfNoEntry:false}))return;
 plain(path.dirname(folder),true);
 plain(folder,true);
 return folder;
}
function ensureStopped(s:Store,id:string,expected:number){
 const {phase}=head(s,id,expected);
 if(computeUsage(s).items.some(i=>i.job_id===id))fail('任务仍在渲染或释放运行环境，请稍后刷新');
 if(!terminal.includes(phase))fail('会话尚未结束，请先保存并结束或取消任务');
 const r=current(s,id);
 if((r.pid&&running(r.pid))||s.db.prepare('SELECT 1 FROM leases WHERE job=?').get(id))
  fail('助手正在释放运行环境，请稍后刷新会话');
 if(s.db.prepare("SELECT 1 FROM deliveries WHERE job=? AND state IN ('claimed','uncertain')").get(id))
  fail('仍有投递待核对，请先确认队首消息的结果');
}
function erase(s:Store,id:string){
 const {db}=s;
 // Only decisions outlive a purged source, never backups or journal heads.
 // Grandchildren can still refer to an already purged intermediate task.
 const lineage=(r:Scheduled)=>legacyChain(s,r).lineage;
 // Pin old direct descendants before deleting the only record of a delivery.
 for(const row of db.prepare('SELECT * FROM tasks WHERE id<>?').iterate(id))
  preserveSource(s,decode(s,row),id);
 const held=(job:string)=>'merge-undo:'+job+':held:*';
 preserveComparisons(s,id);
 const exists=db.prepare('SELECT 1 FROM meta WHERE key GLOB ? OR key=? LIMIT 1');
 const orphaned=new Set([id,...lineage(current(s,id))].filter(job=>UUID.test(job)&&exists.get(held(job),comparisonKey(job))));
 // Do not break an admitted dependency, a queued approval or an active handoff.
 for(const row of db.prepare("SELECT * FROM tasks WHERE phase NOT IN ('completed','closed','failed','cancelled')").iterate()){
  const other:Scheduled=decode(s,row);
  if(other.schedule?.depends_on.includes(id)||other.from?.id===id||other.handoff?.id===id)
   fail('仍有未结束的任务依赖这条记录，请先处理关联会话 '+other.id);
 }
 const folder=folderFor(id);
 // Memory keys can include the assistant and project as well as the task.
 // Only remove memories explicitly bound to this exact task, never shared scopes.
 const memories:string[]=[];
 for(const row of db.prepare('SELECT * FROM memories').iterate()){
  if(decodeMemory(s,String(row.scope),row).job_id===id)memories.push(String(row.id));
 }
 const remove=db.prepare('DELETE FROM memories WHERE id=?');
 for(const key of memories)remove.run(key);
 db.exec(`INSERT OR REPLACE INTO meta(key,value) SELECT 'events:floor',max(
  coalesce((SELECT max(rowid) FROM events),0),
  coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key='events:floor'),0))`);
 for(const table of ['facts','deliveries','messages','checkpoints','screens','outbox','events'])
  db.prepare('DELETE FROM '+table+' WHERE job=?').run(id);
 db.prepare('DELETE FROM operations WHERE scope IN (?,?,?)').run(id,'desk:tools:'+id,'desk:command:'+id);
 db.prepare('DELETE FROM meta WHERE key IN (?,?,?,?,?,?)').run('workspace:skips:'+id,'process:pending:'+id,'workspace:sync:'+id,'auto:message:'+id,
  'upgrade:send:'+id,'upgrade:draft:'+id);
 db.prepare('DELETE FROM meta WHERE key IN (?,?,?)').run('message:recent:'+id,'auto:recover:'+id,'recovery:review:'+id);
 db.prepare('DELETE FROM meta WHERE key GLOB ?').run('tool-outcome:'+id+':*');
 db.prepare('DELETE FROM meta WHERE key GLOB ?').run('workspace:sync:'+id+':*');
 db.prepare('DELETE FROM meta WHERE key IN (?,?,?,?) OR key GLOB ? OR key GLOB ? OR key GLOB ?')
  .run('preview:'+id,'transfer:link:'+id,'transfer:preview:'+id,'tool-index:'+id,
   'review:'+id+':*','peer-review:'+id+':*','next-stage:'+id+':*');
 db.prepare('DELETE FROM meta WHERE key IN (?,?,?,?,?)').run('auto:recover:'+id,'collection:'+id,'persistent:'+id,'staging:'+id,'persistent:active:'+id);
 db.prepare('DELETE FROM meta WHERE key GLOB ? AND key NOT GLOB ?').run('merge-undo:'+id+':*',held(id));
 db.prepare('DELETE FROM meta WHERE key IN (?,?)').run('render:'+id,'sample:'+id);
 db.prepare('DELETE FROM meta WHERE key=?').run(legacyKey(id));
 db.prepare('DELETE FROM tasks WHERE id=?').run(id);
 if(orphaned.size){
  for(const row of db.prepare('SELECT * FROM tasks').iterate()){
   orphaned.delete(String(row.id));
   for(const source of lineage(decode(s,row)))orphaned.delete(source);
   if(!orphaned.size)break;
  }
  for(const source of orphaned)db.prepare('DELETE FROM meta WHERE key GLOB ? OR key=?').run(held(source),comparisonKey(source));
 }
 const hasRefs=!!db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1').get('asset:ref:'+id+':*');
 return fileRecord(s,id,'purged',!!folder||hasRefs);
}

// Erase files only after the transaction commits. A locked directory or an
// interrupted cleanup leaves a retryable receipt, never a resurrected task.
function finishErase(receipt:ReturnType<typeof fileRecord>){
 if(!receipt.cleanup)return receipt;
 try{
  requireCurrentLocation();
  const folder=folderFor(receipt.job_id);
  if(folder)fs.rmSync(folder,{recursive:true});
  transaction(s=>{
   releaseAssets(s,receipt.job_id);
   s.db.prepare("UPDATE desk_history SET cleanup=0 WHERE job=? AND bucket='purged' AND version=?")
    .run(receipt.job_id,receipt.record_version);
  });
  return {...receipt,cleanup:false};
 }catch{return receipt}
}

export function purgeRecord(id:string,expected:number){
 const result=transaction(s=>{
  const {bucket}=recordState(s,id);
  if(bucket==='archive')fail('已归档会话受保护，不会自动清理');
  ensureStopped(s,id,expected);
  return erase(s,id);
 });
 return finishErase(result);
}

export function localHistory(input:unknown){
 const q=command.parse(input),id=q.job_id;
 const result=transaction(s=>{
  const {bucket,record_version}=recordState(s,id);
  if(record_version!==q.record_version)fail('会话所在列表已变化，请刷新后重新选择');
  if(q.op==='cleanup'){
   if(bucket!=='purged'||!s.db.prepare('SELECT 1 FROM desk_history WHERE job=? AND cleanup=1').get(id))
    fail('没有待清理的会话副本');
   return {job_id:id,bucket,record_version,cleanup:true};
  }
  head(s,id);
  if(q.op==='archive'&&bucket==='main')return fileRecord(s,id,'archive');
  if(q.op==='unarchive'&&bucket==='archive'||q.op==='restore'&&bucket==='trash')return fileRecord(s,id,'main');
  if(q.op==='delete'&&(bucket==='main'||bucket==='archive')){
   ensureStopped(s,id,q.expected_version);
   return fileRecord(s,id,'trash');
  }
  if(q.op==='purge'&&bucket==='trash'){
   ensureStopped(s,id,q.expected_version);
   return erase(s,id);
  }
  fail('当前列表不支持这项操作，请重新核对会话');
 });
 return {ok:true,...finishErase(result)};
}
