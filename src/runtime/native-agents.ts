import type {AgentReport,Agents} from '../../shared/compute.js';
import type {RecordJob} from '../state.js';
import {fail} from '../core/errors.js';
import {leaseProbe,CapacityBusy} from '../orchestration/leases.js';
import type {Request} from './execution.js';
import {Frames} from './frames.js';

type Agent=AgentReport['threads'][number]&{input:number,cached:number,output:number};
export type Exchange={
 req:Request,auxiliary:boolean,compact?:boolean,frames:Frames,network?:AbortController,
 error?:unknown,committed?:boolean,waiting?:boolean,settled?:boolean,redirected?:boolean,logicalRequest?:object,
 owner?:string,agent?:Agent,task?:Promise<void>
};
const validId=(x:unknown)=>typeof x==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(x);
const validExchange=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{32}$/.test(x);

// There is still only one PTY, one single-writer job, and one approval channel.
// The CLI owns the thread tree. This object checks its metadata and multiplexes
// the independent Responses streams onto the existing poll RPC.
export class NativeAgents{
 readonly launch;
 readonly report:AgentReport={active:0,queued:0,peak:0,threads:[]};
 readonly children=new Map<string,Exchange>();
 private byThread=new Map<string,Agent>();
 private session?:string;
 private running=new Set<Exchange>();
 private waiting=new Set<Exchange>();
 private leases:Array<()=>void>=[];
 private capacity:Record<string,number>={};
 private nextLease=0;
 private reported='';
 constructor(private limits:Agents,private r:RecordJob,private acquire=leaseProbe){
  this.launch={...limits,enabled:true};
  (r.context??={}).agents=this.report;
 }
 get busy(){
  return !!this.children.size||this.report.threads.some(a=>a.status==='queued'||a.status==='running');
 }
 changed(){
  const snapshot=JSON.stringify(this.report);
  if(this.reported===snapshot)return false;
  this.reported=snapshot;
  return true;
 }
 reset(root:Request){
  if(this.busy||this.running.size)fail('子任务尚未完成，暂不能切换终端');
  this.byThread.clear();this.session=undefined;this.capacity={};
  this.report.threads=[];
  if(this.identify(root,false))fail('新终端需要父任务');
 }
 identify(req:Request,auxiliary:boolean){
  if(!validExchange(req.exchange_id)||this.children.has(req.exchange_id))fail('无效的并发请求编号');
  if(auxiliary)return;
  let data;
  try{data=JSON.parse(req.headers?.['x-codex-turn-metadata'])}catch{fail('当前 CLI 未提供分工线程信息，请检查工具镜像')}
  const {thread_id:id,session_id:session,agent_name:name,parent_thread_id:parent}=data??{};
  if(!validId(id)||!validId(session)||this.session&&session!==this.session)
   fail('子任务会话与当前终端不符');
  if(id===session&&name==='/root'&&!parent){
   this.session=session;
   return;
  }
  const prefix=parent===this.session?'/root':this.byThread.get(parent)?.name;
  if(!this.session||id===session||!validId(parent)||!prefix||typeof name!=='string'||
    data.thread_source!=='subagent'||!name.startsWith(prefix+'/')||
    !/^[a-z0-9_]{1,64}$/.test(name.slice(prefix.length+1))||this.depth(name)>this.limits.max_depth)
   fail('子代理来源或递归深度不在授权范围');
  let agent=this.byThread.get(id);
  if(!agent){
   if(this.byThread.size>=this.limits.max_threads||this.report.threads.some(t=>t.name===name))
    fail('子代理数量已达上限或任务路径已重复');
   agent={name,turns:0,used:0,input:0,cached:0,output:0,status:'queued'};
   this.byThread.set(id,agent);
   this.report.threads.push(agent);
  }
  if(agent.name!==name||[...this.children.values()].some(x=>x.agent===agent))
   fail('同一子代理仍有请求未处理');
  agent.status='queued';
  return agent;
 }
 private depth(name:string){return name.split('/').length-2}
 policy(x:Exchange){return {depth:x.agent?this.depth(x.agent.name):0,max_depth:this.limits.max_depth}}
 child(req:Request,agent:Agent,compact:boolean){
  const x:Exchange={req,owner:agent.name,agent,compact,auxiliary:false,frames:new Frames()};
  this.children.set(req.exchange_id!,x);
  return x;
 }
 // One active request uses the job's existing seat, even for a child.
 // Every additional in-flight request holds its own cross-process lease.
 // Release on the *first* completion regardless of which exchange finishes.
 admit(x:Exchange){
  if(this.running.has(x))fail('请求已在执行中');
  if(!this.waiting.has(x)){
   this.waiting.add(x);
   this.report.queued=this.waiting.size;
  }
  if(this.waiting.values().next().value!==x||this.running.size>=this.limits.concurrency)return false;
  if(this.running.size){
   if(Date.now()<this.nextLease)return false;
   try{this.leases.push(this.acquire(this.r.provider,this.r.id))}
   catch(e){
    if(!(e instanceof CapacityBusy))throw e;
    this.nextLease=Date.now()+250;
    return false;
   }
  }
  this.waiting.delete(x);this.running.add(x);
  this.report.queued=this.waiting.size;this.report.active=this.running.size;
  this.report.peak=Math.max(this.report.peak,this.running.size);
  if(x.agent)x.agent.status='running';
  return true;
 }
 release(x:Exchange){
  this.waiting.delete(x);
  this.report.queued=this.waiting.size;
  if(this.running.delete(x)){
   this.report.active=this.running.size;
   this.nextLease=0;
   this.leases.pop()?.();
  }
 }
 cancel(x:Exchange){
  x.network?.abort();
  if(x.agent)x.agent.status='cancelled';
  if(!this.running.has(x))this.release(x);
 }
 // Before the parent leaves 'running', stop outstanding upstream exchanges
 // so that retirement of its base lease cannot expose a phantom free seat.
 async interrupt(){
  for(const x of this.children.values()){
   if(x.settled||x.committed)continue;
   this.cancel(x);
   if(!x.network){
    x.settled=true;x.frames.finish(400,'');
   }
  }
  await Promise.allSettled([...this.children.values()].map(x=>x.task));
 }
 update(e:{exchange_capacity?:Record<string,number>,cancelled_exchanges?:string[]}){
  if(!e.exchange_capacity||!Array.isArray(e.cancelled_exchanges))fail('当前隔离环境不支持并发请求分流');
  this.capacity=e.exchange_capacity;
  return new Set(e.cancelled_exchanges);
 }
 frames(x:Exchange){
  const exchange_id=x.req.exchange_id;
  if(!validExchange(exchange_id))fail('并发响应缺少请求编号');
  return x.frames.take(this.capacity[exchange_id]??0).map(frame=>({...frame,exchange_id}));
 }
 async close(){
  for(const x of this.children.values())this.cancel(x);
  await Promise.allSettled([...this.children.values()].map(x=>x.task));
  this.children.clear();this.waiting.clear();
  this.report.queued=0;
  for(const row of this.report.threads)if(row.status==='queued'||row.status==='running')row.status='cancelled';
 }
}
