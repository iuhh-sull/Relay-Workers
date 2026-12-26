// Wire types shared by the workbench and the runtime. Percentages use systemd
// units (one logical CPU = 100). Zero CPU means no per-unit CPU quota.
export type Device='off'|'cpu'|'auto'|'cuda'|'optix'|'hybrid'
export type Agents={max_threads:number,max_depth:number,concurrency:number}
export type Compute={
 memory_gib:number,cpu_percent:number,cpu_auto?:boolean,disk_mib:number,prepare_tools?:boolean,
 image:string,revision?:string,gpu_access?:boolean,packages?:boolean,package_hosts?:string[],readonly_http_hosts?:string[],workspace_cli?:boolean,gpu:Device,vram_mib:number,agents:Agents
}
export type ComputeInput=Partial<Omit<Compute,'agents'>>&{agents?:Partial<Agents>}
export type ComputeTotals={memory_gib:number,cpu_percent:number,disk_mib:number,vram_mib:number}
export type ResourceSample={
 at:number,source:'cgroup'|'namespace_rss',cpu_usec:number,cpu_percent:number|null,
 memory_bytes:number,memory_limit:number,oom_kills:number|null,
 disk_free_bytes:number|null,disk_total_bytes:number|null
}
export type Applied=Compute&{image_commands?:string[],packages_reason?:'landlock',http_proxy?:boolean,http_proxy_reason?:'landlock',gpu_name?:string,gpu_reason?:string,gpu_count?:number,gpu_memory_mib?:number,gpu_free_mib?:number,disk_mode?:'disk'|'tmpfs',loopback?:boolean,at:number}
export type AgentReport={active:number,queued:number,peak:number,threads:{
 name:string,status:'queued'|'running'|'done'|'failed'|'cancelled',turns:number,used:number,reported?:true,input?:number,cached?:number,output?:number
}[]}
export const baseline:Compute={memory_gib:2,cpu_percent:200,disk_mib:0,image:'default',
 gpu:'off',vram_mib:0,agents:{max_threads:0,max_depth:1,concurrency:1}}
export const noLimits:ComputeTotals={memory_gib:0,cpu_percent:0,disk_mib:0,vram_mib:0}
// The sandbox receives no credentials and only ordinary GET downloads.
export const packageHosts=['pypi.org','files.pythonhosted.org','registry.npmjs.org','index.crates.io','static.crates.io','repo.maven.apache.org','proxy.golang.org']
export const presetNames=['review','standard','autonomous','all_allow'] as const
export type Preset=typeof presetNames[number]
// Only first-time project enrollment can opt into the wider binary import
// policy by default. A saved grant with no flag keeps its original file set.
export function newWorkspaceCompute(input?:ComputeInput):ComputeInput{
 return {...input,workspace_cli:input?.workspace_cli??true}
}
export function presetProfile(preset:Preset):Compute{
 const autonomous=preset==='autonomous'||preset==='all_allow'
 return {...baseline,memory_gib:({review:2,standard:4,autonomous:8,all_allow:32})[preset],
  ...(preset==='all_allow'?{prepare_tools:true}:{}),
  workspace_cli:preset!=='review',gpu_access:preset==='all_allow',packages:preset==='all_allow',
  cpu_auto:autonomous,gpu:preset==='all_allow'?'auto':'off',
  agents:autonomous?{max_threads:3,max_depth:1,concurrency:3}:{...baseline.agents}}
}

// Direct devices, registries and arbitrary binaries require an execution
// grant. A read-only review can still inherit the image and its CPU budget.
export function commandProfile<T extends ComputeInput>(input:T,allowed:boolean):T{
 if(allowed||!(input.workspace_cli||input.packages||input.readonly_http_hosts?.length||input.gpu_access||input.gpu&&input.gpu!=='off'||input.vram_mib))return input
 return {...input,prepare_tools:undefined,workspace_cli:false,packages:false,readonly_http_hosts:undefined,gpu_access:false,gpu:'off',vram_mib:0}
}
export function commandNetwork(profile:ComputeInput|undefined,loopback:boolean,automatic:boolean){
 if(automatic&&profile?.packages)return 'packages'
 return loopback?'loopback':'offline'
}
