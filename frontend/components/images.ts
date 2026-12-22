import {action,UnconfirmedResponse,type Data} from './protocol.js'
import {locale} from './i18n.js'
import {e} from './view.js'
import {ubuntuPackage,pypiLock,pypiSpec} from '../../shared/images.js'

type Dialog=(title:string,html:string)=>void
export type ImageChoice={name:string,revision:string,cli:string,previous?:string,packages:string[],wheels:string[],blender?:string,
  package_managers:boolean,gpu_mounts?:boolean,installed_packages?:string[],pypi:string[]}
export type Catalog={available:boolean,items:ImageChoice[],versions:string[],recommended_cli:string,recommended_blender:string,
  wheels:Record<string,string>,cached_cli:string[],cached_blender:string[],cached_wheels:string[],cache_bytes:number,
  updates?:{latest_cli?:string,latest_blender?:string},applied_revision?:string,resolved?:string[]}
const tr=(zh:string,en:string)=>locale()==='en'?en:zh
const managers=['python3-pip','python3-venv','nodejs','npm']
const errors:Record<string,[string,string]>={
  arguments:['请核对镜像名、软件包和版本。','Check the image name, packages and versions.'],
  blender:['Blender 安装或自检失败，请检查 WSL 空间和下载连接。','Blender setup or checks failed. Check WSL storage and downloads.'],
  build:['构建未完成，请检查 WSL 的可用空间和网络。','Build failed. Check WSL storage and network access.'],
  busy:['已有镜像正在构建，请稍后刷新。','Another build is in progress. Refresh later.'],
  cache:['本机缓存不全，可关闭仅用缓存后再试。','Some files are missing from the cache. Turn off offline mode to retry.'],
  checksum:['下载包校验失败，当前镜像未替换。','Archive verification failed. The active image is unchanged.'],
  cli:['该 CLI 版本尚未验证。','This CLI version has not passed compatibility checks.'],
  conflict:['所选软件与基础镜像有冲突，请另选基础镜像。','Package conflict. Select a different base image.'],
  duplicate:['操作编号已用于其他更新，请刷新。','This operation ID was already used. Refresh the list.'],
  interrupted:['构建曾中断，请先刷新核对当前版本。','A previous build was interrupted. Check the active revision before retrying.'],
  missing:['先在所选 WSL 中完成沙箱安装。','Install the sandbox in the selected WSL distribution first.'],
  network:['下载未完成，当前镜像未替换。请核对所选 WSL 的直连或代理连接，再刷新镜像列表。','The download failed. Your active image is unchanged. Check direct or proxy access in the selected WSL distribution, then refresh the image list.'],
  proxy:['代理要求认证，当前镜像未替换。请在所选 WSL 中核对代理授权，再刷新镜像列表。','The proxy requires authentication. Your active image is unchanged. Check proxy access in the selected WSL distribution, then refresh the image list.'],
  package:['请核对 Ubuntu 包名。每个镜像最多添加 128 项。','Check Ubuntu package names. An image can have up to 128 additions.'],
  previous:['暂无可回退的版本。','No previous revision is available.'],
  probe:['启动或功能自检失败，当前镜像保持不变。','Startup or feature checks failed. The active image is unchanged.'],
  pypi:['找不到可校验的纯 Python 包。请核对包名、版本及 PyPI 连接。','No verifiable pure Python wheel found. Check the name, version and PyPI connection.'],
  python:['请检查镜像内的 Python 和 WSL 安全解包支持。','Check Python in the image and safe archive extraction support in WSL.'],
  revision:['镜像版本已变化，请先刷新。','The image has changed. Refresh before continuing.'],
  source:['软件源校验未通过。','Package source verification failed.'],
  ubuntu:['请确认 Ubuntu 包名、签名源和网络可用。','Check Ubuntu package names, signed sources and network access.'],
  unavailable:['尚未确认结果，请先刷新镜像列表。','Result unknown. Refresh the image list before retrying.'],
  wheel:['仅支持可安全解包的 py3-none-any 纯 Python 包。','Only py3-none-any wheels suitable for safe extraction are supported.']
}
const option=(key:string,text:string,chosen=false)=>'<option data-user-content value="'+e(key)+'"'+(chosen?' selected':'')+'>'+e(text)+'</option>'
const rpc=async (params:Data)=>{
 const result=await action('local_images',params).catch(error=>{
  if(error instanceof UnconfirmedResponse)throw Error(tr(...errors.unavailable))
  throw error
 })
 if(result.error_code)throw Error(tr(...(errors[String(result.error_code)]??errors.build)))
 return result as Catalog
}
export const imageCatalog=()=>rpc({op:'list'})

export const hasBlender=(image:ImageChoice)=>!!image.blender||(image.installed_packages??image.packages).includes('blender')

// Branch from the current revision into an unused name. Neither the default
// image nor a revision selected in another task should move under that task.
export async function prepareImage(items:ImageChoice[],source:ImageChoice,add:{managers:boolean,gpu:boolean,blender:boolean}){
 let name='',index=1
 do{
  const suffix=(add.blender?'-cycles':'-tools')+(index===1?'':index)
  name=source.name.slice(0,32-suffix.length)+suffix
  index++
 }while(items.some(i=>i.name===name))
 const packages=add.managers?managers.filter(p=>!source.installed_packages?.includes(p)):[]
 if(add.blender)packages.push('blender-official')
 // A plain clone also prepares the GPU mount points without installing a driver.
 const result=await rpc({op:'build',name,expected_revision:'',from:source.name,from_revision:source.revision,
  cli:source.cli,packages,operation_id:crypto.randomUUID(),confirmed:true})
 const image=result.items.find(i=>i.name===name&&i.revision===result.applied_revision)
 if(!image||!result.applied_revision||image.cli!==source.cli||add.managers&&!image.package_managers||
    add.gpu&&!image.gpu_mounts||add.blender&&!hasBlender(image))throw Error(tr(...errors.unavailable))
 return {items:result.items,image}
}

export async function imagesDialog(dialog:Dialog,refresh:()=>void){
 const data=await imageCatalog()
 const title=tr('工具镜像与依赖','Tool images & packages')
 if(!data.available||!data.items.length){
  dialog(title,'<p>'+tr('请先在 Windows 上安装 WSL 沙箱，再建立独立镜像。','Install the WSL sandbox on Windows before creating an image.')+'</p>')
  return
 }
 const choose=tr('新建独立镜像','New image')
 const label=(item:ImageChoice)=>[item.name,'CLI '+item.cli,item.blender?'Blender '+item.blender:''].filter(Boolean).join(' · ')
 const list=(catalog:Catalog)=>catalog.items.map(i=>option(i.name,label(i))).join('')
 const actionButton=(id:string,text:string,primary=false)=>'<button type="button" id="'+id+'"'+(primary?' class="primary"':'')+'>'+text+'</button>'
 dialog(title,`<section id="imagesManager">
  <p>${tr('镜像是可重复使用的隔离工具环境。更新通过自检后才切换，运行中的任务仍用原版本。','An image is a reusable isolated tool environment. Updates activate only after local checks. Running tasks keep their version.')}</p>
  <div class="wrap">${actionButton('imageCheck',tr('检查更新','Check updates'))}
    ${actionButton('imageReload',tr('刷新列表','Refresh list'))}</div>
  <p id="imageUpdates" aria-live="polite"></p>
  <label>${tr('要使用的环境','Tool environment')}<select id="imageSource">${list(data)}</select></label>
  <small id="imageCurrent" data-user-content></small>
  <div class="wrap">${actionButton('imageUpgrade',tr('一键更新','Update image'))}
    ${actionButton('imageBack',tr('回退上版','Roll back'))}</div>
  <small>${tr('一键更新会检查已签名的系统包并使用本版兼容的 CLI。回退只切换选中的镜像。','Update refreshes signed system packages and uses a compatible CLI. Rollback affects only this image.')}</small>
  <h3>${tr('按需安装','Add tools')}</h3>
  <label>${tr('保存位置','Destination')}<select id="imageMode">
    ${option('new',choose)}${option('same',tr('更新当前环境','Update this environment'))}</select></label>
  <label id="imageNameLabel">${tr('新镜像名称','Image name')}
    <input id="imageName" maxlength="32" placeholder="studio" autocomplete="off"></label>
  <label>${tr('Codex CLI 版本','Codex CLI version')}<select id="imageCLI"></select></label>
  <label class="ack"><input type="checkbox" id="imageManagers">${tr('包管理器','Package managers')} · pip, venv, Node.js, npm</label>
  <small id="imageManagersHint"></small>
  <label class="ack"><input type="checkbox" id="imageBlender">Blender ${e(data.recommended_blender)} · ${tr('官方 Linux 构建','Official Linux build')}</label>
  <details><summary>${tr('更多软件与依赖','Packages & dependencies')}</summary>
   <label>${tr('Ubuntu 软件包，空格或逗号分隔','Ubuntu packages, separated by spaces or commas')}
    <input id="imageApt" placeholder="ffmpeg jq ninja-build" autocomplete="off"></label>
   <p>${tr('使用 Ubuntu 官方签名源。勾选的 Python 包从 PyPI 获取并核对 SHA-256。','Uses signed Ubuntu sources. Selected Python wheels come from PyPI with pinned SHA-256 hashes.')}</p>
   ${Object.entries(data.wheels).map(([name,v])=>'<label class="ack"><input type="checkbox" value="'+e(name)+'" data-wheel>'+e(name+' '+v)+'</label>').join('')}
   <label>${tr('其他 PyPI 纯 Python 包，每行一个','Other pure Python packages from PyPI, one per line')}
    <textarea id="imagePyPI" rows="3" maxlength="3800" spellcheck="false" placeholder="six==1.17.0&#10;click"></textarea></label>
   <small>${tr('安装时自动锁定版本和 SHA-256。只支持 py3-none-any，依赖项须另列。也可粘贴带 --hash=sha256 的锁定清单。','Install automatically pins versions and SHA-256. Only py3-none-any wheels are supported. List dependencies separately or paste pins with --hash=sha256.')}</small>
   <div class="wrap">${actionButton('imageResolve',tr('预览锁定版本','Preview pinned versions'))}</div>
   <details id="imagePins"><summary>${tr('已安装的 PyPI 清单','Installed PyPI pins')}</summary>
    <textarea id="imageLocked" data-user-content rows="4" readonly></textarea></details>
  </details>
  <label class="ack"><input type="checkbox" id="imageOffline">${tr('仅用本机缓存，不联网','Use only local cache')}</label>
  <small id="imageCache"></small>
  <p>${tr('镜像安装由构建器访问指定软件源。任务中的依赖下载按工作区白名单单独授权。','The image builder uses its own registries. Task downloads require separate approval in the workspace.')}</p>
  <div class="wrap">${actionButton('imageInstall',tr('创建镜像','Create image'),true)}</div>
  <p id="imageMessage" aria-live="polite" role="status"></p>
 </section>`)
 const root=document.getElementById('imagesManager')!
 const field=<T extends HTMLElement=HTMLInputElement>(id:string)=>root.querySelector<T>('#image'+id)!
 const select=(id:string)=>field<HTMLSelectElement>(id)
 const source=select('Source'),cli=select('CLI'),mode=select('Mode')
 const status=field<HTMLElement>('Message')
 const wheelInputs=Array.from(root.querySelectorAll<HTMLInputElement>('[data-wheel]'))
 let current=data
 const selected=()=>current.items.find(i=>i.name===source.value)!
 const creating=()=>mode.value==='new'
 const lock=(busy:boolean)=>{
  for(const el of root.querySelectorAll<HTMLButtonElement|HTMLInputElement|HTMLSelectElement|HTMLTextAreaElement>('input,select,button,textarea'))el.disabled=busy
  if(!busy){
   const choice=selected()
   field<HTMLButtonElement>('Back').disabled=!choice.previous
   field<HTMLButtonElement>('Check').disabled=field('Offline').checked
   field<HTMLButtonElement>('Resolve').disabled=field('Offline').checked
   field('Managers').disabled=choice.package_managers
   field('Blender').disabled=!!choice.blender
   for(const el of wheelInputs)el.disabled=choice.wheels.includes(el.value)
  }
 }
 function changeMode(){
  field<HTMLElement>('NameLabel').hidden=!creating()
  field<HTMLButtonElement>('Install').textContent=creating()?tr('创建镜像','Create image'):tr('安装并验证','Install & verify')
 }
 function show(){
  const choice=selected()
  const extras=[...choice.packages,...choice.wheels,...choice.pypi.map(line=>line.split(' ')[0])].join(', ')
  field<HTMLElement>('Current').textContent=[choice.revision,extras].filter(Boolean).join(' · ')
  field('Blender').checked=!!choice.blender
  field('Managers').checked=choice.package_managers
  field<HTMLElement>('ManagersHint').textContent=choice.package_managers?tr('已安装','Installed'):
   tr('旧镜像可勾选补齐。任务联网权限另行设置。','Select to add these tools to older images. Task network access is configured separately.')
  for(const el of wheelInputs)el.checked=choice.wheels.includes(el.value)
  cli.innerHTML=current.versions.map(v=>option(v,v,v===choice.cli)).join('')
  field('Apt').value=''
  field<HTMLTextAreaElement>('PyPI').value=''
  field<HTMLElement>('Pins').hidden=!choice.pypi.length
  field<HTMLTextAreaElement>('Locked').value=choice.pypi.join('\n')
  const cache=[...current.cached_cli.map(v=>'CLI '+v),...current.cached_blender.map(v=>'Blender '+v),...current.cached_wheels]
  field<HTMLElement>('Cache').textContent=tr('已缓存 ','Cache ')+(current.cache_bytes/1048576).toFixed(1)+' MiB'+(cache.length?' · '+cache.join(', '):'')
  field('Name').value=current.items.some(i=>i.name==='studio')?'':'studio'
  changeMode()
  lock(false)
 }
 const resolvePins=async()=>{
  const textarea=field<HTMLTextAreaElement>('PyPI')
  const lines=[...new Set(textarea.value.split(/\r?\n/).map(line=>line.trim().toLowerCase()).filter(Boolean))]
  const missing=lines.filter(line=>!pypiLock.test(line))
  if(lines.length>16||missing.some(line=>!pypiSpec.test(line)))
   throw Error(tr('每行填包名、包名==版本或带哈希的锁定项，最多 16 行。','Enter a name, name==version, or a pin with a hash per line. Up to 16 lines.'))
  if(!missing.length)return lines
  if(field('Offline').checked)throw Error(tr('仅用缓存时请粘贴带哈希的锁定项。','Offline mode requires pins with hashes.'))
  const {resolved}=await rpc({op:'resolve',pypi:missing})
  if(!resolved||resolved.length!==missing.length)throw Error(tr(...errors.pypi))
  const pins=[...lines.filter(line=>pypiLock.test(line)),...resolved]
  textarea.value=pins.join('\n')
  return pins
 }
 const apply=async(op:'check'|'list'|'update'|'install'|'rollback'|'resolve')=>{
  const choice=selected()
  const offline=field('Offline').checked
  let target=choice.name
  let request:Data={op}
  try{
   if(op==='resolve'){
    lock(true)
    status.textContent=tr('正在查询 PyPI…','Checking PyPI…')
    const pins=await resolvePins()
    status.textContent=pins.length?tr('已填入版本和校验值，尚未安装。','Versions and hashes filled in. Nothing installed yet.'):
     tr('请先输入 PyPI 包名。','Enter a PyPI package name first.')
    return
   }
   if(op==='install'||op==='update'||op==='rollback'){
    const copying=op==='install'&&creating()
    target=copying?field('Name').value.trim():choice.name
    if(!/^[a-z][a-z0-9_-]{0,31}$/.test(target)||copying&&current.items.some(i=>i.name===target))
     throw Error(tr('请用未使用的英文小写名称，可包含数字、短横线和下划线。','Use a new lowercase name. Digits, hyphens and underscores are allowed.'))
    request={op:op==='rollback'?'rollback':'build',name:target,
     expected_revision:copying?'':choice.revision,operation_id:crypto.randomUUID(),confirmed:true}
    if(op!=='rollback'){
     const names=op==='update'?[]:field('Apt').value.trim().split(/[\s,，]+/).filter(Boolean)
     if(op==='install'&&field('Blender').checked&&!choice.blender)names.push('blender-official')
     if(op==='install'&&field('Managers').checked&&!choice.package_managers)names.push(...managers)
     if(names.length>32||names.some(n=>!ubuntuPackage.test(n)))
      throw Error(tr('请确认 Ubuntu 包名，最多 32 项。','Check the Ubuntu package names. Choose up to 32.'))
     Object.assign(request,{from:choice.name,from_revision:choice.revision,offline,
       cli:op==='update'?current.recommended_cli:cli.value,refresh_packages:op==='update',
       packages:[...new Set(names)],wheels:op==='update'?[]:wheelInputs.filter(el=>el.checked&&!el.disabled).map(el=>el.value)})
    }
   }
   lock(true)
   if(op==='install'){
    status.textContent=tr('正在核对依赖…','Checking packages…')
    request.pypi=await resolvePins()
    if(!root.isConnected||!root.closest('dialog[open]'))return
   }
   status.textContent=op==='check'||op==='list'?tr('正在检查…','Checking…'):tr('正在准备并核验独立镜像，可继续使用原环境。','Preparing and checking a new revision. You can still use the active one.')
   status.scrollIntoView({block:'nearest'})
   const result=await rpc(request)
   if(!root.isConnected||!root.closest('dialog[open]'))return
   if(!result.items.length)throw Error(tr(...errors.missing))
   current=result
   if(op==='check'){
    const unknown=tr('未连接','Unavailable')
    field<HTMLElement>('Updates').textContent=tr('官方发布 ','Official releases ')+
     'CLI '+(current.updates?.latest_cli??unknown)+' · Blender '+(current.updates?.latest_blender??unknown)+
     tr('。安装候选 ',' · Install targets ')+ 'CLI '+current.recommended_cli+' · Blender '+current.recommended_blender
   }
   if(op!=='check'){
    source.innerHTML=list(current)
    if(current.items.some(i=>i.name===target))source.value=target
    if(op!=='list')mode.value='same'
    show()
   }
   status.textContent=op==='check'||op==='list'?'':tr('验证通过。请在任务资源设置中选择 ','Verified. In the task resource settings, select ')+target
   if(op!=='check'&&op!=='list')refresh()
  }catch(error){
   status.textContent=error instanceof Error?error.message:tr(...errors.unavailable)
  }finally{
   lock(false)
   if(root.isConnected&&status.textContent)status.scrollIntoView({block:'nearest'})
  }
 }
 field('Offline').onchange=()=>lock(false)
 source.onchange=()=>{status.textContent='';show()}
 mode.onchange=changeMode
 field<HTMLButtonElement>('Check').onclick=()=>void apply('check')
 field<HTMLButtonElement>('Reload').onclick=()=>void apply('list')
 field<HTMLButtonElement>('Resolve').onclick=()=>void apply('resolve')
 field<HTMLButtonElement>('Install').onclick=()=>void apply('install')
 field<HTMLButtonElement>('Upgrade').onclick=()=>void apply('update')
 field<HTMLButtonElement>('Back').onclick=()=>void apply('rollback')
 show()
}
