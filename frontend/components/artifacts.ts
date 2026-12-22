import {isRecord,action,type Detail} from './protocol.js'
import {btn,e,label,excludedNotice} from './view.js'
import {t} from './i18n.js'
import {fileProgress} from './file-progress.js'

const requestFile=(url:string,options:RequestInit)=>fileProgress('正在准备下载…',()=>fetch(url,options))
const downloadBytes=(res:Response,size:number)=>fileProgress('正在下载文件…',async report=>{
  if(!res.body)return res.arrayBuffer()
  // Use the validated manifest size as an allocation and streaming limit.
  const reader=res.body.getReader(),bytes=new Uint8Array(size)
  let offset=0
  try{
    for(;;){
      const next=await reader.read()
      if(next.done)break
      if(offset+next.value.byteLength>size){
        await reader.cancel().catch(()=>{})
        throw Error('文件长度与清单不符，已停止下载')
      }
      bytes.set(next.value,offset)
      offset+=next.value.byteLength
      report(offset,size,'bytes')
    }
  }finally{reader.releaseLock()}
  if(offset!==size)throw Error('文件长度与清单不符，已停止下载')
  return bytes.buffer
})

type Artifact=NonNullable<Detail['files']>[number]
export async function readArtifact(d:Detail,f:Artifact) {
  if(!Number.isSafeInteger(d.reply))throw Error('答复信息不完整，请重新读取变更')
  const proof=d.partial_manifest?{partial:true,manifest:d.partial_manifest,expected_version:d.event}:{}
  return checkedFile('artifact',{id:d.job_id,reply:d.reply,...proof},f)
}
async function checkedFile(endpoint:'artifact'|'recovery-file',stamp:object,f:Artifact){
  const parts=f.file.split('/')
  if(f.status==='deleted'||!Number.isSafeInteger(f.bytes)||
      f.bytes<0||f.bytes>33554432||!/^[0-9a-f]{64}$/.test(f.sha256)||
      parts.some(part=>!part||part==='.'||part==='..'||/[\\:\x00-\x1f\x7f]/.test(part)))
    throw Error('成果信息不完整，请重新读取变更')
  const res=await requestFile('./'+endpoint,{
    method:'POST',mode:'same-origin',credentials:'same-origin',redirect:'error',
    headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(30000),
    body:JSON.stringify({...stamp,file:f.file,sha256:f.sha256})
  })
  if(!res.ok) {
    const error:unknown=await res.json().catch(()=>null)
    throw Error(isRecord(error)&&typeof error.error==='string'?error.error:'无法读取成果副本')
  }
  if(!/^attachment(?:;|$)/i.test(res.headers.get('content-disposition')??''))
    throw Error('未收到文件副本，请刷新后核对')
  if(res.headers.has('content-length')&&Number(res.headers.get('content-length'))!==f.bytes)
    throw Error('文件长度与清单不符，已停止下载')
  const bytes=await downloadBytes(res,f.bytes)
  if(bytes.byteLength!==f.bytes)throw Error('文件长度与清单不符，已停止下载')
  const sha=await crypto.subtle.digest('SHA-256',bytes)
  const actual=Array.from(new Uint8Array(sha),b=>b.toString(16).padStart(2,'0')).join('')
  if(actual!==f.sha256)throw Error('文件与清单哈希不符，已停止下载')
  return {name:parts.at(-1)!,bytes}
}
export async function downloadArtifact(d:Detail,name:string,stillValid:()=>boolean) {
  const file=d.files?.find(f=>f.file===name)
  if(!file)throw Error('请核对当前变更清单')
  const result=await readArtifact(d,file)
  if(!stillValid())throw Error('任务答复已变化，请重新核对')
  saveFile(result)
}
export async function downloadPatch(d:Detail,valid:()=>boolean){
  const sha256=d.patch_sha256
  if(!sha256||!valid()||!Number.isSafeInteger(d.reply)||d.partial_manifest)throw Error('请重新核对补丁')
  const res=await requestFile('./changes-patch',{method:'POST',mode:'same-origin',credentials:'same-origin',redirect:'error',
    headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(30000),
    body:JSON.stringify({id:d.job_id,reply:d.reply,sha256})})
  const size=Number(res.headers.get('content-length'))
  if(!res.ok||!/^attachment;/i.test(res.headers.get('content-disposition')??'')||
    !Number.isSafeInteger(size)||size<=0||size>8388608)throw Error('本轮补丁未就绪或已变化')
  const bytes=await downloadBytes(res,size)
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('')
  if(bytes.byteLength!==size||hash!==sha256||!valid())throw Error('补丁校验失败或答复已变化')
  saveFile({name:'changes.patch',bytes})
}
export async function downloadArchive(d:Detail,valid:()=>boolean,recovery=false){
  const source=recovery?d.recovery_files?.point:d.manifest
  if(!source||!/^[0-9a-f]{64}$/.test(source)||!valid())throw Error('请重新核对变更清单')
  const stamp={id:d.job_id,expected_version:d.event}
  const body=recovery?{...stamp,point:source,revision:d.revision}:
    {...stamp,manifest:source,reply:d.reply,partial:d.partial_manifest?true:undefined}
  const res=await requestFile(recovery?'./recovery-zip':'./changes-zip',{
    method:'POST',mode:'same-origin',credentials:'same-origin',redirect:'error',
    headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(60000),body:JSON.stringify(body)
  })
  if(!res.ok){
    const error:unknown=await res.json().catch(()=>null)
    throw Error(isRecord(error)&&typeof error.error==='string'?error.error:'无法下载变更包')
  }
  const length=Number(res.headers.get('content-length'))
  const hash=res.headers.get('x-relay-sha256')
  if(!/^attachment;/i.test(res.headers.get('content-disposition')??'')||
      !hash||!/^[0-9a-f]{64}$/.test(hash)||res.headers.get('x-relay-source')!==source||
      !Number.isSafeInteger(length)||length<1||length>70*1024*1024)
    throw Error('变更包与本轮清单不匹配')
  const bytes=await downloadBytes(res,length)
  const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
    b=>b.toString(16).padStart(2,'0')).join('')
  if(bytes.byteLength!==length||actual!==hash||!valid())throw Error('变更包校验失败或答复已变化')
  const kind=recovery?'recovery':d.partial_manifest?'interrupted':'reply'
  saveFile({bytes,name:'relay-'+d.job_id.slice(0,8)+'-'+kind+'-'+source.slice(0,12)+'.zip'})
}
function saveFile(result:{name:string;bytes:ArrayBuffer}){
  const url=URL.createObjectURL(new Blob([result.bytes],{type:'application/octet-stream'}))
  const link=document.createElement('a')
  link.href=url
  link.download=result.name
  try {link.click()} finally {window.setTimeout(()=>URL.revokeObjectURL(url),30000)}
}

const recoveryError=(err:unknown)=>t(err instanceof Error?err.message:String(err))
export async function recoveryCopies(d:Detail,valid:()=>boolean,dialog:(title:string,html:string)=>void){
  if(!d.recovery_files)throw Error('没有可取回的副本')
  const stamp={id:d.job_id,revision:d.revision,expected_version:d.event,point:d.recovery_files.point}
  const items=await fileProgress('正在核对中断副本…',()=>action('local_recovery_files',stamp))
  if(!valid()||items.id!==stamp.id||items.revision!==stamp.revision||items.expected_version!==stamp.expected_version||
    items.point!==stamp.point||items.partial!==true||!Array.isArray(items.changes)||items.changes.length!==d.recovery_files.changed)
    throw Error('中断副本清单不匹配，请重新读取')
  const files=items.changes as Artifact[]
  dialog('取回中断副本',`<p>仅下载在 ${e(new Date(d.recovery_files.at).toLocaleString('zh-CN',{hour12:false}))} 已保存的本地变更。不会启动助手、发送请求到模型站点或覆盖原项目。</p>
    ${excludedNotice(d.recovery_files.excluded)}
    <p class="alert">${d.recovery_files.uncertain?'后续操作的结果还未核实。副本只包含此前保存的内容，请勿直接重做后续操作。':'这些文件可能尚未完成，请先检查内容。'}删除项只作记录。</p>
    ${btn('recoveryZip','下载中断变更 ZIP')}
    <div id="recoveryCopies">${files.map((file,i)=>`<section class="entry"><strong>${e(file.file)}</strong>
      <p>${e(label(file.status))} · ${e(file.bytes)} 字节</p>
      ${file.status==='deleted'?'':`<small>SHA-256　${e(file.sha256)}</small><div>${btn('getRecoveryCopy','下载副本',String(i))}</div>`}</section>`).join('')}</div>
    <p id="recoveryCopyStatus" role="status"></p>`)
  const root=document.getElementById('recoveryCopies')!
  const notice=document.getElementById('recoveryCopyStatus')!
  const zip=document.querySelector<HTMLButtonElement>('#fields [data-do=recoveryZip]')!
  zip.onclick=async event=>{
    event.preventDefault()
    event.stopPropagation()
    zip.disabled=true
    notice.textContent=t('正在核对中断副本…')
    try{
      await downloadArchive(d,()=>root.isConnected&&valid(),true)
      notice.textContent=t('变更包校验通过，已请求浏览器下载。请解压到新目录后审阅。')
    }catch(err){notice.textContent=recoveryError(err)}
    finally{zip.disabled=false}
  }
  for(const button of root.querySelectorAll<HTMLButtonElement>('[data-do=getRecoveryCopy]')){
    const file=files[Number(button.dataset.arg)]
    button.onclick=async event=>{
      event.preventDefault()
      event.stopPropagation()
      if(!valid()){notice.textContent=t('任务已变化，请重新核对清单');return}
      button.disabled=true
      notice.textContent=t('正在核对文件…')
      try{
        const result=await checkedFile('recovery-file',stamp,file)
        if(!root.isConnected)return
        if(!valid())throw Error('任务已变化，请重新核对清单')
        saveFile(result)
        notice.textContent=t('文件校验通过，已请求浏览器下载。')
      }catch(err){notice.textContent=recoveryError(err)}
      finally{button.disabled=false}
    }
  }
}
