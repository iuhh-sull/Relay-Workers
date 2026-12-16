import {legacySite} from '../config/legacy-sites.js';
import {randomUUID} from 'node:crypto';
import {fail} from '../core/errors.js';
import {transaction,store,type Store} from '../storage/database.js';
import {current} from '../sessions/records.js';
import {sharedPool} from '../config/budget.js';
import {providerBudget,resourceLimits} from './resources.js';

export function capacity(provider:string){
 return legacySite(provider)?.seats??2;
}
export function running(pid:number){
 if(!Number.isSafeInteger(pid)||pid<=0)return false;
 try{process.kill(pid,0);return true}catch(error:any){return error.code!=='ESRCH'}
}
type Probe={pid:number,provider:string};

// Called inside the same SQLite write transaction as the reservation.
// A diagnostic request has no job row, but still competes for a network slot.
// Probes ignore dead slots, but leave their task records for the next
// task admission or recovery. A probe never edits a task or its receipts.
export function checkLease(s:Store,provider:string,request?:{
 id:string,releaseDead:(s:Store,id:string,pid:number,ticket:string)=>void
}){
 const {db}=s;
 const sites:string[]=[];
 for(const slot of db.prepare('SELECT job,pid,pool,ticket FROM leases').all()){
  if(!running(Number(slot.pid)))request?.releaseDead(s,String(slot.job),Number(slot.pid),String(slot.ticket));
  else if(slot.job===request?.id)fail('任务正在执行');
  else sites.push(slot.pool==='other'?current(s,String(slot.job)).provider:String(slot.pool));
 }
 for(const row of db.prepare("SELECT key,value FROM meta WHERE key GLOB 'scheduler:probe:*'").all()){
  const key=String(row.key),probe=s.vault.open<Probe>(key,row.value);
  if(running(probe.pid))sites.push(probe.provider);
  else db.prepare('DELETE FROM meta WHERE key=?').run(key);
 }
 const guard=resourceLimits(sites.length);
 const held=sites.filter(site=>site===provider).length;
 const pooled=sharedPool(provider,guard.budget);
 if(guard.blocked.includes('invalid_budget'))fail('调度配置无效，请核对 scheduler.json');
 const {limit}=providerBudget(provider,capacity(provider),guard.budget);
 if(!limit)fail('站点没有可用并发名额，请核对外部占用预留和站点预算');
 if(pooled&&sites.filter(site=>sharedPool(site,guard.budget)).length>=2)fail('其他渠道共享并发已满，请先关闭空闲会话');
 if(held>=limit)fail('该站同时运行上限为 '+limit+' 项，请先关闭空闲会话');
 if(!guard.free)fail('全局调度资源暂不可用，原因 '+guard.blocked.join(', '));
 return pooled?'other':provider;
}
export function leaseProbe(provider:string){
 const key='scheduler:probe:'+randomUUID();
 transaction(s=>{
  checkLease(s,provider);
  s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,{pid:process.pid,provider}));
 });
 return ()=>{store().db.prepare('DELETE FROM meta WHERE key=?').run(key)};
}
