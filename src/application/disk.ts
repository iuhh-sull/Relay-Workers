import fs from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {dataRoot,requireCurrentLocation,state} from '../config/paths.js';
import {store,transaction} from '../storage/database.js';
import {recordState} from '../storage/history.js';
import {dir} from '../sessions/events.js';
import {decode} from '../sessions/records.js';
import {running} from '../orchestration/leases.js';
import {computeUsage} from '../orchestration/compute.js';
import type {Scheduled} from '../orchestration/scheduler.js';
import {purgeRecord} from './history.js';

export const pruneSchema=z.strictObject({
 days:z.int().min(1).max(3650).default(14),
 keep_latest:z.int().min(0).max(500).default(10),
 statuses:z.array(z.enum(['closed','cancelled','failed'])).min(1).max(3).default(['closed','cancelled','failed']),
 orphan_assets:z.boolean().default(true),
 apply:z.boolean().default(false)
});

function plainBytes(target:string):number{
 let st:fs.Stats|undefined;
 try{st=fs.lstatSync(target)}catch{return 0}
 if(st.isSymbolicLink())return 0;
 if(st.isFile())return st.size;
 if(!st.isDirectory())return 0;
 let total=0;
 let entries:fs.Dirent[];
 try{entries=fs.readdirSync(target,{withFileTypes:true})}catch{return 0}
 for(const entry of entries){
  if(entry.isSymbolicLink())continue;
  total+=plainBytes(path.join(target,entry.name));
 }
 return total;
}

function activeAssetKeys():Set<string>{
 const keys=new Set<string>();
 const rows=store().db.prepare("SELECT key FROM meta WHERE key GLOB 'asset:ref:*'").all();
 for(const row of rows){
  const parts=String(row.key).split(':');
  const key=parts.at(-1);
  if(key&&/^[a-f0-9]{64}$/.test(key))keys.add(key);
 }
 return keys;
}

function plainAssetsDir(assetsDir:string):boolean{
 try{
  const st=fs.lstatSync(assetsDir);
  if(!st.isDirectory()||st.isSymbolicLink())return false;
  const realRoot=fs.realpathSync.native(dataRoot);
  const realDir=fs.realpathSync.native(assetsDir);
  const expected=path.join(realRoot,'assets-v1');
  return process.platform==='win32'?realDir.toLowerCase()===expected.toLowerCase():realDir===expected;
 }catch{return false}
}

function scanAssets(graceMs=0){
 const assetsDir=path.join(dataRoot,'assets-v1');
 const referenced=activeAssetKeys();
 let assets_bytes=0,assets_count=0,orphan_assets_bytes=0,orphan_assets_count=0,in_flight_parts=0;
 const orphans:Array<{file:string,key:string,bytes:number,mtimeMs:number}>=[];
 if(!plainAssetsDir(assetsDir))return {assets_bytes,assets_count,orphan_assets_bytes,orphan_assets_count,in_flight_parts,orphans};
 const now=Date.now();
 for(const entry of fs.readdirSync(assetsDir,{withFileTypes:true})){
  if(entry.isSymbolicLink())continue;
  const full=path.join(assetsDir,entry.name);
  let st:fs.Stats;
  try{st=fs.lstatSync(full)}catch{continue}
  if(!st.isFile()||st.nlink!==1)continue;
  if(entry.name.endsWith('.part')){in_flight_parts++;continue}
  if(!/^[a-f0-9]{64}\.bin$/.test(entry.name))continue;
  assets_count++;
  assets_bytes+=st.size;
  const key=entry.name.slice(0,64);
  if(!referenced.has(key)){
   orphan_assets_count++;
   orphan_assets_bytes+=st.size;
   if(now-st.mtimeMs>=graceMs)orphans.push({file:full,key,bytes:st.size,mtimeMs:st.mtimeMs});
  }
 }
 return {assets_bytes,assets_count,orphan_assets_bytes,orphan_assets_count,in_flight_parts,orphans};
}

export function diskUsage(){
 requireCurrentLocation();
 const s=store();
 let sqlite_bytes=0;
 for(const name of ['relay.sqlite','relay.sqlite-wal','relay.sqlite-shm','gateway-v2.sqlite','gateway-v2.sqlite-wal','gateway-v2.sqlite-shm','connection-monitor.sqlite','connection-monitor.sqlite-wal','connection-monitor.sqlite-shm']){
  sqlite_bytes+=plainBytes(path.join(dataRoot,name));
 }
 const jobsDir=path.join(dataRoot,'jobs');
 const jobs_bytes=plainBytes(jobsDir);
 const by_status:Record<string,{count:number,bytes:number}>={};
 let jobs_count=0;
 for(const row of s.db.prepare('SELECT * FROM tasks').iterate()){
  const r=decode(s,row);
  const bytes=plainBytes(dir(r.id));
  const bucket=by_status[r.status]??={count:0,bytes:0};
  bucket.count++;
  bucket.bytes+=bytes;
  jobs_count++;
 }
 const assets=scanAssets(0);
 let backups_bytes=0;
 try{
  for(const entry of fs.readdirSync(state,{withFileTypes:true})){
   if(/^(?:runtime-backup-|version-backup-|relay-local-v2-backup-|antigravity-skill-backup-)/.test(entry.name)){
    backups_bytes+=plainBytes(path.join(state,entry.name));
   }
  }
 }catch{}
 let disk_free_bytes:number|null=null,disk_total_bytes:number|null=null;
 try{
  const fsStats=fs.statfsSync(dataRoot,{bigint:true});
  disk_free_bytes=Number(fsStats.bavail*fsStats.bsize);
  disk_total_bytes=Number(fsStats.blocks*fsStats.bsize);
 }catch{}
 return {
  data_root:dataRoot,
  sqlite_bytes,
  jobs_bytes,
  jobs_count,
  assets_bytes:assets.assets_bytes,
  assets_count:assets.assets_count,
  orphan_assets_count:assets.orphan_assets_count,
  orphan_assets_bytes:assets.orphan_assets_bytes,
  backups_bytes,
  total_bytes:sqlite_bytes+jobs_bytes+assets.assets_bytes+backups_bytes,
  disk_free_bytes,
  disk_total_bytes,
  by_status
 };
}

export function pruneStorage(raw:unknown={}){
 requireCurrentLocation();
 const q=pruneSchema.parse(raw??{});
 const now=Date.now();
 const cutoff_ms=now-q.days*86400_000;
 const s=store();
 const allowedStatuses=new Set<string>(q.statuses);

 // Collect every task referenced by a non-terminal task so we never break
 // active dependencies, inheritance chains or handoffs.
 const referencedByLive=new Set<string>();
 let liveTasks=0;
 const matching:Array<{id:string,status:string,updated:string,updatedMs:number,event:number,bundle?:string,bytes:number}>=[];
 const activeCompute=new Set(computeUsage(s).items.map(i=>i.job_id));
 const skipped_jobs:Array<{job_id:string,reason:string}>=[];

 for(const row of s.db.prepare('SELECT * FROM tasks').iterate()){
  const r:Scheduled=decode(s,row);
  const isTerminal=['completed','closed','failed','cancelled'].includes(r.status);
  if(!isTerminal){
   liveTasks++;
   for(const dep of r.schedule?.depends_on??[])referencedByLive.add(dep);
   if(r.from?.id)referencedByLive.add(r.from.id);
   if(r.handoff?.id)referencedByLive.add(r.handoff.id);
   const inherited=r.context?.inheritance?.source_id;
   if(typeof inherited==='string')referencedByLive.add(inherited);
   continue;
  }
  if(!allowedStatuses.has(r.status))continue;
  const updatedMs=typeof r.updated==='number'?r.updated:(Date.parse(String(r.updated??''))||0);
  matching.push({id:r.id,status:r.status,updated:String(r.updated??''),updatedMs,event:r.event??0,bundle:r.job.bundle,bytes:plainBytes(dir(r.id))});
 }

 // Sort newest first; protect archived, referenced, active-lease/compute and trash
 // entries before applying keep_latest so active/archived records never starve main history.
 matching.sort((a,b)=>b.updatedMs-a.updatedMs);
 const candidate_jobs:Array<{job_id:string,status:string,updated:string,bytes:number,bundle?:string}>=[];
 const eligible:typeof matching=[];
 const retainable:typeof matching=[];

 for(const item of matching){
  const {bucket}=recordState(s,item.id);
  if(bucket==='archive'){skipped_jobs.push({job_id:item.id,reason:'archived'});continue}
  if(referencedByLive.has(item.id)){skipped_jobs.push({job_id:item.id,reason:'referenced_by_active_task'});continue}
  if(activeCompute.has(item.id)){skipped_jobs.push({job_id:item.id,reason:'compute_active'});continue}
  const taskRow=s.db.prepare('SELECT * FROM tasks WHERE id=?').get(item.id);
  if(!taskRow)continue;
  const r=decode(s,taskRow);
  if((r.pid&&running(r.pid))||s.db.prepare('SELECT 1 FROM leases WHERE job=?').get(item.id)){
   skipped_jobs.push({job_id:item.id,reason:'lease_or_pid_active'});continue;
  }
  if(s.db.prepare("SELECT 1 FROM deliveries WHERE job=? AND state IN ('claimed','uncertain')").get(item.id)){
   skipped_jobs.push({job_id:item.id,reason:'pending_delivery'});continue;
  }
  if(bucket==='trash'){
   if(item.updatedMs>=cutoff_ms){skipped_jobs.push({job_id:item.id,reason:'within_retention_days'});continue}
   candidate_jobs.push({job_id:item.id,status:item.status,updated:item.updated,bytes:item.bytes,bundle:item.bundle});
   eligible.push(item);
   continue;
  }
  retainable.push(item);
 }
 for(let i=0;i<retainable.length;i++){
  const item=retainable[i];
  if(i<q.keep_latest){skipped_jobs.push({job_id:item.id,reason:'keep_latest'});continue}
  if(item.updatedMs>=cutoff_ms){skipped_jobs.push({job_id:item.id,reason:'within_retention_days'});continue}
  candidate_jobs.push({job_id:item.id,status:item.status,updated:item.updated,bytes:item.bytes,bundle:item.bundle});
  eligible.push(item);
 }

 const pruned_jobs:string[]=[];
 const deferred_jobs:string[]=[];
 let reclaimed_bytes=0;
 if(q.apply){
  for(const item of eligible){
   try{
    const receipt=purgeRecord(item.id,item.event);
    pruned_jobs.push(item.id);
    if(!receipt.cleanup)reclaimed_bytes+=item.bytes;
    else deferred_jobs.push(item.id);
   }catch{
    skipped_jobs.push({job_id:item.id,reason:'purge_guard_blocked'});
   }
  }
 }

 const graceMs=60_000;
 const assets=q.orphan_assets?scanAssets(graceMs):{orphan_assets_count:0,orphan_assets_bytes:0,in_flight_parts:0,orphans:[]};
 let orphan_assets_removed=0;
 let orphan_assets_skipped_reason=q.orphan_assets&&assets.orphans.length>0
  ?(liveTasks>0?'active_tasks_present':assets.in_flight_parts>0?'in_flight_writes_present':undefined)
  :undefined;

 if(q.apply&&q.orphan_assets&&!orphan_assets_skipped_reason&&assets.orphans.length){
  const assetsDir=path.join(dataRoot,'assets-v1');
  transaction(tx=>{
   if(tx.db.prepare("SELECT 1 FROM tasks WHERE phase NOT IN ('completed','closed','failed','cancelled') LIMIT 1").get()){
    orphan_assets_skipped_reason='active_tasks_present';
    return;
   }
   if(!plainAssetsDir(assetsDir))return;
   const checkRef=tx.db.prepare('SELECT 1 FROM meta WHERE key GLOB ? LIMIT 1');
   const nowTx=Date.now();
   for(const orphan of assets.orphans){
    if(checkRef.get('asset:ref:*:'+orphan.key))continue;
    try{
     const st=fs.lstatSync(orphan.file);
     if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||nowTx-st.mtimeMs<graceMs)continue;
     if(!plainAssetsDir(assetsDir))break;
     fs.unlinkSync(orphan.file);
     orphan_assets_removed++;
     reclaimed_bytes+=orphan.bytes;
    }catch{}
   }
  });
 }

 return {
  dry_run:!q.apply,
  cutoff_ms,
  days:q.days,
  keep_latest:q.keep_latest,
  candidate_jobs,
  skipped_jobs,
  pruned_jobs,
  ...(deferred_jobs.length?{deferred_jobs}:{}),
  orphan_assets_candidates:assets.orphans.length,
  orphan_assets_bytes:assets.orphans.reduce((sum,o)=>sum+o.bytes,0),
  orphan_assets_removed,
  ...(orphan_assets_skipped_reason?{orphan_assets_skipped_reason}:{}),
  reclaimed_bytes
 };
}
