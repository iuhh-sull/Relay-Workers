import {locale} from './i18n.js'
import {packageHosts} from '../../shared/compute.js'
import {escapeHTML as e} from './readable.js'
import type {Detail} from './protocol.js'

const tr=(zh:string,en:string)=>locale()==='zh'?zh:en
const enabled=(yes?:boolean)=>yes?tr('开启','On'):tr('关闭','Off')
const rounded=(n:number)=>String(Math.round(n*100)/100)
export const coreCount=(percent:number)=>rounded(percent/100)+tr(' 核',percent===100?' core':' cores')
export const memorySize=(mib:number)=>mib>=1024?rounded(mib/1024)+' GiB':rounded(mib)+' MiB'
const size=(bytes:number)=>memorySize(bytes/1048576)
const row=(key:string,value:string)=>'<div><dt>'+e(key)+'</dt><dd>'+e(value)+'</dd></div>'
export function resourceBar(label:string,current:string,used?:number,limit?:number){
 const ratio=used!==undefined&&limit&&limit>0?used/limit:undefined
 return '<div class="rwResourceStat"><span>'+e(label)+'</span><strong>'+e(current)+'</strong>'+
  (ratio===undefined?'':'<progress aria-label="'+e(label)+'" value="'+Math.min(1,Math.max(0,ratio))+
   '" max="1"'+(ratio>=.85?' class="rwResourceWarn"':'')+'></progress>')+'</div>'
}
function gpu(d:Detail){
 const {compute:c,applied_compute:a}=d
 if(!a)return c?.gpu_access?tr('启动时检测','Check on launch'):enabled(false)
 if(a.gpu_access){
  return [a.gpu_name||'CUDA',a.gpu_count&&a.gpu_count>1?tr('共 ','')+a.gpu_count+tr(' 张卡',' devices'):'',
   a.gpu_memory_mib?tr('显存 ','VRAM ')+memorySize(a.gpu_memory_mib):'',
   a.gpu_free_mib!==undefined?tr('启动时可用 ','Free at launch ')+memorySize(a.gpu_free_mib):''].filter(Boolean).join(' · ')
 }
 const hints:Record<string,string>={
  driver:tr('WSL 未找到驱动或设备','WSL driver or device unavailable'),
  image:tr('请更新工具镜像','Update the tool image'),
  vram:tr('启动时显存不足','Insufficient VRAM at launch'),
  probe:tr('CUDA 检测未通过','CUDA check failed'),
  disabled:tr('未授权或未启用','Disabled or not authorized')
 }
 return c?.gpu_access||a.gpu_reason&&a.gpu_reason!=='disabled'?
   'CPU · '+(hints[a.gpu_reason??'']??tr('GPU 未启用','GPU inactive')):enabled(false)
}

// The usage sample belongs to the last confirmed launch. Pending settings
// must never make a scheduled change look like an active resource grant.
export function taskResources(d:Detail):string{
 const a=d.applied_compute,c=a??d.compute,s=a&&d.resources,oom=d.oom
 if(!c&&!oom)return ''
 const warning=oom?'<p class="alert">'+e(tr('上次内存不足，进程已停止。','The last process ran out of memory. ')+
  (oom.attempted?tr('已保留检查点，自动恢复取决于恢复设置和当前任务状态。','Checkpoint saved. Automatic recovery depends on recovery settings and task status.'):
   tr('请调高内存后核对恢复点。','Increase the memory limit and check recovery options.')))+'</p>':''
 if(!c)return warning
 const active=a&&d.live
 const title=active?tr('运行资源','Running resources'):a?tr('上次运行资源','Last run resources'):tr('计划资源','Planned resources')
 const cpu=!a&&c.cpu_auto?tr('自动','Automatic'):c.cpu_percent?coreCount(c.cpu_percent):tr('不限','Unlimited')
 const limit=s?.memory_limit||c.memory_gib*1024**3
 const memory=s?size(s.memory_bytes)+' / '+size(limit):c.memory_gib+' GiB'
 const used=s?.cpu_percent??undefined
 const sample=s?tr('采样时间 ','Sampled ')+new Date(s.at).toLocaleString(locale()==='zh'?'zh-CN':'en-US')+
   (s.source==='namespace_rss'?tr(' · 按进程估算',' · Process estimate'):' · cgroup'):''
 const summary=[used!==undefined?'CPU '+rounded(used)+'%':'CPU '+cpu,memory,
   a?.packages_reason==='landlock'?tr('依赖下载不可用','Downloads unavailable'):'',
   a?.gpu_access?'GPU':a&&d.compute?.gpu_access?tr('GPU 未启用','GPU inactive'):''].filter(Boolean).join(' · ')
 const space=s?.disk_free_bytes!=null?size(s.disk_free_bytes)+(s.disk_total_bytes?' / '+size(s.disk_total_bytes):''):''
 const source=a?tr('授权软件源','Approved sources'):tr('申请下载依赖','Package request')
 const missing=a?.packages&&a.image_commands?[
  !a.image_commands.some(k=>k==='pip'||k==='pip3')?'pip':'',
  !a.image_commands.includes('npm')?'npm':''
 ].filter(Boolean).join(' / '):''
 const render=c.gpu==='off'?enabled(false):c.gpu==='auto'?tr('自动选择','Automatic'):
  c.gpu==='hybrid'?'GPU + CPU':c.gpu.toUpperCase()
 const diskWarning=s?.disk_free_bytes!=null&&s.disk_free_bytes<64*1048576?
  '<p class="alert">'+e(tr('工作盘不足 64 MiB，请先保留成果，暂停新增依赖或大型构建。','Less than 64 MiB free in the workspace. Save your changes before installing dependencies or starting a large build.'))+'</p>':''
 return warning+diskWarning+'<details class="rwResources"><summary>'+e(title)+' <small>'+e(summary)+'</small></summary>'+
  '<div class="rwResourcePanel"><div class="rwResourceGrid">'+
  resourceBar('CPU',used!==undefined?coreCount(used)+' / '+cpu:cpu,used,c.cpu_percent)+
  resourceBar(tr('内存','Memory'),memory,s?.memory_bytes,limit)+'</div>'+
  (sample?'<small>'+e(sample)+'</small>':'')+
  '<dl>'+row(tr('工具镜像','Tool image'),c.image+(c.revision?' · '+c.revision:''))+
  (a?.image_commands?.length?row(tr('镜像探测到的命令','Commands detected in image'),a.image_commands.join(' · ')):'')+
  (missing?row(tr('镜像缺少','Missing in image'),missing+tr(' · 在任务设置中补齐',' · Add in task settings')):'')+
  row(tr('工作区命令行','Workspace CLI'),enabled(c.workspace_cli))+
  row(tr('命令行 GPU','CLI GPU'),gpu(d))+
  row(tr('场景渲染','Scene rendering'),render)+
  (c.vram_mib?row(tr('显存预算','VRAM budget'),memorySize(c.vram_mib)):'')+
  row(source,c.packages?(c.package_hosts??packageHosts).join(' · '):a?.packages_reason==='landlock'?
   tr('当前内核为 Landlock ABI 3，命令离线运行。下载需要 ABI 4 或更高版本。','Offline on Landlock ABI 3. Downloads require ABI 4 or later.'):enabled(false))+
  row(tr('工作区空间','Workspace space'),(c.disk_mib?memorySize(c.disk_mib):tr('自动','Automatic'))+
    (a?.disk_mode==='tmpfs'?tr(' · 内存盘',' · RAM disk'):a?.disk_mode==='disk'?tr(' · 临时磁盘',' · Temporary disk'):''))+
  (space?row(tr('文件系统可用 / 总计','File system free / total'),space):'')+
  (a?row(tr('私有回环','Private loopback'),enabled(a.loopback)):'')+
  (s?.oom_kills?row(tr('内存不足终止次数','Out-of-memory kills'),String(s.oom_kills)):'')+
  '</dl></div></details>'
}
