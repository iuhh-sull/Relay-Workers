import {locale} from './i18n.js'
import {escapeHTML as e} from './readable.js'
import {hasBlender,imageCatalog,prepareImage,type ImageChoice} from './images.js'
import {baseline,commandProfile,packageHosts,presetProfile,type Compute,type ComputeInput,type Device,type Preset} from '../../shared/compute.js'

export const tr=(zh:string,en:string)=>locale()==='en'?en:zh
const opt=(v:string,label:string)=>'<option value="'+e(v)+'">'+e(label)+'</option>'
const number=(key:string,title:string,min:number,max:number,step=1,attrs='')=>
 '<label>'+title+'<input id="run-'+key+'" type="number" required min="'+min+'" max="'+max+'" step="'+step+'" '+attrs+'></label>'
export function memoryInput(value:number,id='run-memory'){
 return '<label>'+tr('内存上限（GiB）','Memory limit (GiB)')+
  '<input id="'+id+'" name="memory_gib" type="number" min="2" max="256" required list="memory-options" value="'+value+'"></label>'+
  '<datalist id="memory-options">'+[2,4,8,16,32,64,128,256].map(n=>opt(String(n),n+' GiB')).join('')+'</datalist>'
}
export function computeFields(){
 return `<details id="run-profile" class="computeFields">
  <summary>${tr('子代理、算力与工具镜像','Subagents, resources & tool image')} <small id="run-summary"></small></summary>
  <small id="run-limited" hidden>${tr('允许自动执行副本命令后，可使用工作区 CLI、软件源和 GPU。','Enable automatic command execution to use the workspace CLI, registries and GPU.')}</small>
  <label class="ack"><input type="checkbox" id="run-cli">${tr('工作区 CLI · 允许副本中的 Linux 工具直接运行','Workspace CLI · run Linux tools in the copy')}</label>
  <label class="ack"><input type="checkbox" id="run-packages">${tr('允许从白名单软件源下载依赖','Allow dependency downloads from approved registries')}</label>
  <small id="run-auto-tools" hidden>${tr('All Allow 会按项目需要从 Ubuntu 软件源补齐 pip、venv 或 npm，使用独立镜像。固定版本不变。','All Allow can add pip, venv or npm from Ubuntu in a separate image. Pinned revisions stay unchanged.')}</small>
  <details id="run-sources"><summary>${tr('软件源白名单','Approved package sources')}</summary>
    <small>${tr('pip 和 npm 默认走官方源。自定义源可用 $RELAY_REGISTRY_URL/域名/路径。每行填写一个公开 HTTPS 域名，只允许下载。软件源会收到请求路径。','pip and npm default to their official registries. For custom sources use $RELAY_REGISTRY_URL/host/path. Enter one public HTTPS host per line. Downloads only. Sources receive request paths.')}</small>
    <textarea id="run-hosts" maxlength="8192" rows="5" spellcheck="false" data-user-content></textarea>
    <button type="button" id="run-host-reset">${tr('恢复默认软件源','Reset sources')}</button>
  </details>
  <label class="ack"><input type="checkbox" id="run-direct-gpu">${tr('允许程序直接使用可用的 NVIDIA GPU','Expose available NVIDIA GPU to workspace programs')}</label>
  <div class="wrap"><button type="button" id="run-team">${tr('并行开发','Parallel development')}</button>
   <button type="button" id="run-studio">${tr('三维渲染','3D rendering')}</button>
   <button type="button" id="run-defaults">${tr('恢复默认值','Reset defaults')}</button></div>
  <p>${tr('子代理共用本任务的副本、工具、站点与总预算。并发包含父请求，站点限额更低时自动排队。','Subagents share this copy, tool permissions, site and total budget. Concurrency includes the parent and respects site limits.')}</p>
  <div class="computeGrid">
   ${number('agents',tr('子代理数（0 关闭）','Subagents (0 disables)'),0,8)}
   ${number('depth',tr('最大层级','Max depth'),1,4)}
   ${number('concurrency',tr('请求并发','Parallel requests'),1,8)}
  </div>
  <div class="computeGrid">
   <label>${tr('CPU 分配','CPU allocation')}<select id="run-mode">
    ${opt('auto',tr('自动分配','Auto'))+opt('fixed',tr('自定义核心数','Core quota'))+opt('free',tr('不限','Unlimited'))}</select></label>
   ${number('cores',tr('CPU 核心数','CPU cores'),.01,655.36,.01)}
   ${memoryInput(2)}
   ${number('disk',tr('工作盘（MiB）','Workspace (MiB)'),0,1048576)}
   <label>${tr('Cycles 渲染服务','Cycles rendering')}<select id="run-gpu">
    ${opt('off',tr('关闭','Off'))+opt('cpu','CPU')+opt('auto',tr('GPU 自动选择','GPU · Auto'))+opt('cuda','GPU · CUDA')+opt('optix','GPU · OptiX')+opt('hybrid',tr('混合 · GPU + CPU','Hybrid · GPU + CPU'))}</select></label>
   ${number('vram',tr('显存预算（MiB）','VRAM budget (MiB)'),0,1048576)}
  </div>
  <small>${tr('工作盘填 0 自动选择，或填写至少 128 MiB。内存盘有容量上限，磁盘模式按剩余空间准入。显存是软预算，0 为自动。渲染需允许直接执行命令。','Workspace size is automatic at 0, otherwise at least 128 MiB. Memory disks are capped. Disk mode checks free space. VRAM is a soft budget, 0 for auto. Rendering requires direct command execution.')}</small>
  <div class="computeGrid">
   <label>${tr('工具镜像','Tool image')}<select id="run-image"></select></label>
   <label>${tr('版本','Revision')}<select id="run-revision"></select></label>
  </div>
  <small id="run-image-hint"></small>
  <p>${tr('首次启动即锁定实际版本。更改运行中的配置会在当前答复后保存检查点，下次发送时生效。','The first launch pins the actual version. Changes to live settings take effect on the next send after the reply is checkpointed.')}</p>
 </details>
 <section id="run-tool-setup" class="entry" hidden>
  <small id="run-tool-hint"></small>
  <div class="wrap">
   <button type="button" id="run-prepare" hidden></button>
   <button type="button" id="run-blender" hidden></button>
   <button type="button" id="run-reload" hidden>${tr('刷新镜像','Refresh images')}</button>
  </div>
  <small id="run-tool-status" role="status" aria-live="polite"></small>
 </section>`
}
export function mountCompute(root:HTMLElement,initial?:ComputeInput,defaults:ComputeInput={}){
 const panel=root.querySelector<HTMLDetailsElement>('#run-profile')!
 const field=(key:string)=>root.querySelector<HTMLInputElement>('#run-'+key)!
 let items:ImageChoice[]=[],loaded=false,dirty=false,direct=true,loading=false,building=false,failed=false
 const hint=field('tool-hint'),status=field('tool-status'),prepare=field('prepare'),blender=field('blender'),reload=field('reload')
 const selection=()=>[field('image').value,field('revision').value,direct,field('packages').checked,field('direct-gpu').checked,field('gpu').value].join(':')
 const wantsTools=()=>direct&&(field('packages').checked||field('direct-gpu').checked||field('gpu').value!=='off')
 const choice=()=>items.find(i=>i.name===field('image').value)
 const missing=(image:ImageChoice)=>({
  managers:field('packages').checked&&!image.package_managers,
  gpu:(field('direct-gpu').checked||!['cpu','off'].includes(field('gpu').value))&&image.gpu_mounts===false,
  blender:field('gpu').value!=='off'&&!hasBlender(image)
 })
 function offerTools(){
  const item=choice(),pinned=field('revision').value
  const needed=wantsTools()&&item&&!loading&&!failed?missing(item):undefined
  const historic=!!pinned&&item?.revision!==pinned
  const basic=!!(needed?.managers||needed?.gpu)
  const active=!historic&&(basic||needed?.blender)
  prepare.hidden=!active||!basic
  blender.hidden=!active||!needed?.blender
  prepare.disabled=blender.disabled=building
  reload.hidden=!failed||loading||building
  const packages=needed?.managers?tr('下载依赖需补齐 pip、venv、Node.js 和 npm。','Add missing tools for downloads (pip, venv, Node.js and npm). '):''
  const gpu=needed?.gpu?tr('需补齐 GPU 挂载目录，驱动仍由 WSL 提供。','Add GPU mount points. WSL supplies the driver. '):''
  const render=needed?.blender?tr('Cycles 需要 Blender，下载量较大。','Cycles requires Blender, a large download. '):''
  hint.textContent=historic&&needed?tr('当前锁定的是历史版本。要补齐工具，请在上方「版本」中先选择当前版。','A previous revision is pinned. To add tools, first select the current revision above.'):
   active&&item?packages+gpu+render+tr('从 '+item.name+' 创建独立镜像，自检通过后选用。原镜像和运行中的进程保持不变。',
    'Create a separate image from '+item.name+' and select it after checks. The original image and running processes stay unchanged.'):''
  prepare.textContent=tr('补齐并选用','Add tools & select')
  blender.textContent=basic?tr('补齐并加装 Blender','Add tools + Blender'):tr('安装 Blender 并选用','Add Blender & select')
  field('tool-setup').hidden=!hint.textContent&&!status.textContent&&reload.hidden
 }
 const autoLabel=tr('启动时锁定当前版本','Pin current at launch')
 function images(name:string,revision?:string){
  const select=field('image'),revisions=field('revision')
  const names=new Set([name,'default',...items.map(i=>i.name)])
  select.innerHTML=[...names].map(k=>opt(k,k)).join('')
  select.value=name
  const item=items.find(i=>i.name===name)
  revisions.innerHTML=opt('',autoLabel)+[...new Set([revision,item?.revision,item?.previous])].map(rev=>
   rev?opt(rev,rev+(rev===item?.revision?tr(' · 当前',' · Current'):rev===item?.previous?tr(' · 上一版',' · Previous'):'')):'').join('')
  revisions.value=revision??''
  field('image-hint').textContent=item&&revision&&revision!==item.revision?tr('已锁定历史版本 ','Pinned revision ')+revision:
   item?[item.name,'CLI '+item.cli,item.blender?'Blender '+item.blender:''].filter(Boolean).join(' · '):
   loaded?tr('本机未返回这个镜像，启动时将核对版本。','Image not reported locally. The revision will be checked at launch.'):''
 }
 const show=()=>{
  const enabled=Number(field('agents').value)>0
  field('concurrency').max=String(Math.min(8,Number(field('agents').value)+1))
  field('depth').disabled=field('concurrency').disabled=!enabled
  field('cores').disabled=field('mode').value!=='fixed'
  field('limited').hidden=direct
  for(const id of ['cli','packages','direct-gpu','gpu','studio'])field(id).disabled=!direct
  field('sources').hidden=!direct||!field('packages').checked
  field('auto-tools').hidden=!prepareTools||!direct||!field('packages').checked||!!field('revision').value
  field('hosts').disabled=!direct||!field('packages').checked
  field('vram').disabled=!direct||!field('direct-gpu').checked&&['cpu','off'].includes(field('gpu').value)
  const disk=Number(field('disk').value)
  field('disk').setCustomValidity(disk&&disk<128?tr('至少 128 MiB，或填 0 自动选择。','Enter at least 128 MiB or 0 for auto.'):'')
  field('summary').textContent=[enabled?field('agents').value+tr(' 个子代理',' agents'):'',field('memory').value+' GiB',
   direct&&field('cli').checked?'CLI':'',direct&&field('packages').checked?tr('软件源','Packages'):'',direct&&field('direct-gpu').checked?'GPU':'',!direct||field('gpu').value==='off'?'':field('gpu').value.toUpperCase(),field('image').value].filter(Boolean).join(' · ')
  offerTools()
  if(!loaded&&!failed&&wantsTools())void loadImages()
 }
 let prepareTools=!!initial?.prepare_tools
 function fill(input?:ComputeInput){
  prepareTools=!!input?.prepare_tools
  if(!building&&!failed)status.textContent=''
  const v={...baseline,...defaults,...input},agents={...baseline.agents,...defaults.agents,...input?.agents}
  const entries={agents:agents.max_threads,depth:agents.max_depth,concurrency:input?.agents?.concurrency??Math.min(8,agents.max_threads+1),
   memory:v.memory_gib,cores:v.cpu_percent?v.cpu_percent/100:2,mode:(input?.cpu_auto??(input?.cpu_percent===undefined&&v.cpu_auto))?'auto':v.cpu_percent?'fixed':'free',
   gpu:v.gpu,vram:v.vram_mib,disk:v.disk_mib}
  for(const [key,value] of Object.entries(entries))field(key).value=String(value)
  field('direct-gpu').checked=!!v.gpu_access
  field('packages').checked=!!v.packages
  field('hosts').value=(v.package_hosts??packageHosts).join('\n')
  field('cli').checked=!!v.workspace_cli
  images(v.image,v.revision)
  show()
 }
 async function loadImages(){
  if(loading||building)return
  loading=true
  status.textContent=''
  offerTools()
  field('image-hint').textContent=tr('读取本机镜像…','Reading local images…')
  try{
   items=(await imageCatalog()).items
   loaded=true
   failed=false
   if(panel.isConnected)images(field('image').value,field('revision').value)
  }catch{
   failed=true
   status.textContent=field('image-hint').textContent=tr('暂时无法读取镜像，请刷新。','Could not load images. Refresh to retry.')
  }finally{loading=false;offerTools()}
 }
 async function build(withBlender:boolean){
  const item=choice(),pinned=field('revision').value
  if(!item||building||loading||failed||!wantsTools()||pinned&&pinned!==item.revision)return
  const add=missing(item)
  add.blender=withBlender&&add.blender
  if(!add.managers&&!add.gpu&&!add.blender)return
  const before=selection()
  building=true
  status.textContent=tr('正在准备并验证独立镜像，请稍候…','Preparing and checking a separate image…')
  offerTools()
  try{
   const result=await prepareImage(items,item,add)
   if(!panel.isConnected||panel.closest('dialog:not([open])'))return
   items=result.items
   const {name,revision}=result.image
   if(selection()!==before){
    images(field('image').value,field('revision').value)
    status.textContent=tr('已准备 '+name+'。设置已变化，保留你的选择。',name+' is ready. Your newer selection was kept.')
    return
   }
   images(name,revision)
   dirty=true
   status.textContent=tr('已选用 '+name+'，保存设置后生效。','Selected '+name+'. Save to apply.')
   field('revision').dispatchEvent(new Event('change',{bubbles:true}))
  }catch(error){
   failed=true
   status.textContent=error instanceof Error?error.message:tr('请刷新镜像后重试。','Refresh images before retrying.')
  }finally{building=false;offerTools()}
 }
 prepare.onclick=()=>void build(false)
 blender.onclick=()=>void build(true)
 reload.onclick=()=>void loadImages()
 fill(initial)
 panel.ontoggle=()=>{if(panel.open&&!loaded&&!failed)void loadImages()}
 panel.oninput=ev=>{
  dirty=true
  if(ev.target===field('agents'))field('concurrency').value=String(Math.min(8,Math.max(1,Number(field('agents').value)+1)))
  show()
 }
 panel.onchange=ev=>{
  dirty=true
  if(!building&&!failed)status.textContent=''
  if(ev.target===field('image'))images(field('image').value)
  show()
 }
 const preset=(id:Preset)=>{
  const profile=presetProfile(id)
  if(profile.packages&&field('hosts').value.trim())profile.package_hosts=field('hosts').value.trim().split(/\s+/)
  fill({...profile,image:field('image').value,revision:field('revision').value||undefined})
  dirty=true
 }
 field('host-reset').onclick=()=>{dirty=true;field('hosts').value=packageHosts.join('\n')}
 field('team').onclick=()=>preset('autonomous')
 field('studio').onclick=()=>preset('all_allow')
 field('defaults').onclick=()=>{dirty=true;fill()}
 const value=()=>{
  if(building)throw Error(tr('请等待镜像验证完成后再保存。','Wait for image verification before saving.'))
  if(!dirty)return initial&&commandProfile(initial,direct)
  const n=(id:string)=>Number(field(id).value)
  const hosts=[...new Set(field('hosts').value.trim().toLowerCase().split(/\s+/).filter(Boolean))]
  if(direct&&field('packages').checked&&!hosts.length)throw Error(tr('请填写软件源或恢复默认值','Enter package sources or restore the defaults'))
  const v:Compute={package_hosts:field('packages').checked?hosts:undefined,gpu_access:field('direct-gpu').checked||undefined,workspace_cli:field('cli').checked||undefined,
   prepare_tools:prepareTools&&field('packages').checked||undefined,
   packages:field('packages').checked||undefined,memory_gib:n('memory'),cpu_percent:field('mode').value==='free'?0:Math.round(n('cores')*100),
   cpu_auto:field('mode').value==='auto'||undefined,disk_mib:n('disk'),gpu:field('gpu').value as Device,
   vram_mib:field('vram').disabled?0:n('vram'),image:field('image').value,revision:field('revision').value||undefined,
   agents:{max_threads:n('agents'),max_depth:n('depth'),concurrency:n('agents')?n('concurrency'):1}}
  return commandProfile(v,direct)
 }
 const execution=(allow:boolean)=>{if(direct!==allow){direct=allow;show()}}
 const workspaceCli=()=>direct&&field('cli').checked
 const teamEnabled=()=>Number(field('agents').value)>0
 const allEnabled=()=>workspaceCli()&&field('packages').checked&&field('direct-gpu').checked&&teamEnabled()&&field('gpu').value!=='off'
 return {value,preset,execution,workspaceCli,allEnabled,teamEnabled}
}
