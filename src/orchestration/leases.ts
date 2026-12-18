import {legacySite} from '../config/legacy-sites.js';
import {randomUUID} from 'node:crypto';
import {fail,WorkerError} from '../core/errors.js';
import {transaction,store,type Store} from '../storage/database.js';
import {current,decode} from '../sessions/records.js';
import {sharedPool} from '../config/budget.js';
import {providerBudget,resourceLimits} from './resources.js';

export function capacity(provider:string){
 return legacySite(provider)?.seats??2;
}
export function running(pid:number){
 if(!Number.isSafeInteger(pid)||pid<=0)return false;
 try{process.kill(pid,0);return true}catch(error:any){return error.code!=='ESRCH'}
}
type Probe={pid:number,provider:string,job?:string};
type ReleaseDead=(s:Store,id:string,pid:number,ticket:string)=>void;
const turnKey=(id:string)=>'scheduler:turn:'+id;

// A lease owns the PTY until it shuts down. Only active turns consume capacity.
// A short reservation covers startup, re-entry and auxiliary requests that
// retain the last answer. Its ticket cannot survive a change of PTY owner.
export function reserveTurn(s:Store,id:string,ticket:string){
 s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(turnKey(id),ticket);
}
export function clearTurn(s:Store,id:string,ticket?:string){
 if(ticket===undefined)s.db.prepare('DELETE FROM meta WHERE key=?').run(turnKey(id));
 else s.db.prepare('DELETE FROM meta WHERE key=? AND value=?').run(turnKey(id),ticket);
}
export function activeJobs(s:Store,releaseDead?:ReleaseDead){
 const rows=s.db.prepare(`SELECT t.*,l.pid AS owner,l.ticket,m.value AS turn FROM tasks t
  LEFT JOIN leases l ON l.job=t.id LEFT JOIN meta m ON m.key='scheduler:turn:'||t.id
  WHERE t.id IN (SELECT id FROM tasks WHERE phase='running' UNION SELECT job FROM leases)
  ORDER BY t.id`).all();
 return rows.flatMap(row=>{
  if(row.owner!==null){
   if(!running(Number(row.owner))){
    releaseDead?.(s,String(row.id),Number(row.owner),String(row.ticket));
    return [];
   }
   if(row.phase!=='running'&&row.turn!==row.ticket)return [];
  }
  const r=decode(s,row);
  return row.owner===null&&r.pid&&!running(r.pid)?[]:[r];
 });
}
export function activeProbes(s:Store,cleanup=false){
 const probes:Probe[]=[];
 for(const row of s.db.prepare("SELECT key,value FROM meta WHERE key GLOB 'scheduler:probe:*' ORDER BY key").all()){
  const key=String(row.key),probe=s.vault.open<Probe>(key,row.value);
  if(running(probe.pid))probes.push(probe);
  else if(cleanup)s.db.prepare('DELETE FROM meta WHERE key=?').run(key);
 }
 return probes;
}
export class CapacityBusy extends WorkerError{}

// Called under the SQLite writer lock. The requesting job's existing turn
// is excluded during an SDK startup or an atomic transfer to another site.
export function checkLease(s:Store,provider:string,request?:{id:string,releaseDead?:ReleaseDead}){
 const sites=activeJobs(s,request?.releaseDead).filter(r=>r.id!==request?.id).map(r=>r.provider);
 if(request?.releaseDead&&s.db.prepare('SELECT job FROM leases WHERE job=?').get(request.id))fail('任务正在执行');
 sites.push(...activeProbes(s,true).map(p=>p.provider));
 const guard=resourceLimits(sites.length);
 const held=sites.filter(site=>site===provider).length;
 const pooled=sharedPool(provider,guard.budget);
 if(guard.blocked.includes('invalid_budget'))fail('调度配置无效，请核对 scheduler.json');
 const {limit}=providerBudget(provider,capacity(provider),guard.budget);
 if(!limit)throw new CapacityBusy('站点没有可用并发名额，请核对外部占用预留和站点预算');
 if(pooled&&sites.filter(site=>sharedPool(site,guard.budget)).length>=2)throw new CapacityBusy('其他渠道共享并发已满，请等待运行中的任务答复');
 if(held>=limit)throw new CapacityBusy('该站同时运行上限为 '+limit+' 项，请等待运行中的任务答复');
 if(!guard.free)throw new CapacityBusy('全局调度资源暂不可用，原因 '+guard.blocked.join(', '));
 return pooled?'other':provider;
}

// A live, dormant terminal still owns its PTY. Reclaim capacity atomically
// before handing a follow-up, retry, title or native compact to the provider.
export function tryTurn(id:string){
 try{
  return transaction(s=>{
   const r=current(s,id);
   const lease=s.db.prepare('SELECT ticket FROM leases WHERE job=? AND pid=?').get(id,process.pid);
   if(!lease||r.pid!==process.pid||!['answered','interrupted','paused'].includes(r.status))
    fail('终端状态已变化，请重新核对');
   if(s.db.prepare('SELECT 1 FROM meta WHERE key=? AND value=?').get(turnKey(id),lease.ticket))return;
   checkLease(s,r.provider,{id});
   const ticket=String(lease.ticket);
   reserveTurn(s,id,ticket);
   let released=false;
   return ()=>{
    if(released)return;
    transaction(db=>clearTurn(db,id,ticket));
    released=true;
   };
  });
 }catch(error){
  if(error instanceof CapacityBusy)return;
  throw error;
 }
}
export function leaseProbe(provider:string,job?:string){
 const key='scheduler:probe:'+randomUUID();
 transaction(s=>{
  checkLease(s,provider);
  s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,{pid:process.pid,provider,...(job?{job}:{})}));
 });
 return ()=>{store().db.prepare('DELETE FROM meta WHERE key=?').run(key)};
}
