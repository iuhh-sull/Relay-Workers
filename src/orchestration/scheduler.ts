import {equalContent} from '../permissions/file-content.js';
import {instructionIssue,destinationIssue,projectAccess} from '../permissions/active.js';
import {enforceCeiling,scopeConflict} from '../permissions/assistant.js';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {config,fail,inputs,validate,type Job} from '../policy.js';
import {capacity,create,dir,persist,read,snapshot,status,type RecordJob} from '../state.js';
import {once,store,transaction} from '../storage/database.js';
import {append,cancelled,head,mutate} from '../sessions/events.js';
import {put} from '../sessions/records.js';
import {budgetMatches,providerBudget,resourceLimits,type Budget,type Sampler} from './resources.js';
import {activeJobs,activeProbes} from './leases.js';
import {inspect,type WindowInspection} from '../transport/window.js';
import {sharedPool} from '../config/budget.js';
import {metric,route} from '../gateway.js';

import type {Plan} from './plan.js';
import {prerequisites,changedRequirement,approvalBasis} from './dependencies.js';
export type {Plan} from './plan.js';
export type Scheduled=RecordJob & {schedule?:Plan & {input_bytes:number,admitted_at?:number}};
export type Candidate=Plan & {id:string,provider:string,created:number,tokens:number,bytes:number};
export type Limits={slots:number,byProvider:Record<string,number>,byGroup:Map<string,number>,
 perGroup:number,bytes:number,tokens:number,environmentReady:boolean,
 recent?:string[],sharedSlots?:number,sharedProviders?:Set<string>};

const usesSharedPool=(limits:Limits,id:string)=>limits.sharedProviders?.has(id)??sharedPool(id,{});

// Age one priority level per minute. Alternate groups at equal rank.
export function select(candidates:Candidate[],limits:Limits,now:number){
 const group=new Map(limits.byGroup), provider={...limits.byProvider};
 let {slots,bytes,tokens,sharedSlots=Infinity}=limits;
 const recent=new Map((limits.recent??[]).map((name,i)=>[name,i]));
 let sequence=recent.size;
 const last=(c:Candidate)=>recent.get(c.group)??-1;
 const score=(c:Candidate)=>c.priority+Math.floor(Math.max(0,now-c.created)/60000);
 const pending=candidates.filter(c=>c.deadline===undefined||c.deadline>now);
 const result:Candidate[]=[];
 while(slots>0&&pending.length&&limits.environmentReady){
  const used=(c:Candidate)=>group.get(c.group)??0;
  pending.sort((a,b)=>score(b)-score(a)||used(a)-used(b)||last(a)-last(b)||a.created-b.created||a.id.localeCompare(b.id));
  const index=pending.findIndex(c=>provider[c.provider]>0&&used(c)<limits.perGroup&&
   (!usesSharedPool(limits,c.provider)||sharedSlots>0)&&
   c.bytes<=bytes&&(tokens===Infinity||c.tokens>0&&c.tokens<=tokens));
  if(index<0)break;
  const [next]=pending.splice(index,1);
  group.set(next.group,used(next)+1);recent.set(next.group,sequence++);
  if(usesSharedPool(limits,next.provider))sharedSlots--;
  provider[next.provider]--;bytes-=next.bytes;tokens-=next.tokens;slots--;
  result.push(next);
 }
 return result;
}

export function scheduleJob(job:Job,plan:Plan,operation:string,expected:number){
 if(expected!==0)fail('新任务预期版本应为 0');
 validate(job);
 const provider=route(job)[0],cfg=config.providers[provider];
 if(cfg.backend!=='codex'||job.fallback)fail('待确认队列只支持固定交互站点，SDK 使用 worker_spawn');
 for(const id of plan.depends_on)read(id);
 const fixed={...job,provider,approved_providers:[provider]};
 enforceCeiling(job,provider);
 const id=transaction(s=>once(s,'schedule',operation,[job,plan],()=>randomUUID()));
 // A crash between creation and metadata leaves a non-runnable queued record.
 // The same operation can attach the original plan, never another task.
 const existing=store().db.prepare('SELECT id FROM tasks WHERE id=?').get(id);
 let r:Scheduled;
 if(existing)r=read(id);
 else{
  try{r=create(id,fixed,provider,inputs(fixed),undefined,'queued')}
  catch(e){
   // A simultaneous retry may have finished creating this exact reservation.
   if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;
   if(!store().db.prepare('SELECT id FROM tasks WHERE id=?').get(id))
    fail('任务创建中或尚未完成，请按原编号核对');
   r=read(id);
  }
 }
 if(!r.schedule&&r.status==='queued'){
  const input_bytes=[...snapshot(r,{lazy:true}).values()].reduce((n,b)=>n+b.length,0);
  r.schedule={...plan,input_bytes};
  try{persist(r,r.event)}
  catch(e){
   const latest:Scheduled=read(id);
   if(!latest.schedule)throw e;
   r=latest;
  }
 }
 return {...status(r),version:r.event,schedule:r.schedule};
}

export function paused(id:string){return fs.existsSync(path.join(dir(id),'pause'))}
const queued=()=>store().db.prepare("SELECT id FROM tasks WHERE phase='queued' ORDER BY rowid").all();
// Compare the occupied slots again under the SQLite writer lock. Separate desk
// and MCP processes must not both admit a task based on the same last slot.
export function providerOccupancy(active=activeJobs(store()),probes=activeProbes(store())){
 const occupancy=new Map<string,string[]>();
 for(const {id,provider} of active){
  const ids=occupancy.get(provider);
  if(ids)ids.push(id);
  else occupancy.set(provider,[id]);
 }
 for(const {provider,job} of probes)if(job){
  const ids=occupancy.get(provider);
  if(ids)ids.push(job);
  else occupancy.set(provider,[job]);
 }
 return occupancy;
}
export function providerOccupiedJobs(provider:string){
 return [...new Set(providerOccupancy().get(provider))];
}
const occupancyKey=(jobs:RecordJob[])=>jobs.map(r=>r.id+':'+r.provider).join();
const historyKey='scheduler:recent';
function recentGroups(){
 const s=store(),row=s.db.prepare('SELECT value FROM meta WHERE key=?').get(historyKey);
 return row?s.vault.open<string[]>(historyKey,row.value):[];
}

type Resources=Partial<Omit<Limits,'byGroup'|'recent'|'sharedProviders'>> & {budget?:Budget,sample?:Sampler};
type Demand={provider:string,bytes:number,tokens:number};
type Hold={pid:number,tasks:readonly Demand[]};
// Direct creators cannot hold SQLite's writer lock while creating a snapshot.
// Each batch therefore owns a short-lived reservation shared with the dispatcher.
function reservations(){
 const s=store(),keys:string[]=[],stale:string[]=[],tasks:Demand[]=[];
 for(const row of s.db.prepare("SELECT key,value FROM meta WHERE key GLOB 'scheduler:hold:*' ORDER BY key").all()){
  const key=String(row.key),hold=s.vault.open<Hold>(key,row.value);
  if(!Number.isSafeInteger(hold.pid)||hold.pid<1)fail('调度预留状态异常');
  try{process.kill(hold.pid,0)}catch(e){
   if((e as NodeJS.ErrnoException).code==='ESRCH'){stale.push(key);continue}
  }
  keys.push(key);tasks.push(...hold.tasks);
 }
 return {keys,stale,tasks};
}
function capacitySnapshot(resources:Resources){
 const holds=reservations(),active:Scheduled[]=activeJobs(store()),probes=activeProbes(store());
 const count=active.length+holds.tasks.length+probes.length;
 const guard=resourceLimits(count,resources.sample,resources.budget);
 const {budget}=guard;
 const occupiedByProvider=providerOccupancy(active,probes);
 const limits:Limits={recent:recentGroups(),sharedProviders:new Set(Object.keys(config.providers).filter(id=>sharedPool(id,budget))),sharedSlots:Math.min(2,resources.sharedSlots??2),
  slots:Math.min(guard.free,(resources.slots??budget.slots)-count),byProvider:{},byGroup:new Map(),
  perGroup:Math.min(budget.perGroup??budget.slots,resources.perGroup??budget.slots),
  bytes:Math.min(budget.bytes??Infinity,resources.bytes??Infinity),
  tokens:Math.min(budget.tokens??Infinity,resources.tokens??Infinity),environmentReady:resources.environmentReady??true};
 const providers:Record<string,ReturnType<typeof providerBudget>>={};
 for(const id of Object.keys(config.providers)){
  const policy=providerBudget(id,capacity(id),guard.blocked.includes('invalid_budget')?null:budget,occupiedByProvider.get(id)??[]);
  const limit=Math.min(policy.limit,resources.byProvider?.[id]??Infinity);
  providers[id]={...policy,limit};
  limits.byProvider[id]=limit;
 }
 for(const t of holds.tasks){
  limits.byProvider[t.provider]--;
  if(usesSharedPool(limits,t.provider))limits.sharedSlots=limits.sharedSlots!-1;
  if(Number.isFinite(limits.tokens))limits.tokens-=t.tokens||Infinity;
  if(Number.isFinite(limits.bytes))limits.bytes-=t.bytes;
 }
 for(const {provider} of probes){
  limits.byProvider[provider]--;
  if(usesSharedPool(limits,provider))limits.sharedSlots=limits.sharedSlots!-1;
 }
 for(const r of active){
  limits.byProvider[r.provider]--;
  if(usesSharedPool(limits,r.provider))limits.sharedSlots=limits.sharedSlots!-1;
  if(Number.isFinite(limits.tokens))limits.tokens-=(r.job.token_reservation??r.job.token_budget)||Infinity;
  if(Number.isFinite(limits.bytes))limits.bytes-=r.schedule?.input_bytes??
   [...snapshot(r,{lazy:true}).values()].reduce((n,b)=>n+b.length,0);
  if(r.schedule){
   const g=r.schedule.group;
   limits.byGroup.set(g,(limits.byGroup.get(g)??0)+1);
  }
 }
 const windows=new Map<string,WindowInspection>();
 const rolling=(id:string,now:number)=>{
  const policy=budget.sites?.[id];
  if(!policy?.requests&&!policy?.tokens)return;
  if(!windows.has(id))windows.set(id,inspect(id,policy,now));
  return windows.get(id)!;
 };
 return {active,probes,limits,guard,holds,providers,configured:resources.budget,rolling};
}
type Snapshot=ReturnType<typeof capacitySnapshot>;
function sameOccupancy(snap:Snapshot){
 return occupancyKey(activeJobs(store()))===occupancyKey(snap.active)&&
  JSON.stringify(activeProbes(store()))===JSON.stringify(snap.probes)&&reservations().keys.join()===snap.holds.keys.join()&&
  budgetMatches(snap.guard.budget,snap.configured);
}
function dependenciesForRead(){
 const records=new Map<string,RecordJob>();
 return (id:string)=>{
  if(!records.has(id))records.set(id,read(id));
  return records.get(id)!;
 };
}
function reasons(r:Scheduled,now:number,snap:Snapshot,dependency:ReturnType<typeof dependenciesForRead>){
 if(r.status!=='queued')return [];
 const p=r.schedule;
 if(!p)return ['incomplete'];
 if(p.deadline!==undefined&&p.deadline<=now)return ['deadline'];
 const blocked:string[]=[];
 if(paused(r.id))blocked.push('paused');
 const restricted=destinationIssue(r);
 if(restricted)blocked.push(restricted);
 if(scopeConflict(r.job,r.provider))blocked.push('assistant_scope');
 if(instructionIssue(r))blocked.push('project_instructions');
 const cfg=config.providers[r.provider],{limits,guard}=snap;
 if(!cfg||cfg.backend!==r.backend)blocked.push('provider_unavailable');
 else{
  const channel=metric(r.provider);
  if(channel.cooldown>now)blocked.push('cooldown');
  if(channel.remaining===0)blocked.push('provider_limit');
  for(const reason of snap.rolling(r.provider,now)?.reasons??[])blocked.push('window_'+reason);
 }
 const deps=prerequisites(p,dependency);
 if(deps.some(d=>d.reason==='dependency_failed'))return ['dependency_failed'];
 for(const d of deps)if(d.reason&&!blocked.includes(d.reason))blocked.push(d.reason);
 if(!limits.environmentReady)blocked.push('environment');
 blocked.push(...guard.blocked);
 if(limits.slots<=0&&!guard.blocked.length)blocked.push('global_slots');
 if(limits.byProvider[r.provider]<=0)blocked.push('provider_slots');
 if(usesSharedPool(limits,r.provider)&&limits.sharedSlots!<=0)blocked.push('shared_slots');
 if((limits.byGroup.get(p.group)??0)>=limits.perGroup)blocked.push('group_slots');
 if(p.input_bytes>limits.bytes)blocked.push('input_bytes');
 if(limits.tokens!==Infinity&&(!(r.job.token_reservation??r.job.token_budget)||(r.job.token_reservation??r.job.token_budget)>limits.tokens))blocked.push('tokens');
 return blocked;
}
export function pendingJobs(now=Date.now(),resources:Resources={}){
 const rows=queued();
 if(!rows.length)return [];
 const snap=capacitySnapshot(resources),dependency=dependenciesForRead();
 return rows.map(({id})=>{
  const r:Scheduled=read(String(id));
  return {job_id:r.id,version:r.event,provider:r.provider,status:r.status,paused:paused(r.id),schedule:r.schedule,
   wait_reasons:reasons(r,now,snap,dependency),queue_wait_ms:queueWait(r,now),
   next_window_at:snap.rolling(r.provider,now)?.nextAt??null};
 });
}
export function queueWait(r:Scheduled,now=Date.now()){
 const end=r.schedule?.admitted_at??(r.status==='queued'?now:undefined);
 return end===undefined?null:Math.max(0,end-Date.parse(r.created));
}
export function siteCapacity(budget?:Budget){
 const {limits,providers}=capacitySnapshot({budget});
 return Object.fromEntries(Object.entries(limits.byProvider).map(([id,left])=>[id,{
  budget:providers[id],available:Math.max(0,Math.min(left,limits.slots,usesSharedPool(limits,id)?limits.sharedSlots??2:Infinity))
 }]));
}
export function scheduling(r:Scheduled,now=Date.now(),resources:Resources={}){
 const snap=capacitySnapshot(resources);
 const pool=usesSharedPool(snap.limits,r.provider)?snap.limits.sharedSlots??2:Infinity;
 return {resources:snap.guard,provider_budget:snap.providers[r.provider]??null,rolling:snap.rolling(r.provider,now),
  provider_slots:Math.max(0,Math.min(pool,snap.limits.byProvider[r.provider]??0)),
  queue_wait_ms:queueWait(r,now),wait_reasons:reasons(r,now,snap,dependenciesForRead())};
}
// An obsolete approval must return to the queue when its prerequisite changes.
// Never interrupt a terminal that has begun taking ownership.
function requeueChanged(){
 const s=store();
 for(const row of s.db.prepare("SELECT id FROM tasks WHERE phase='awaiting_confirmation'").all()){
  const id=String(row.id),r:Scheduled=read(id);
  if(!changedRequirement(r))continue;
  mutate(id,db=>{
   if(head(db,id).seq!==r.event||cancelled(id)||
      db.db.prepare('SELECT 1 FROM leases WHERE job=?').get(id)||!changedRequirement(r))return;
   const now=Date.now();
   const {admitted_at,...schedule}=r.schedule!;
   const {approvalBasis,...context}=r.context??{};
   put(db,{...r,context,schedule,status:'queued',revision:r.revision+1,error:undefined} as Scheduled,r.event!,now);
   append(db,id,'schedule.requeued',{reason:'dependency_changed'},now);
  });
 }
}

// Only promote eligible jobs to manual confirmation. Runtime lease is the final concurrency gate.
export function dispatch(now=Date.now(),resources:Resources={}){
 requeueChanged();
 const waiting=queued();
 if(!waiting.length)return [];
 const snap=capacitySnapshot(resources),{limits}=snap;
 const candidates:Candidate[]=[];
 const dependency=dependenciesForRead(),records=new Map<string,Scheduled>();
 for(const {id} of waiting){
  const r:Scheduled=read(String(id)),p=r.schedule;
  if(!p||r.status!=='queued')continue;
  const [cause]=reasons(r,now,snap,dependency);
  if(cause){
   if(cause==='deadline'||cause==='dependency_failed'){
    r.status='failed';r.error=cause==='deadline'?'排队已超过截止时间':'依赖任务未完成';persist(r,r.event);
   }
   continue;
  }
  records.set(r.id,r);
  candidates.push({...p,id:r.id,provider:r.provider,created:Date.parse(r.created),tokens:(r.job.token_reservation??r.job.token_budget),bytes:p.input_bytes});
 }
 const promoted:string[]=[];
 for(const c of select(candidates,limits,now)){
  const r=records.get(c.id)!;
  try{
   validate(r.job);
   const files=snapshot(r);
   if(r.job.bundle&&!projectAccess(r).notice){
    const current=inputs(r.job);
    if(current.size!==files.size||[...files].some(([k,v])=>!equalContent(current.get(k),v)))fail('输入已变化');
   }
  }catch{
   r.status='failed';r.error='排队材料或授权发生变化，需重新核对';persist(r,r.event);continue;
  }
  const promotedNow=mutate(r.id,s=>{
   const current=head(s,r.id);
   if(current.phase!=='queued'||current.seq!==r.event||paused(r.id)||cancelled(r.id)||
      !sameOccupancy(snap)||destinationIssue(r)||scopeConflict(r.job,r.provider)||instructionIssue(r))return false;
   for(const id of c.depends_on){
    if(cancelled(id)||head(s,id).seq!==dependency(id).event)return false;
   }
   const nowMs=Date.now();
   const next:Scheduled={...r,status:'awaiting_confirmation',revision:r.revision+1,
    schedule:{...r.schedule!,admitted_at:nowMs}};
   if(c.requirement){
    const deps=prerequisites(c,dependency);
    if(!deps.length||deps.some(d=>d.reason))return false;
    next.context={...r.context,approvalBasis:approvalBasis(deps)};
   }
   put(s,next,current.seq,nowMs);
   append(s,r.id,'task.updated',{scheduled:true,requested:r.job.effort,turns:r.meter.turns},nowMs);
   const history=[...recentGroups().filter(g=>g!==c.group),c.group].slice(-1024);
   s.db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)')
    .run(historyKey,s.vault.seal(historyKey,history));
   return true;
  });
  if(promotedNow)promoted.push(r.id);
 }
 return promoted;
}

// Preflight for direct submissions. This does not create a task or replace
// the database lease held by the running client.
export function assertAdmission(tasks:readonly Demand[],resources:Resources={}){
 if(!tasks.length)return;
 checkDemand(tasks,capacitySnapshot(resources));
}
function checkDemand(tasks:readonly Demand[],{limits,guard}:Snapshot){
 if(guard.blocked.length)fail('调度资源暂不可用，原因 '+guard.blocked.join(', '));
 if(!limits.environmentReady||tasks.length>limits.slots)fail('全局环境不足，请排队');
 let shared=limits.sharedSlots??Infinity;
 for(const {provider,bytes,tokens} of tasks){
  if(!Object.hasOwn(limits.byProvider,provider)||limits.byProvider[provider]--<=0||
     usesSharedPool(limits,provider)&&shared--<=0)fail('站点并发不足，请排队');
  if(!Number.isSafeInteger(bytes)||bytes<0||!Number.isSafeInteger(tokens)||tokens<0)
   fail('输入大小或令牌预算无效');
  if(bytes>limits.bytes)fail('将超过输入字节预算');
  if(limits.tokens!==Infinity&&(!tokens||tokens>limits.tokens))fail('任务令牌预算未指定或超限');
  limits.bytes-=bytes;limits.tokens-=tokens;
 }
}

// The callback must register every task synchronously. Window opening and
// other asynchronous work belongs outside this block.
export function withAdmission<T>(tasks:readonly Demand[],create:()=>T,resources:Resources={}):T{
 if(!tasks.length)return create();
 const key='scheduler:hold:'+randomUUID();
 // Only retry the preflight. No task, lease or hold exists until the
 // current occupancy and the budgets match inside the writer transaction.
 for(let attempt=0;;attempt++){
  const snap=capacitySnapshot(resources);
  checkDemand(tasks,snap);
  if(transaction(s=>{
   if(!sameOccupancy(snap))return false;
   for(const stale of snap.holds.stale)s.db.prepare('DELETE FROM meta WHERE key=?').run(stale);
   s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,{pid:process.pid,tasks}));
   return true;
  }))break;
  if(attempt>=1)fail('调度占位已变化，请刷新后重试或排队');
 }
 try{return create()}
 finally{transaction(s=>{s.db.prepare('DELETE FROM meta WHERE key=?').run(key)})}
}
