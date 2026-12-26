import {z} from 'zod';
import {baseline,packageHosts,type Compute,type ComputeInput} from '../../shared/compute.js';
import {fail} from '../core/errors.js';

export const memory=z.int().min(2).max(256);
export const cpu=z.int().min(0).max(65536);
export const totals=z.strictObject({memory_gib:z.int().min(0).max(65536),cpu_percent:cpu,
 disk_mib:z.int().min(0).max(1073741824),vram_mib:z.int().min(0).max(1048576)});
const agents=z.strictObject({max_threads:z.int().min(0).max(8),max_depth:z.int().min(1).max(4),concurrency:z.int().min(1).max(8)});
const domain=z.string().trim().toLowerCase().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
 .refine(v=>!/(^|\.)(?:local|localhost|internal|home|lan|arpa|test|invalid|onion)$/.test(v),'请填写公开软件源域名');
export const computeSchema=z.strictObject({
 prepare_tools:z.boolean().optional(),
 memory_gib:memory,cpu_percent:cpu,gpu_access:z.boolean().optional(),packages:z.boolean().optional(),workspace_cli:z.boolean().optional(),cpu_auto:z.boolean().optional(),
 disk_mib:z.union([z.literal(0),z.int().min(128).max(1048576)]),
 package_hosts:z.array(domain).min(1).max(32).optional(),
 readonly_http_hosts:z.array(domain).min(1).max(32).optional(),
 image:z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
 revision:z.string().regex(/^image\.[A-Za-z0-9_-]{1,64}$/).optional(),
 gpu:z.enum(['off','cpu','auto','cuda','optix','hybrid']),vram_mib:z.int().min(0).max(1048576),agents
});
export const computeInput=computeSchema.partial().extend({agents:agents.partial().optional()});
export function computeProfile(input?:ComputeInput,defaults:ComputeInput=baseline):Compute{
 const child={...baseline.agents,...defaults.agents,...input?.agents};
 if(input?.agents?.max_threads!==undefined&&input.agents.concurrency===undefined)
  child.concurrency=Math.min(8,child.max_threads+1);
 if(!child.max_threads)child.concurrency=1;
 if(child.concurrency>child.max_threads+1)fail('请求并发不能超过父任务和子代理数之和');
 const result=computeSchema.parse({...baseline,...defaults,...input,agents:child});
 if(input?.image&&input.image!==defaults.image&&!input.revision)delete result.revision;
 if(input?.cpu_percent!==undefined&&!input.cpu_auto)delete result.cpu_auto;
 if(!result.cpu_auto)delete result.cpu_auto;
 if(result.readonly_http_hosts)result.readonly_http_hosts=[...new Set(result.readonly_http_hosts)];
 if(!result.gpu_access&&['off','cpu'].includes(result.gpu))result.vram_mib=0;
 return result;
}
// The local workbench may explicitly change a task. MCP reuse of an existing
// grant may narrow child/GPU access, never silently add it to an old grant.
export function checkDelegation(request:ComputeInput,grant?:ComputeInput){
 const limit=computeProfile(grant),next=computeProfile(request,limit);
 for(const k of ['max_threads','max_depth','concurrency'] as const)
  if(next.agents[k]>limit.agents[k])fail('子代理超出工作区授权，请先调整项目设置');
 if(next.prepare_tools&&!limit.prepare_tools||next.gpu_access&&!limit.gpu_access||next.packages&&!limit.packages||next.workspace_cli&&!limit.workspace_cli)
  fail('工作区尚未授权这项 CLI 功能，请先调整项目设置');
 if(next.packages&&(next.package_hosts??packageHosts).some(host=>!(limit.package_hosts??packageHosts).includes(host)))
  fail('软件源超出工作区授权，请先调整项目设置');
 if(next.readonly_http_hosts?.length){
  const allowed=limit.readonly_http_hosts??[];
  if(!allowed.length||next.readonly_http_hosts.some(host=>!allowed.includes(host)))
   fail('只读网络域名超出工作区授权，请先调整项目设置');
 }
 if(next.gpu!==limit.gpu&&next.gpu!=='off'&&!(next.gpu==='cpu'&&limit.gpu!=='off'))
  fail('渲染设备未获授权，请先调整项目设置');
 if(limit.vram_mib&&(next.gpu_access||next.gpu!=='off'&&next.gpu!=='cpu')&&(!next.vram_mib||next.vram_mib>limit.vram_mib))
  fail('显存预算超出工作区授权');
}
