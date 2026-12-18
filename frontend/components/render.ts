import {locale} from './i18n.js'
import {escapeHTML as e} from './readable.js'
import {post,type Data,type Detail} from './protocol.js'

type Dialog=(title:string,html:string)=>void
type Metrics={gpu_name?:string,vram_total_mib?:number,vram_used_mib?:number,vram_free_mib?:number,utilization?:number}
type Report={engine?:'CPU'|'OPTIX'|'CUDA',device?:string,telemetry?:Metrics,
 mode?:'cpu'|'gpu'|'hybrid',fallback?:string,error?:string}
type Render=Report&{id:string,status:'running'|'completed'|'cancelled'|'failed',scene:string,
 source:'input'|'output',frame:number,width:number,height:number,samples:number,
 sha256?:string,progress:number,bytes?:number,vram_mib?:number}
type Listing={enabled:boolean,reason?:string,inputs:string[],outputs:string[],confirmed:boolean,
 current?:Render,history:Render[],reply:number,revision:number,gpu:string}
const tr=(zh:string,en:string)=>locale()==='zh'?zh:en
const messages:Record<string,[string,string]>={
 disabled:['请在任务资源中启用渲染。','Enable rendering in task resources.'],
 restricted:['需要允许在隔离副本内自动执行，并允许回收成果。','Allow automatic execution in the isolated copy and export of artifacts.'],
 stale:['授权、任务或运行进程已变化。请刷新后核对。','The grant, task or process changed. Refresh and check its status.'],
 unconfirmed:['确认并启动任务后即可渲染。','Confirm and launch the task to start a render.'],
 unavailable:['当前任务状态或资源额度暂时无法启动渲染。','Check task status and available resource limits.'],
 wsl:['请检查 WSL2、systemd 用户服务和沙箱。','Check WSL2, the systemd user service and the sandbox.'],
 image:['镜像或指定版本不可用。','The requested image or revision is unavailable.'],
 blender:['镜像缺少可用的 Blender Cycles，建议安装官方版。','Install a Blender build with Cycles in this image. The official build is recommended.'],
 driver:['未检测到 WSL 的 NVIDIA 驱动或设备。','No NVIDIA device or driver detected in WSL.'],
 gpu:['未找到可用的 Cycles GPU 后端。','No compatible Cycles GPU backend was found.'],
 gpu_error:['GPU 初始化或渲染失败。','GPU initialization or rendering failed.'],
 vram:['显存不足或超过软预算。','Insufficient VRAM or the soft budget was exceeded.'],
 busy:['设备或本任务正在渲染。','The device or task already has an active render.'],
 capacity:['总预算不足。渲染与运行中的终端分别预留资源，请调整预算或稍后重试。','The shared budget is full. Rendering and the active terminal reserve resources separately. Adjust the budget or retry later.'],
 scene:['请检查 .blend 格式、场景相机和资源是否已打包。','Check the .blend format, camera and packed scene assets.'],
 disk:['WSL 临时磁盘空间不足。','Insufficient temporary disk space in WSL.'],
 timeout:['渲染已超时。','The render timed out.'],
 render:['渲染未完成，请检查场景或镜像。','Render failed. Check the scene and image.'],
 output:['PNG 尺寸或完整性校验未通过。','The PNG size or integrity check failed.'],
 cancelled:['已取消渲染。','Render cancelled.']
}
const message=(key?:string)=>key&&messages[key]?tr(...messages[key]):''
const status=(r:Render)=>({running:tr('渲染中','Rendering'),completed:tr('已完成','Completed'),
 failed:tr('失败','Failed'),cancelled:tr('已取消','Cancelled')})[r.status]
const mode=(s?:string)=>s==='hybrid'?tr('混合','Hybrid'):s==='gpu'?'GPU':s==='cpu'?'CPU':''
const size=(n:number)=>n>=1024?(n/1024).toFixed(1)+' GiB':n+' MiB'
const fileSize=(bytes:number)=>bytes<1024?bytes+' B':bytes<1048576?(bytes/1024).toFixed(1)+' KiB':(bytes/1048576).toFixed(1)+' MiB'

function metrics(r:Report){
 const m=r.telemetry
 const usage=[m?.gpu_name&&!r.device?.includes(m.gpu_name)?m.gpu_name:undefined,
  m?.vram_used_mib===undefined?undefined:tr('显存已用 ','VRAM used ')+size(m.vram_used_mib)+
   (m.vram_total_mib?' / '+size(m.vram_total_mib):''),
  m?.utilization===undefined?undefined:tr('GPU 利用率 ','GPU utilization ')+m.utilization+'%'].filter(Boolean).join(' · ')
 const device=[r.device,r.engine==='CPU'?undefined:r.engine,r.mode==='hybrid'?mode(r.mode):undefined].filter(Boolean).join(' · ')
 return (device?'<p><strong>'+e(device)+'</strong></p>':'')+(usage?'<p>'+e(usage)+'</p>':'')+
  (r.fallback?'<p class="alert">'+e(tr('已切换到 CPU。','Switched to CPU. ')+message(r.fallback))+'</p>':'')+
  (r.error?'<p class="alert">'+e(message(r.error))+'</p>':'')
}
function card(r:Render,history=false){
 const running=r.status==='running'
 const html='<strong>'+e(status(r))+'</strong> · '+e(r.scene)+' · '+tr('第 ','Frame ')+r.frame+tr(' 帧','')+
  ' · '+r.width+' × '+r.height
 return '<div class="scopeCard"><p>'+html+'</p>'+
  (history?'':metrics(r))+
  (running?'<div class="row"><progress max="100" value="'+r.progress+'" aria-label="'+tr('渲染进度','Render progress')+'"></progress>'+
   '<small>'+r.progress+'%</small><button type="button" data-render-cancel="'+e(r.id)+'">'+tr('取消渲染','Cancel render')+'</button></div>':'')+
  (r.sha256&&r.status==='completed'?'<div class="wrap"><button type="button" data-render-file="'+e(r.id)+'">'+tr('下载 PNG','Download PNG')+
   '</button><small>'+fileSize(r.bytes??0)+'</small></div>':'')+'</div>'
}

async function download(job_id:string,item:Render){
 if(!item.sha256||item.status!=='completed')throw Error(message('output'))
 const response=await fetch('./renderFile',{method:'POST',credentials:'same-origin',redirect:'error',mode:'same-origin',
  headers:{'Content-Type':'application/json'},body:JSON.stringify({job_id,id:item.id,sha256:item.sha256}),signal:AbortSignal.timeout(90000)})
 if(!response.ok||response.headers.get('content-type')!=='application/octet-stream')throw Error(message('output'))
 const data=await response.arrayBuffer()
 const digest=[...new Uint8Array(await crypto.subtle.digest('SHA-256',data))].map(v=>v.toString(16).padStart(2,'0')).join('')
 if(data.byteLength!==item.bytes||digest!==item.sha256)throw Error(message('output'))
 const url=URL.createObjectURL(new Blob([data],{type:'image/png'}))
 const a=document.createElement('a')
 a.href=url;a.download='frame-'+item.frame+'-'+item.id.slice(0,8)+'.png'
 a.click()
 setTimeout(()=>URL.revokeObjectURL(url),60000)
}

export async function renderDialog(d:Detail,dialog:Dialog){
 const job_id=d.job_id
 const call=<T>(op:string,params:Data={})=>post<T>('action',{action:'local_render',op,job_id,...params})
 const data=await call<Listing>('list')
 const scenes=[...data.outputs.map(name=>({name,source:'output'})),...data.inputs.map(name=>({name,source:'input'}))]
 const intro=data.gpu==='auto'?tr('自动选择 NVIDIA 显卡','Auto-select NVIDIA GPU'):data.gpu==='hybrid'?
  tr('CPU + GPU 混合','CPU + GPU hybrid'):data.gpu.toUpperCase()
 const startable=data.confirmed&&scenes.length>0&&data.enabled
 dialog(tr('场景渲染','Scene rendering'),'<section id="renderDesk"><h2>Blender · Cycles</h2>'+
  (!data.enabled?'<p>'+e(message(data.reason))+'</p>':
   '<div class="wrap"><strong>'+e(intro)+'</strong><button type="button" id="renderProbe">'+tr('检测设备','Check device')+'</button></div>'+
   '<div id="renderDevice" aria-live="polite"></div>'+
   '<p>'+tr('仅渲染已打包的单个 .blend。','Render one packed .blend file.')+
   (data.gpu==='cpu'?'':tr('显存按整卡采样，超预算或 GPU 不可用时切回 CPU。',
    ' VRAM is sampled across the device. Rendering falls back to CPU if GPU access fails or the budget is exceeded.'))+'</p>'+
   (!data.confirmed?'<p>'+e(message('unconfirmed'))+'</p>':'')+
   (!scenes.length?'<p>'+tr('请先导入 .blend，或等待当前任务回收场景。','Import a .blend file or wait for a scene export.')+'</p>':'')
  )+(startable?
   '<fieldset id="workSetup"><label>'+tr('场景','Scene')+'<select id="renderScene">'+scenes.map((s,i)=>
    '<option data-user-content value="'+i+'">'+(s.source==='input'?tr('原始副本','Input'):tr('最新成果','Output'))+' · '+e(s.name)+'</option>').join('')+'</select></label>'+
   '<div class="workFormRow"><label>'+tr('帧号','Frame')+'<input id="renderFrame" type="number" min="1" max="1048574" value="1" required></label>'+
   '<label>'+tr('采样数','Samples')+'<input id="renderSamples" type="number" min="1" max="512" value="64" required></label></div>'+
   '<div class="wrap"><select id="renderSize" aria-label="'+tr('分辨率','Resolution')+'">'+[720,1080,2160].map(s=>'<option value="'+s+'">'+(s*16/9)+' × '+s+'</option>').join('')+'</select>'+
   '<button type="button" id="renderStart" class="primary">'+tr('渲染一帧','Render frame')+'</button></div></fieldset>':'')+
  '<div id="renderError" role="alert"></div><div id="renderState" aria-live="polite"></div><div id="renderHistory"></div></section>')
 const root=document.getElementById('renderDesk')!
 const field=<T extends HTMLElement>(name:string)=>root.querySelector<T>('#render'+name)!
 const start=field<HTMLButtonElement>('Start'),probe=field<HTMLButtonElement>('Probe')
 let current=data.current,pending=false,timer=0
 const entries=new Map(data.history.map(row=>[row.id,row]))
 const active=()=>root.isConnected&&root.closest('dialog')?.open
 function display(){
  if(start)start.disabled=pending||current?.status==='running'
  if(probe)probe.disabled=pending||current?.status==='running'
  if(current)entries.set(current.id,current)
  field('State').innerHTML=current?card(current):''
  const old=[...entries.values()].filter(v=>v.status==='completed'&&v.id!==current?.id)
  field('History').innerHTML=old.length?'<details><summary>'+tr('此前的渲染','Previous renders')+'</summary>'+old.map(r=>card(r,true)).join('')+'</details>':''
  window.clearTimeout(timer)
  if(current?.status==='running'&&!pending)timer=window.setTimeout(async()=>{
   if(!active())return
   const operation_id=current!.id
   try{
    const reply=await call<{current?:Render}>('status',{operation_id})
    if(active()&&!pending&&current?.id===operation_id&&current.status==='running'){
     current=reply.current;display()
    }
   }catch{field('Error').textContent=tr('暂未取得进度，请重新打开面板。','Progress unavailable. Reopen this panel.')}
  },1500)
 }
 async function run(fn:()=>Promise<void>){
  if(pending)return
  pending=true;field('Error').textContent='';display()
  try{await fn()}
  catch(err){field('Error').textContent=err instanceof Error?err.message:message('unavailable')}
  finally{pending=false;if(active())display()}
 }
 if(probe)probe.onclick=()=>void run(async()=>{
  field('Device').textContent=tr('正在检测…','Checking…')
  const result=await call<Report>('probe')
  field('Device').innerHTML=metrics(result)
 })
 if(start)start.onclick=()=>void run(async()=>{
  const input=(name:string)=>field<HTMLInputElement>(name)
  if(!input('Frame').reportValidity()||!input('Samples').reportValidity())return
  const scene=scenes[Number(input('Scene').value)],height=Number(input('Size').value)
  const result=await call<Render>('start',{scene:scene.name,source:scene.source,height,width:height*16/9,
   samples:input('Samples').valueAsNumber,frame:input('Frame').valueAsNumber,operation_id:crypto.randomUUID(),
   revision:data.revision,reply:data.reply})
  if(result.error)throw Error(message(result.error))
  current=result
 })
 root.onclick=event=>{
  const target=(event.target as Element).closest('button')
  if(!target)return
  const {renderCancel,renderFile}=target.dataset
  if(renderCancel)void run(async()=>{current=await call<Render>('cancel',{operation_id:renderCancel})})
  if(renderFile)void run(async()=>download(job_id,entries.get(renderFile)!))
 }
 display()
}
