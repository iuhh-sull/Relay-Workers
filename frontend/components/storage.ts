import {post,type StorageSummary} from './protocol.js'
import {btn,e,pairs,pre} from './view.js'
import {t} from './i18n.js'
import {fileProgress} from './file-progress.js'

type Dialog=(name:string,fields:string,action?:string,submit?:(v:Record<string,string>)=>Promise<void>)=>void
type Settings=StorageSummary&{version:number;distro:string;effective_distro:string;windows:boolean;distros:string[]
  overridden:boolean;free_bytes:number;control:string;runtime:string}
type Preview={preview:string;move:boolean;folder:string;previous:string;bytes:number;files:number;free_bytes:number}
export function storageNotice(summary?:StorageSummary){
  if(!summary?.fallback)return ''
  const why=summary.fallback==='occupied'?'D 盘默认目录已有内容，原文件保持不变。':
    summary.fallback==='space'?'D 盘可用空间不足。':'D 盘不可用，或无法创建私有任务目录。'
  return '<p class="alert">'+e(t(why))+' '+e(t('当前使用'))+' <code>'+e(summary.folder)+'</code></p>'
}
function size(bytes:number){
  if(bytes<1024)return bytes+' B'
  const n=Math.min(Math.floor(Math.log(bytes)/Math.log(1024)),4)
  return (bytes/1024**n).toFixed(1)+' '+['B','KiB','MiB','GiB','TiB'][n]
}
export async function pickStorageFolder(){
  const input=document.querySelector<HTMLInputElement>('#storagePath')
  if(!input)return
  const result=await post<{folder:string}>('storage',{op:'pick'})
  if(result.folder&&input.isConnected){
    input.value=result.folder
    input.dispatchEvent(new Event('input'))
  }
}
export async function storageDialog(dialog:Dialog,refresh:()=>void){
  const info=await post<Settings>('storage',{op:'get'})
  const wsl=info.windows?`<h3>WSL 镜像和下载缓存</h3>
    <p>助手共用发行版里的只读镜像。每单工作目录和临时目录用内存，结束后释放。更改任务目录不会移动 WSL 虚拟磁盘。</p>
    <label>使用的发行版<input name="distro" maxlength="127" placeholder="跟随 WSL 默认发行版" value="${e(info.distro)}" list="storageDistros" autocomplete="off"></label>
    <datalist id="storageDistros">${info.distros.map(name=>'<option value="'+e(name)+'"></option>').join('')}</datalist>
    ${info.overridden?'<p class="issue">当前由 RELAY_WSL_DISTRO 指定 '+e(info.effective_distro)+'，该值优先于这里的设置。</p>':''}
    <details><summary>在其他盘新建专用 WSL 发行版</summary>
    <p>以下命令只供复制，可单独填写新发行版的安装路径。请先用 wsl.exe --help 确认支持 --name 和 --location。选用未占用的名称和空目录。</p>
    <label>新发行版安装路径<input id="wslInstallPath" maxlength="240" autocomplete="off"></label>
    <div id="wslInstallCommand">${pre('')}</div><p>在 PowerShell 运行命令并完成 Ubuntu 用户初始化。然后在上方填写 RelayWorkers，保存后从解压目录运行 SetupSandbox。</p>
    ${pre('.\\manage.ps1 -Action SetupSandbox -Groups base')}</details>`:''
  dialog('保存位置与 WSL',`${storageNotice(info)}${pairs([['当前目录',info.folder],['可用空间',size(info.free_bytes)]])}
    <label>任务数据目录<input id="storagePath" name="folder" required maxlength="2048" value="${e(info.folder)}" autocomplete="off"></label>
    ${info.windows?btn('pickStorage','选择磁盘或文件夹'):''}
    <p>选择新目录或空目录。任务库、快照、收件目录、成果、网关和监测记录会一起复制。请用仅自己可访问的本地磁盘，避开同步和共享文件夹。</p>
    ${wsl}<details><summary>保留在原位置的内容</summary><p>本机凭据、加密密钥、配置和插件注册保持原位。迁移成功后保留原数据，请核对新目录后再处理旧副本。</p>
    ${pairs([['控制目录',info.control],['工作台运行目录',info.runtime]])}</details>`,'预览更改',async fields=>{
    const args={expected_version:info.version,folder:fields.folder.trim(),distro:(fields.distro??info.distro).trim()}
    const plan=await fileProgress('正在检查可用空间和待迁移文件…',()=>post<Preview>('storage',{op:'preview',...args}))
    if(!plan.move&&info.distro===args.distro)throw Error('保存位置没有变化')
    dialog('核对保存位置',pairs([['当前目录',plan.previous],['新目录',plan.folder],['目标盘可用',size(plan.free_bytes)],
     ['预计复制',plan.move?plan.files+' 个文件 · '+size(plan.bytes):'仅更改发行版'],
     ...(info.windows?[['生效发行版',info.overridden?info.effective_distro:args.distro||'跟随 WSL 默认']] as [string,string][]:[])])+
     '<p>确认后请等待校验完成。迁移期间暂停修改任务与收件目录，原数据保留。不会移动或新建任何发行版。</p><p id="storageProgress" role="status"></p>'+
     btn('storage','返回设置'),plan.move?'复制并切换':'保存发行版',async()=>{
      const progress=document.getElementById('storageProgress')!
      progress.textContent=t(plan.move?'正在复制并校验文件，请保持当前页面打开。':'正在保存…')
      const bar=document.createElement('progress')
      bar.setAttribute('aria-label',progress.textContent)
      progress.append(bar)
      try{
        const done=await post<{folder:string}>('storage',{op:'apply',...args,preview:plan.preview})
        dialog('保存位置已更新',pairs([['生效目录',done.folder]])+
          (plan.move?'<p>已完成复制和校验。原数据保留，原控制目录仍在使用，请勿整目录删除。</p>':'')+
          (info.distro!==args.distro?'<p>请确认选中的发行版已经运行 SetupSandbox，再检查本机环境。</p>':'')+
          btn('storage','查看保存位置'))
        refresh()
      }finally{progress.textContent=''}
    })
  })
  if(info.windows){
    const input=document.querySelector<HTMLInputElement>('#storagePath')!
    const install=document.querySelector<HTMLInputElement>('#wslInstallPath')!
    const output=document.querySelector('#wslInstallCommand pre')!
    let custom=false
    const update=()=>{
      const drive=/^([a-z]):[\\/]/i.exec(input.value.trim())?.[1]
      if(!custom)install.value=drive?drive.toUpperCase()+':\\WSL\\RelayWorkers':''
      const value=install.value.trim().replaceAll('/','\\')
      const usable=/^[a-z]:\\.+/i.test(value)&&!/[<>:"|?*'\u2018\u2019\u201a\u201b\x00-\x1f]/.test(value.slice(2))&&
        !value.slice(3).split('\\').some(p=>!p||/[. ]$/.test(p))
      output.textContent=usable?"wsl.exe --install -d Ubuntu-24.04 --name RelayWorkers --location '"+value+"'":t('请输入本机盘符和新的独立目录。')
    }
    install.oninput=()=>{custom=!!install.value;update()}
    input.oninput=update
    update()
  }
}
