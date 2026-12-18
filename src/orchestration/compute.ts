import {availableParallelism} from 'node:os';
import {randomUUID} from 'node:crypto';
import type {RecordJob} from '../state.js';
import {noLimits,type Compute,type ComputeTotals} from '../../shared/compute.js';
import {computeProfile} from '../config/compute.js';
import {sandboxSettings,taskCompute} from '../application/sandbox.js';
import {store,transaction,type Store} from '../storage/database.js';
import {CapacityBusy,running} from './leases.js';
import {fail} from '../core/errors.js';

const prefix='compute:unit:';
type Reservation=ComputeTotals&{pid:number,job_id:string,kind:'sandbox'|'render',operation:string,started:number};
const keys=Object.keys(noLimits) as (keyof ComputeTotals)[];
const MiB=1048576;

// A dormant PTY may free its provider slot but still occupy real memory.
// Charge each running unit, including a candidate while switching images.
// The writer lock also covers competing MCP processes and independent desks.
export function computeUsage(s:Store=store(),cleanup=false){
 const items:Reservation[]=[],used={...noLimits};
 for(const row of s.db.prepare("SELECT key,value FROM meta WHERE key GLOB 'compute:unit:*'").all()){
  const item=s.vault.open<Reservation>(String(row.key),row.value);
  if(!running(item.pid)){
   if(cleanup)s.db.prepare('DELETE FROM meta WHERE key=?').run(row.key);
   continue;
  }
  for(const key of keys)used[key]+=item[key];
  items.push(item);
 }
 return {items,used,limits:sandboxSettings(s).limits??noLimits,logical_cpus:availableParallelism()};
}
export function allocate(input:Compute,diskBytes:number,kind:Reservation['kind'],
 {used,limits,logical_cpus}:Pick<ReturnType<typeof computeUsage>,'used'|'limits'|'logical_cpus'>){
 const profile=computeProfile(input),render=kind==='render';
 if(!Number.isSafeInteger(diskBytes)||diskBytes<0)fail('任务磁盘大小无效');
 const min=Math.ceil(diskBytes/MiB);
 if(profile.disk_mib&&min>profile.disk_mib)fail('输入超过任务磁盘预算，请调高磁盘空间');
 const disk_mib=profile.disk_mib||(render?min:min?min+512:profile.memory_gib*256);
 // Auto sizes are resolved once per process. Existing cgroups are never
 // rewritten in response to another task starting or finishing.
 const room=limits.cpu_percent?limits.cpu_percent-used.cpu_percent:logical_cpus*100;
 if(profile.cpu_auto){
  if(room<1)throw new CapacityBusy('CPU 总配额已用完');
  profile.cpu_percent=Math.min(65536,Math.max(100,Math.ceil(logical_cpus/2)*100),room);
 }else if(!profile.cpu_percent&&limits.cpu_percent)fail('已设置 CPU 总配额，请为本单选择自动或指定核心数');
 const needsGpu=render?!['cpu','off'].includes(profile.gpu):!!profile.gpu_access;
 if(needsGpu&&limits.vram_mib&&!profile.vram_mib){
  const rest=limits.vram_mib-used.vram_mib;
  if(rest<=0)throw new CapacityBusy('显存总预算已用完');
  // Do not let a persistent CLI reserve the entire pool when this task
  // also asked for a separate GPU renderer. Explicit budgets stay per unit.
  const separateRenderer=!render&&!['cpu','off'].includes(profile.gpu);
  profile.vram_mib=separateRenderer?Math.ceil(rest/2):rest;
 }
 const claim:ComputeTotals={cpu_percent:profile.cpu_percent||logical_cpus*100,memory_gib:profile.memory_gib,
  disk_mib,vram_mib:needsGpu?profile.vram_mib:0};
 const labels={cpu_percent:'CPU',memory_gib:'内存',disk_mib:'磁盘',vram_mib:'显存'};
 for(const k of keys)if(limits[k]&&used[k]+claim[k]>limits[k])
  throw new CapacityBusy(labels[k]+'总预算不足，请等待其他任务结束或调整任务资源');
 return {claim,profile};
}
function reserve(r:Pick<RecordJob,'id'|'compute'>,operation:string,kind:Reservation['kind'],diskBytes:number){
 const key=prefix+randomUUID();
 const effective=transaction(s=>{
  const usage=computeUsage(s,true);
  if(usage.items.some(i=>i.operation===operation&&i.kind===kind&&i.job_id===r.id))fail('该运行编号已占用资源');
  const {claim,profile}=allocate(r.compute??taskCompute(undefined,s),diskBytes,kind,usage);
  const item:Reservation={pid:process.pid,job_id:r.id,kind,operation,started:Date.now(),...claim};
  s.db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(key,s.vault.seal(key,item));
  return profile;
 });
 let released=false;
 const release=()=>{
  if(released)return;
  store().db.prepare('DELETE FROM meta WHERE key=?').run(key);
  released=true;
 };
 return Object.assign(release,{effective});
}
export function reserveRender(r:RecordJob,op:string,diskBytes=0){
 if(!r.compute||r.compute.gpu==='off')fail('任务未开启渲染');
 return reserve(r,op,'render',diskBytes);
}
export function reserveBox(r:Pick<RecordJob,'id'|'compute'>,id:string,diskBytes:number){
 return reserve(r,id,'sandbox',diskBytes);
}
