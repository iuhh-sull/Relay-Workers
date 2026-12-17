import {overLimit,projectNote,skipExcess,skippedRules} from './copy-limits.js'
import {blockedCopyPath} from '../../shared/copy-path.js'
import {CopyIgnore} from '../../shared/copy-ignore.js'
import {pickedFiles,droppedFiles,localRules,type Candidate} from './copy-sources.js'
import {e} from './view.js'
import {localize,t} from './i18n.js'
import {fileProgress} from './file-progress.js'

type Queue={read:()=>{f:File,relative_path?:string,row:Candidate}[],removeUnreadable:(rows:Candidate[])=>void}
const queues=new WeakMap<HTMLInputElement,Queue>()
const prefix=(s:string)=>s.trim().replace(/\/+$/,'')
const inFolder=(path:string,root:string)=>root&&path.startsWith(root)?path.slice(root.length):path

export function copyQueue(form:HTMLFormElement,update:()=>void){
 const el=<T extends HTMLElement>(id:string)=>form.querySelector<T>('#'+id)!
 const picker=el<HTMLInputElement>('inputCopies'),folder=el<HTMLInputElement>('inputFolder')
 const dropped=el('dropCopies'),names=el('copyNames'),error=el('copyError'),summary=el('copyCount')
 const custom=el<HTMLTextAreaElement>('copyIgnore'),base=el<HTMLInputElement>('copyPrefix')
 const rules=el<HTMLInputElement>('ignoreFile'),remove=el<HTMLButtonElement>('removeIgnore'),status=el('ruleStatus')
 const skip=el<HTMLButtonElement>('autoIgnoreOversize'),undo=el('undoIgnoreOversize'),download=el('downloadIgnore')
 const skipHint=el('skipHint'),preview=el('copyNotesPreview')
 const skipped=new Set<Candidate>()
 let previewIndex=0
 const invalidImport='请检查单独导入的忽略文件'
 const resetRuleError=()=>{
  const notice=form.querySelector('#formError')
  if(notice?.textContent?.includes(invalidImport))notice.textContent=''
  status.classList.remove('bad')
  ruleError=false
 }
 let imported:{policy:CopyIgnore,name:string}|undefined,ruleError=false,loading=false
 let batchError=''
 let all:Candidate[]=[],visible:Candidate[]=[],loose:CopyIgnore[]=[]
 let hidden=0,loaded=0,pending=0,revision=0,failed=false
 let unreadable=0,unreadableFolders=0,ruleFailures=0
 const target=(row:Candidate)=>[prefix(base.value),row.path.trim()||row.original].filter(Boolean).join('/')
 const save=()=>{
  for(const box of names.querySelectorAll<HTMLInputElement>('[data-copy]')){
   const row=visible[Number(box.dataset.copy)]
   row.checked=box.checked
   row.path=box.closest('.copyEntry')!.querySelector<HTMLInputElement>('[data-copy-path]')!.value
  }
 }
 const filter=()=>{
  const extra=[new CopyIgnore(custom.value),...loose]
  if(imported)extra.push(imported.policy)
  return all.filter(row=>{
   if(skipped.has(row))return false
   if(imported&&row.file.name.normalize('NFC').toLowerCase()===imported.name)return false
   const {relative,original,root,path,policy}=row
   const current=path.trim()||original
   const local=inFolder(current,root)
   const paths=[...new Set([relative,original,local,current,target(row)])]
   return !policy.excludes(local)&&!extra.some(rules=>paths.some(name=>rules.excludes(name)))
  })
 }
 const count=()=>{
  const n=visible.filter(x=>x.checked)
  const tooLarge=overLimit(visible)
  skip.hidden=!tooLarge
  skip.disabled=!!(pending||loading||failed)
  undo.hidden=download.hidden=!skipped.size
  skipHint.textContent=skipped.size?t('筛选已应用。可将下载的规则放到原项目根目录，或合并到已有规则中。'):''
  if(!failed)error.textContent=[
   batchError,
   unreadable?t('无法读取，已跳过的文件')+' '+unreadable:'',
   unreadableFolders?t('无法读取，已跳过的文件夹')+' '+unreadableFolders:'',
   ruleFailures?t('忽略规则读取失败，已跳过的目录及子目录')+' '+ruleFailures:'',
   unreadable||unreadableFolders||ruleFailures?t('其余文件已保留。可检查权限后重新选择。'):'',
   tooLarge?t('已超过浏览器上传上限。自动筛选会优先保留项目说明与代码。'):''
  ].filter(Boolean).join(' · ')
  summary.textContent=t(`已选 ${n.length} 个 · ${n.reduce((s,x)=>s+x.file.size,0).toLocaleString()} 字节 · 已忽略 ${hidden+all.length-visible.length} 个 · 已载入 ${loaded+Number(!!imported)} 份规则`+
   (loose.length?' · 单独追加的规则用于整份清单，清空选择后移除':'')+
   (pending||loading?' · 正在读取本机规则':''))
 }
 const draw=()=>{
  save()
  try{
   visible=filter()
   failed=false
   previewIndex++;preview.hidden=true
  }catch{
   failed=true
   error.textContent=t('请核对忽略规则、目录前缀和副本相对路径')
   return
  }
  names.innerHTML=localize(visible.slice(0,500).map(({file:f,checked,path},i)=>`<div class="copyEntry"><label class="ack"><input type="checkbox" ${checked?'checked':''} data-copy="${i}"><span>${e(f.name)} · ${f.size} 字节</span></label>
    <input data-copy-path="${i}" aria-label="副本相对路径" maxlength="200" placeholder="${e(f.name)}" value="${e(path)}"><span class="wrap">${projectNote(f.name)?`<button type="button" data-preview-copy="${i}">预览说明</button>`:''}<button type="button" data-remove-copy="${i}">移除</button></span></div>`).join(''))
  update()
  count()
  names.dispatchEvent(new Event('change',{bubbles:true}))
 }
 skip.onclick=()=>{
  save()
  for(const row of skipExcess(visible))skipped.add(row)
  draw()
 }
 undo.onclick=()=>{skipped.clear();draw()}
 download.onclick=()=>{
  const link=document.createElement('a')
  const url=URL.createObjectURL(new Blob([skippedRules(skipped)],{type:'text/plain;charset=utf-8'}))
  link.href=url;link.download='.relayignore';link.click()
  setTimeout(()=>URL.revokeObjectURL(url),1000)
 }
 names.addEventListener('click',async ev=>{
  const key=(ev.target as HTMLElement).dataset.previewCopy
  if(key!==undefined){
   const row=visible[Number(key)],seq=++previewIndex
   if(!row||!projectNote(row.file.name))return
   preview.hidden=false
   preview.querySelector('h4')!.textContent=row.original+(row.file.size>65536?' · '+t('仅预览前 64 KiB'):'')
   const body=preview.querySelector('pre')!
   body.textContent=''
   try{
    const bytes=await fileProgress('正在读取项目说明…',()=>row.file.slice(0,65536).arrayBuffer(),preview)
    if(seq===previewIndex)body.textContent=new TextDecoder('utf-8').decode(bytes)
   }catch{if(seq===previewIndex)body.textContent=t('无法预览说明，请重新选择文件')}
   if(seq===previewIndex)preview.scrollIntoView({block:'nearest'})
   return
  }
  const i=(ev.target as HTMLElement).dataset.removeCopy
  if(i!==undefined){all=all.filter(x=>x!==visible[Number(i)]);draw()}
 })
 names.addEventListener('change',ev=>{
  const input=ev.target as HTMLInputElement
  if(input.dataset.copyPath!==undefined)draw()
  else if(input.dataset.copy!==undefined){save();count()}
 })
 const append=async(read:()=>ReturnType<typeof pickedFiles>)=>{
  if(picker.disabled)return
  const version=revision
  pending++
  count()
  try{
   const result=await read()
   if(version!==revision||!form.contains(picker))return
   batchError=''
   loaded+=result.loaded
   if(result.loose)loose.push(result.loose)
   all=all.concat(result.accepted)
   hidden+=result.excluded
   unreadable+=result.unreadable
   unreadableFolders+=result.unreadableFolders
   ruleFailures+=result.ruleFailures
   draw()
  }catch{
   if(version===revision)batchError=t('本批没有添加。请检查相对路径和忽略文件，规则文件应为 1 MiB 以内的 UTF-8 文本。')
  }finally{
   if(version===revision){pending--;count()}
  }
 }
 for(const input of [picker,folder])input.onchange=()=>{
  const files=Array.from(input.files??[])
  // Capture webkitRelativePath in pickedFiles before resetting the picker.
  if(files.length)void append(()=>fileProgress('正在筛选本地文件…',report=>pickedFiles(files,report),picker))
  input.value=''
 }
 dropped.ondragover=ev=>{ev.preventDefault();dropped.classList.add('hover')}
 dropped.ondragleave=()=>dropped.classList.remove('hover')
 dropped.ondrop=ev=>{
  ev.preventDefault();dropped.classList.remove('hover')
  const data=ev.dataTransfer
  if(data)void append(()=>fileProgress('正在扫描拖入的文件和目录…',()=>droppedFiles(data),picker))
 }
 rules.onchange=async()=>{
  const file=rules.files?.[0]
  rules.value=''
  if(!file)return
  rules.disabled=remove.disabled=loading=true
  count()
  try{
   const policy=new CopyIgnore(await localRules(file))
   if(!form.contains(rules))return
   imported={policy,name:file.name.normalize('NFC').toLowerCase()}
   status.textContent=t('已启用 '+file.name+'，仅本机解析，同名文件也不交付')
   resetRuleError()
   draw()
  }catch{
   ruleError=true
   status.classList.add('bad')
   status.textContent=t('忽略文件加载失败，暂不提交。请重新选择 1 MiB 以内的 UTF-8 文件，或移除这份规则。')
  }finally{
   rules.disabled=remove.disabled=loading=false
   remove.hidden=false
   count()
  }
 }
 remove.onclick=()=>{
  imported=undefined
  resetRuleError()
  status.textContent=''
  remove.hidden=true
  draw()
 }
 custom.oninput=base.oninput=draw
 el('clearCopies').onclick=()=>{
  revision++;batchError='';all=[];skipped.clear();loose=[];pending=hidden=loaded=0
  unreadable=unreadableFolders=ruleFailures=0
  draw()
 }
 queues.set(picker,{removeUnreadable(rows){
  if(!form.contains(picker))return
  const bad=new Set(rows.filter(row=>all.includes(row)))
  if(!bad.size)return
  all=all.filter(row=>!bad.has(row))
  for(const row of bad)skipped.delete(row)
  hidden+=bad.size
  unreadable+=bad.size
  const names=rows.slice(0,3).map(row=>row.original.slice(0,200)).join(' · ')
  batchError=t('已移除无法读取的文件')+' · '+names+(rows.length>3?' …':'')
  draw()
 },read(){
  if(ruleError)throw Error(invalidImport)
  if(pending||loading)throw Error('本机忽略规则尚未读取完毕，请稍候再核对')
  save()
  const next=filter()
  if(failed||next.length!==visible.length||next.some((x,i)=>x!==visible[i])){
   draw();throw Error('副本范围有变化，请重新核对清单')
  }
  if(next.length>500)throw Error('请补充忽略规则或分批选择，最多 500 个文件')
  return next.filter(x=>x.checked).map(row=>{
   const name=target(row)
   if(name.split('/').at(-1)!==row.file.name||blockedCopyPath(name))
    throw Error('请保留原始文件名，使用非保留的相对路径，最多 200 字符')
   return {f:row.file,relative_path:name===row.file.name?undefined:name,row}
  })
 }})
 count()
 return ()=>visible.length
}

export async function chosenCopies(form:HTMLFormElement,level:string,binary=false){
 const input=form.querySelector<HTMLInputElement>('#inputCopies')!
 if(input.disabled||!['read','write','exec'].includes(level))return []
 const queue=queues.get(input)!
 const files=queue.read()
 if(new Set(files.map(x=>(x.relative_path||x.f.name).normalize('NFC').toLowerCase())).size!==files.length)throw Error('文件重名，请填写不同的相对路径')
 const size=files.reduce((sum,{f})=>sum+f.size,0)
 if(files.some(({f})=>f.size>32*1024*1024)||size>64*1024*1024)throw Error('副本单个最多 32 MiB，合计最多 64 MiB')
 if(level==='read'&&!files.length)throw Error('请先选择可供助手读取的文件')
 const upload=binary||size>6*1024*1024
 return fileProgress('正在读取附件…',async report=>{
  const copies=[],unreadable:Candidate[]=[]
  for(const [index,{f,relative_path,row}] of files.entries()){
   report(index,files.length)
   let bytes:ArrayBuffer
   try{
    bytes=await f.arrayBuffer()
    if(bytes.byteLength!==f.size)throw Error('文件大小发生变化')
   }catch{unreadable.push(row);continue}
   if(upload){
    // Bind hashing and upload to the same bytes, even if the source disappears.
    copies.push({file:f.name,relative_path,data:'',blob:new File([bytes],f.name)})
    continue
   }
   const data=new Uint8Array(bytes)
   let result=''
   for(let i=0;i<data.length;i+=24576)result+=btoa(String.fromCharCode(...data.subarray(i,i+24576)))
   copies.push({file:f.name,relative_path,data:result})
  }
  if(unreadable.length){
   queue.removeUnreadable(unreadable)
   throw Error(t('未提交。无法读取的文件已移除，请重新选择或用剩余文件提交。'))
  }
  return copies
 },input)
}
