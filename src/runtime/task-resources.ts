import {z} from 'zod';
import type {RecordJob} from '../state.js';
import type {Applied,ResourceSample,Compute} from '../../shared/compute.js';
import {taskCompute} from '../application/sandbox.js';
import {computeSchema} from '../config/compute.js';
import {store} from '../storage/database.js';
import {fail} from '../core/errors.js';
import {getLocal,setLocal} from '../permissions/live-tools.js';

const count=z.int().nonnegative();
const sampleSchema=z.strictObject({at:count,source:z.enum(['cgroup','namespace_rss']),cpu_usec:count,
 cpu_percent:z.number().nonnegative().nullable(),memory_bytes:count,memory_limit:count,
 oom_kills:count.nullable(),disk_free_bytes:count.nullable(),disk_total_bytes:count.nullable()});
type Reading={stamp:number,revision:number,data:ResourceSample};
// Keep the telemetry cursor separate from the task write event. A regular
// measurement must not invalidate confirmation, recovery or file receipts.
export function sampleResources(r:RecordJob,value:unknown){
 const sample=sampleSchema.safeParse(value);
 if(!sample.success||!r.context?.appliedCompute)return false;
 const data=sample.data;
 setLocal(store(),'sample:'+r.id,{stamp:r.context.appliedCompute.at,revision:r.revision,data});
 return data.memory_limit>0&&data.memory_bytes/data.memory_limit>=.85;
}
export function resources(r:RecordJob){
 const applied:Applied|undefined=r.context?.appliedCompute;
 if(!applied)return;
 const point=getLocal<Reading>(store(),'sample:'+r.id);
 if(point?.stamp===applied.at&&point.revision===r.revision)return point.data;
}
// The immutable revision is resolved in launch.sh, before the image is bound.
// Never resolve the "current" symlink again on a wake, rollover or reconnect.
export function recordLaunch(r:RecordJob,info:Record<string,any>,reserved?:Compute){
 const requested=r.compute??taskCompute();
 const c=r.context??={};
 const revision=info.image_revision;
 if(!revision&&process.platform!=='win32'&&!reserved)return; // offline adapter
 const offline=reserved?.packages&&info.packages_reason==='landlock'&&info.landlock_abi===3&&
  info.command_isolation===true&&info.packages_enabled===false&&info.loopback===false&&info.loopback_requested===false;
 if(reserved&&(reserved.packages&&!info.packages_enabled&&!offline||reserved.workspace_cli&&!info.workspace_cli))
  fail('镜像未启用所选 CLI 或软件源，请更新镜像或检查私有回环支持');
 if(reserved&&(info.packages_enabled&&!reserved.packages||info.workspace_cli&&!reserved.workspace_cli||info.gpu_access&&!reserved.gpu_access))
  fail('命令行权限回执超出本次授权，未发送任务');
 if(!revision||!computeSchema.shape.revision.safeParse(revision).success||
    requested.image!==info.image||requested.revision&&requested.revision!==revision||
    reserved&&(info.cpu_percent!==reserved.cpu_percent||info.memory_gib!==reserved.memory_gib||info.disk_mib!==reserved.disk_mib))
  fail('隔离镜像或资源回执与请求不符，未发送任务');
 r.compute={...requested,revision};
 // Report the image probe and download service independently. A legacy
 // image may support the registry bridge without providing pip or npm.
 const image_commands=Array.isArray(info.available)?[...new Set<string>(info.available.filter(
  (tool:unknown)=>typeof tool==='string'&&/^[A-Za-z0-9_][A-Za-z0-9_+.\-]{0,63}$/.test(tool)
 ))].sort().slice(0,128):undefined;
 c.appliedCompute={...r.compute,image_commands,packages_reason:offline?'landlock':undefined,
  cpu_percent:info.cpu_percent,workspace_cli:info.workspace_cli===true,
  packages:info.packages_enabled===true,gpu_access:info.gpu_access===true,gpu_name:info.gpu_name,
  gpu_count:info.gpu_count,gpu_reason:info.gpu_reason,gpu_memory_mib:info.gpu_memory_mib,gpu_free_mib:info.gpu_free_mib,
  vram_mib:reserved?.vram_mib??requested.vram_mib,disk_mode:info.disk_mode,loopback:!!info.loopback,
  memory_gib:info.memory_gib,disk_mib:info.disk_mib,at:Date.now()} satisfies Applied;
 sampleResources(r,info.resources);
}

export type ComputeWarning={code:'gpu_fallback'|'packages_fallback',requested:true,applied:false,reason:string};
export function computeWarnings(r:RecordJob):ComputeWarning[]|undefined{
 const applied=r.context?.appliedCompute;
 if(!applied||!r.compute)return;
 const allowExec=!r.job||(r.job.tools.includes('shell')&&!r.job.command_review);
 if(!allowExec)return;
 const warnings:ComputeWarning[]=[];
 if(r.compute.gpu_access===true&&applied.gpu_access===false&&applied.gpu_reason!=='disabled')
  warnings.push({code:'gpu_fallback',requested:true,applied:false,reason:applied.gpu_reason||'unknown'});
 if(r.compute.packages===true&&applied.packages===false)
  warnings.push({code:'packages_fallback',requested:true,applied:false,reason:applied.packages_reason||'disabled'});
 return warnings.length?warnings:undefined;
}

// Only a complete and acknowledged work point may restart without a review.
// Bound recovery to one attempt after OOM until a local resource edit.
export function markOom(r:RecordJob,clean:boolean){
 const c=r.context??={},point=c.workPoint;
 const resume=!!(clean&&point&&!point.excluded&&r.status==='interrupted'&&!c.oom?.attempted&&!r.result?.partial);
 c.oom={at:Date.now(),memory_gib:r.compute?.memory_gib,attempted:resume||!!c.oom?.attempted,checkpoint:point?.at};
 if(resume){c.savedInterruption=point.sha256;c.recoveryCause='disconnected'}
 else c.recoveryCause='review';
 return resume;
}
