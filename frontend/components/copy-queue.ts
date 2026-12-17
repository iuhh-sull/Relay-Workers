import {blockedCopyPath} from '../../shared/copy-path.js'
import {CopyIgnore} from '../../shared/copy-ignore.js'
import {pickedFiles,droppedFiles,localRules,type Candidate} from './copy-sources.js'
import {e} from './view.js'
import {localize,t} from './i18n.js'

type Queue={read:()=>{f:File,relative_path?:string}[]}
const queues=new WeakMap<HTMLInputElement,Queue>()
const prefix=(s:string)=>s.trim().replace(/\/+$/,'')
const inFolder=(path:string,root:string)=>root&&path.startsWith(root)?path.slice(root.length):path

export function copyQueue(form:HTMLFormElement,update:()=>void){
 const el=<T extends HTMLElement>(id:string)=>form.querySelector<T>('#'+id)!
 const picker=el<HTMLInputElement>('inputCopies'),folder=el<HTMLInputElement>('inputFolder')
 const dropped=el('dropCopies'),names=el('copyNames'),error=el('copyError'),summary=el('copyCount')
 const custom=el<HTMLTextAreaElement>('copyIgnore'),base=el<HTMLInputElement>('copyPrefix')
 const rules=el<HTMLInputElement>('ignoreFile'),remove=el<HTMLButtonElement>('removeIgnore'),status=el('ruleStatus')
 const invalidImport='请检查单独导入的忽略文件'
 const resetRuleError=()=>{
  const notice=form.querySelector('#formError')
  if(notice?.textContent?.includes(invalidImport))notice.textContent=''
  status.classList.remove('bad')
  ruleError=false
 }
 let imported:{policy:CopyIgnore,name:string}|undefined,ruleError=false,loading=false
 let all:Candidate[]=[],visible:Candidate[]=[],loose:CopyIgnore[]=[]
 let hidden=0,loaded=0,pending=0,revision=0,failed=false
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
  summary.textContent=t(`已选 ${n.length} 个 · ${n.reduce((s,x)=>s+x.file.size,0).toLocaleString()} 字节 · 已忽略 ${hidden+all.length-visible.length} 个 · 已载入 ${loaded+Number(!!imported)} 份规则`+
   (loose.length?' · 单独追加的规则用于整份清单，清空选择后移除':'')+
   (pending||loading?' · 正在读取本机规则':''))
 }
 const draw=()=>{
  save()
  try{
   visible=filter()
   failed=false
   error.textContent=visible.length>500?t('符合条件的文件超过 500 个，请先补充忽略规则或分批选择。'):''
  }catch{
   failed=true
   error.textContent=t('请核对忽略规则、目录前缀和副本相对路径')
   return
  }
  names.innerHTML=localize(visible.slice(0,500).map(({file:f,checked,path},i)=>`<div class="copyEntry"><label class="ack"><input type="checkbox" ${checked?'checked':''} data-copy="${i}"><span>${e(f.name)} · ${f.size} 字节</span></label>
    <input data-copy-path="${i}" aria-label="副本相对路径" maxlength="200" placeholder="${e(f.name)}" value="${e(path)}"><button type="button" data-remove-copy="${i}">移除</button></div>`).join(''))
  update()
  count()
  names.dispatchEvent(new Event('change',{bubbles:true}))
 }
 names.addEventListener('click',ev=>{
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
   loaded+=result.loaded
   if(result.loose)loose.push(result.loose)
   all=all.concat(result.accepted)
   hidden+=result.excluded
   draw()
  }catch{
   if(version===revision)error.textContent=t('本批没有添加。请检查相对路径和忽略文件，规则文件应为 1 MiB 以内的 UTF-8 文本。')
  }finally{
   if(version===revision){pending--;count()}
  }
 }
 for(const input of [picker,folder])input.onchange=()=>{
  const files=Array.from(input.files??[])
  input.value=''
  if(files.length)void append(()=>pickedFiles(files))
 }
 dropped.ondragover=ev=>{ev.preventDefault();dropped.classList.add('hover')}
 dropped.ondragleave=()=>dropped.classList.remove('hover')
 dropped.ondrop=ev=>{
  ev.preventDefault();dropped.classList.remove('hover')
  const data=ev.dataTransfer
  if(data)void append(()=>droppedFiles(data))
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
  revision++;all=[];loose=[];pending=hidden=loaded=0
  draw()
 }
 queues.set(picker,{read(){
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
   return {f:row.file,relative_path:name===row.file.name?undefined:name}
  })
 }})
 count()
 return ()=>visible.length
}

export async function chosenCopies(form:HTMLFormElement,level:string){
 const input=form.querySelector<HTMLInputElement>('#inputCopies')!
 if(input.disabled||!['read','write','exec'].includes(level))return []
 const files=queues.get(input)!.read()
 if(new Set(files.map(x=>(x.relative_path||x.f.name).normalize('NFC').toLowerCase())).size!==files.length)throw Error('文件重名，请填写不同的相对路径')
 const size=files.reduce((sum,{f})=>sum+f.size,0)
 if(files.some(({f})=>f.size>32*1024*1024)||size>64*1024*1024)throw Error('副本单个最多 32 MiB，合计最多 64 MiB')
 if(level==='read'&&!files.length)throw Error('请先选择可供助手读取的文件')
 if(size>6*1024*1024)return files.map(({f,relative_path})=>({file:f.name,relative_path,data:'',blob:f}))
 return Promise.all(files.map(async ({f,relative_path})=>{
  const data=new Uint8Array(await f.arrayBuffer())
  let result=''
  for(let i=0;i<data.length;i+=24576)result+=btoa(String.fromCharCode(...data.subarray(i,i+24576)))
  return {file:f.name,relative_path,data:result}
 }))
}
