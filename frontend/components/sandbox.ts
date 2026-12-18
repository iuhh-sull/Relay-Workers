import {locale} from './i18n.js'
import {post} from './protocol.js'
import {btn,e,pairs} from './view.js'
import {coreCount,memorySize,resourceBar} from './task-resources.js'
import {noLimits,type ComputeTotals} from '../../shared/compute.js'

type Dialog=(title:string,html:string,caption?:string,submit?:(fields:Record<string,string>)=>Promise<void>)=>void
type Settings={memory_gib:number,loopback:boolean,version:number,cpu_percent?:number,cpu_auto?:boolean,
 limits?:ComputeTotals,tasks_max:number,nofile:number}
type Usage={logical_cpus:number,used:ComputeTotals,limits:ComputeTotals,
 items:(ComputeTotals&{job_id:string,kind:'sandbox'|'render'})[]}
const tr=(zh:string,en:string)=>locale()==='zh'?zh:en
const tiers=[2,4,8,16,32,64]
const keys=Object.keys(noLimits) as (keyof ComputeTotals)[]
const fetchUsage=()=>post<Usage>('action',{action:'local_resources'})
const option=(value:string,title:string,selected:boolean)=>'<option value="'+e(value)+'"'+(selected?' selected':'')+'>'+e(title)+'</option>'
const input=(name:string,label:string,value:number,min:number,max:number,step:string|number=1)=>
 '<label>'+e(label)+'<input type="number" required name="'+name+'" min="'+min+'" max="'+max+
 '" step="'+step+'" value="'+e(value)+'"></label>'
function budget(usage?:Usage){
 if(!usage)return '<small>'+tr('暂时无法获取用量。','Usage is unavailable.')+'</small>'
 const {items,used,limits}=usage
 const values=(k:keyof ComputeTotals,n:number)=>k==='cpu_percent'?coreCount(n):k==='memory_gib'?n+' GiB':memorySize(n)
 const titles={cpu_percent:'CPU',memory_gib:tr('内存','Memory'),disk_mib:tr('磁盘','Disk'),vram_mib:tr('显存','VRAM')}
 const reservations=items.map(item=>'<div class="rwResourceReceipt">'+
   e(item.kind==='render'?tr('渲染','Render'):tr('沙箱','Sandbox'))+' · <code>'+e(item.job_id)+'</code>'+
   '<small>'+e(keys.filter(k=>item[k]).map(k=>titles[k]+' '+values(k,item[k])).join(' · '))+'</small></div>').join('')
 return '<div class="rwResourceGrid">'+keys.map(k=>resourceBar(titles[k],values(k,used[k])+
   (limits[k]?' / '+values(k,limits[k]):''),used[k],limits[k])).join('')+'</div>'+
  '<small>'+e(tr('当前预留额度，包含留在后台的沙箱。实际使用量见任务详情。','Reserved capacity includes background sandboxes. Task details show measured usage.'))+'</small>'+
  (items.length?'<details><summary>'+tr('查看占用明细','View reservations')+' · '+items.length+'</summary>'+reservations+'</details>':'')
}
export async function sandboxDialog(dialog:Dialog,refresh:()=>void){
 const [saved,usage]=await Promise.all([post<Settings>('action',{action:'local_sandbox',op:'get'}),fetchUsage().catch(()=>undefined)])
 const {version,memory_gib:memory,cpu_percent:cpu=200,cpu_auto:auto=false,limits=noLimits}=saved
 if(!Number.isSafeInteger(version)||version<0||!Number.isInteger(memory)||memory<2||memory>256||typeof saved.loopback!=='boolean')
  throw Error(tr('未确认沙箱设置，请重新打开工作台','Reopen the workbench to check sandbox settings.'))
 const custom=tr('自定义','Custom')
 const automatic=tr('自动','Automatic'),unlimited=tr('不限','Unlimited')
 const mode=auto?'auto':cpu===0?'unlimited':'custom'
 const count=usage?.logical_cpus
 dialog(tr('沙箱资源与测试','Sandbox resources and checks'),`<section class="rwSandbox" id="rwSandbox">
  <h2>${tr('每个任务的默认配置','Task defaults')}</h2>
  <p>${tr('新任务可以单独调整。运行中的任务保持原配置。','Override these defaults for any new task. Running tasks keep their current allocation.')}</p>
  <div class="rwResourceFields">
   <div><label>${tr('内存上限','Memory limit')}<select name="memory_gib">${tiers.map(n=>option(String(n),n+' GiB',n===memory)).join('')}${option('custom',custom,!tiers.includes(memory))}</select></label>
   ${input('memory_custom',tr('内存 · GiB','Memory · GiB'),memory,2,256)}</div>
   <div><label>CPU<select name="cpu_mode">${option('auto',automatic,mode==='auto')}${option('custom',custom,mode==='custom')}${option('unlimited',unlimited,mode==='unlimited')}</select></label>
   ${input('cpu_cores',tr('逻辑核数','Logical cores'),(cpu||200)/100,.01,655.36,.01)}</div>
  </div>
  <small>${count?e(tr('本机可用逻辑核数 ','Available logical cores ')+count)+' · ':''}${tr('自动模式使用约一半核心，并遵守总预算。WSL 的资源上限仍然生效。','Automatic mode uses about half the cores within the shared budget. WSL limits still apply.')}</small>
  <label class="ack"><input type="checkbox" name="loopback" value="yes" ${saved.loopback?'checked':''}>${tr('允许沙箱内的本地服务测试','Allow local service tests inside each sandbox')}</label>
  <small>${tr('仅限同一沙箱内的 TCP 回环，端口 1040 至 65535 或由系统分配。需要 Landlock ABI 4 或更高版本。','Private TCP loopback only, using ports 1040–65535 or a system-assigned port. Requires Landlock ABI 4 or later.')}</small>
  <details id="rwBudget" ${keys.some(k=>limits[k])?'open':''}><summary>${tr('高级 · 所有任务的总预算','Advanced · Shared budget')}</summary>
   <p>${tr('0 表示不限。新沙箱和独立渲染都要预留额度，超出预算时需等待。磁盘和显存按预留值计算。','Use 0 for no limit. New sandboxes and renders reserve capacity and must wait if the budget is full. Disk and VRAM use reservation estimates.')}</p>
   <div class="rwResourceFields">
    ${input('limit_cpu',tr('CPU · 逻辑核','CPU · logical cores'),limits.cpu_percent/100,0,655.36,.01)}
    ${input('limit_memory',tr('内存 · GiB','Memory · GiB'),limits.memory_gib,0,65536)}
    ${input('limit_disk',tr('磁盘 · GiB','Disk · GiB'),limits.disk_mib/1024,0,1048576,'any')}
    ${input('limit_vram',tr('显存 · GiB','VRAM · GiB'),limits.vram_mib/1024,0,1024,'any')}
   </div>
  </details>
  <div class="rwResourcePanel"><div class="wrap"><strong>${tr('已预留资源','Reserved resources')}</strong>
   <button type="button" id="rwRefreshUsage">${tr('刷新','Refresh')}</button></div>
   <div id="rwUsage" aria-live="polite">${budget(usage)}</div>
  </div></section>`,
  tr('保存到本机','Save locally'),async fields=>{
   const memory_gib=Number(fields.memory_gib==='custom'?fields.memory_custom:fields.memory_gib),loopback=fields.loopback==='yes'
   const cpu_auto=fields.cpu_mode==='auto'
   const cpu_percent=cpu_auto?cpu||200:fields.cpu_mode==='unlimited'?0:Math.round(Number(fields.cpu_cores)*100)
   const next={cpu_percent:Math.round(Number(fields.limit_cpu)*100),memory_gib:Number(fields.limit_memory),
    disk_mib:Math.ceil(Number(fields.limit_disk)*1024),vram_mib:Math.ceil(Number(fields.limit_vram)*1024)}
   if(next.cpu_percent&&!cpu_auto&&(!cpu_percent||cpu_percent>next.cpu_percent))
    throw Error(tr('请把 CPU 设为自动，或将每单核数调到总预算以内。','Select automatic CPU allocation or reduce the per-task cores to fit the shared budget.'))
   if(next.memory_gib&&memory_gib>next.memory_gib)
    throw Error(tr('每单内存不能超过总内存预算。','The memory limit per task exceeds the shared budget.'))
   const result=await post<Settings>('action',{action:'local_sandbox',op:'save',operation_id:crypto.randomUUID(),confirmed:true,
    expected_version:version,memory_gib,loopback,
    ...(cpu_auto!==auto||cpu_percent!==cpu?{cpu_auto,cpu_percent}:{}),
    ...(keys.some(k=>limits[k]!==next[k])?{limits:next}:{})})
   if(result.version!==version+1||memory_gib!==result.memory_gib||loopback!==result.loopback||
     cpu_percent!==(result.cpu_percent??200)||cpu_auto!==!!result.cpu_auto||keys.some(k=>next[k]!==((result.limits??noLimits)[k])))
    throw Error(tr('保存回执不匹配，请重新查看沙箱设置','Reopen sandbox settings to verify the saved values.'))
   refresh()
   dialog(tr('已保存沙箱设置','Sandbox settings saved'),pairs([
    [tr('每个沙箱','Per sandbox'),memory_gib+' GiB'],['CPU',cpu_auto?automatic:cpu_percent?coreCount(cpu_percent):unlimited],
    [tr('进程与线程上限','Processes and threads'),result.tasks_max],[tr('文件描述符上限','File descriptors'),result.nofile],
    [tr('私有回环','Private loopback'),loopback?tr('已开启','On'):tr('关闭','Off')]])+
    '<p>'+tr('新任务会沿用这些默认值。','New tasks inherit these defaults.')+'</p>'+btn('environment',tr('检查本机环境','Check environment')))
  })
 const root=document.getElementById('rwSandbox')!
 const toggle=(key:string,target:string)=>{
  const select=root.querySelector<HTMLSelectElement>('select[name='+key+']')!
  const field=root.querySelector<HTMLInputElement>('input[name='+target+']')!
  const update=()=>{field.closest('label')!.hidden=field.disabled=select.value!=='custom'}
  select.onchange=update
  update()
 }
 toggle('memory_gib','memory_custom')
 toggle('cpu_mode','cpu_cores')
 const reload=root.querySelector<HTMLButtonElement>('#rwRefreshUsage')!
 reload.onclick=async()=>{
  reload.disabled=true
  const data=await fetchUsage().catch(()=>undefined)
  if(root.isConnected)root.querySelector('#rwUsage')!.innerHTML=budget(data)
  reload.disabled=false
 }
}
