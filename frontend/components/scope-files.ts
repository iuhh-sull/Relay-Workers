import {locale,t} from './i18n.js'
import type {Detail} from './protocol.js'
import {escapeHTML as e} from './readable.js'

type Files=NonNullable<Detail['inputs']>
type Selection={removed:Set<number>,notes:Set<string>}
const pageSize=50
const label=(zh:string,en:string)=>locale()==='en'?en:zh
const attached=new WeakSet<HTMLElement>()

// Keep the original input index through every search and page change. Neither
// a preview button nor an authorization operation uses a filtered row number.
function fileRow(files:Files,i:number,editable:boolean,choice?:Selection){
 const f=files[i]
 const title=`<span data-user-content>${e(f.file)} · ${e(t(f.bytes+' 字节'))}</span>`
 if(choice){
  const note=choice.notes.has(f.file)?' · '+label('项目说明','Project instructions'):''
  return `<label class="ack"><input type="checkbox" name="keep${i}" value="yes" data-keep="${i}" ${choice.removed.has(i)?'':'checked'}>${title}${note}</label>`
 }
 const preview=editable&&f.text?`<button type="button" data-do="previewInput" data-arg="${i}">${e(t('预览副本'))}</button>`:''
 return `<div class="scopeFile"><div class="row">${title}${preview}</div><small data-user-content>SHA-256　${e(f.sha256)}</small></div>`
}

function range(offset:number,total:number){
 return total?`${offset+1}–${Math.min(total,offset+pageSize)} / ${total}`:label('没有匹配的文件','No matching files')
}
const count=(files:Files,choice:Selection)=>label('已保留 ','Keeping ')+(files.length-choice.removed.size)+' / '+files.length
function list(files:Files,editable:boolean,choice?:Selection){
 const rows=files.slice(0,pageSize).map((_,i)=>fileRow(files,i,editable,choice)).join('')
 if(files.length<=pageSize)return rows
 const hint=label('按文件名或路径查找','Find a file or path')
 const toolbar=`<div class="wrap">
  <input type="search" maxlength="200" autocomplete="off" data-file-filter aria-label="${hint}" placeholder="${hint}">
  <button type="button" data-file-page="-1" disabled>${label('上一页','Previous')}</button>
  <button type="button" data-file-page="1">${label('下一页','Next')}</button>
  <small data-file-range role="status">${range(0,files.length)}</small></div>`
 const options=choice?`<div class="wrap">
  <button type="button" data-file-check="yes">${label('勾选全部匹配项','Select all matches')}</button>
  <button type="button" data-file-check="no">${label('取消全部匹配项','Deselect all matches')}</button>
  <strong data-file-count role="status">${count(files,choice)}</strong></div>`:''
 const body=`<div data-scope-list="${choice?'choose':editable?'preview':'review'}">${toolbar}${options}<div data-file-rows>${rows}</div></div>`
 return choice?body:`<details><summary>${label('查看文件清单','View file list')} · ${files.length}</summary>${body}</details>`
}

function bind(group:HTMLElement,files:Files,choice?:Selection){
 if(attached.has(group))return
 attached.add(group)
 const editable=group.dataset.scopeList==='preview'
 const filter=group.querySelector<HTMLInputElement>('[data-file-filter]')!
 const back=group.querySelector<HTMLButtonElement>('[data-file-page="-1"]')!
 const next=group.querySelector<HTMLButtonElement>('[data-file-page="1"]')!
 const rows=group.querySelector<HTMLElement>('[data-file-rows]')!
 const status=group.querySelector<HTMLElement>('[data-file-range]')!
 const bulk=group.querySelectorAll<HTMLButtonElement>('[data-file-check]')
 let offset=0
 const indices=files.map((_,i)=>i)
 let matches=indices
 function updateCount(){
  if(choice)group.querySelector<HTMLElement>('[data-file-count]')!.textContent=count(files,choice)
 }
 function draw(){
  rows.innerHTML=matches.slice(offset,offset+pageSize).map(i=>fileRow(files,i,editable,choice)).join('')
  status.textContent=range(offset,matches.length)
  back.disabled=!offset
  next.disabled=offset+pageSize>=matches.length
  for(const button of bulk)button.disabled=!matches.length
  updateCount()
 }
 back.onclick=()=>{offset-=pageSize;draw()}
 next.onclick=()=>{offset+=pageSize;draw()}
 filter.onkeydown=ev=>{if(ev.key==='Enter'&&!ev.isComposing)ev.preventDefault()}
 filter.oninput=()=>{
  const query=filter.value.trim().toLowerCase()
  matches=query?indices.filter(i=>files[i].file.toLowerCase().includes(query)):indices
  offset=0
  draw()
 }
 if(choice)for(const button of bulk)button.onclick=()=>{
  for(const i of matches)button.dataset.fileCheck==='yes'?choice.removed.delete(i):choice.removed.add(i)
  draw()
 }
 if(choice)watchSelection(rows,choice,updateCount)
}
function watchSelection(rows:HTMLElement,choice:Selection,update:()=>void){
 rows.onchange=ev=>{
  const box=ev.target
  if(!(box instanceof HTMLInputElement)||box.dataset.keep===undefined)return
  const i=Number(box.dataset.keep)
  if(box.checked)choice.removed.delete(i)
  else choice.removed.add(i)
  update()
 }
}

export function scopeFiles(files:Files,editable:boolean){
 return list(files,editable)
}
export function mountScopeFiles(root:ParentNode,d:Pick<Detail,'inputs'>){
 const files=d.inputs
 if(!files||files.length<=pageSize)return
 for(const group of root.querySelectorAll<HTMLElement>('[data-scope-list="preview"],[data-scope-list="review"]'))bind(group,files)
}

// The DOM only represents one page. Track exclusions independently, so
// unvisited and filtered-out files keep their original authorization state.
export function scopeSelection(d:Detail){
 const files=d.inputs??[]
 const choice:Selection={notes:new Set(d.instruction_files),removed:new Set()}
 if(d.instruction_issue)files.forEach((item,i)=>{if(choice.notes.has(item.file))choice.removed.add(i)})
 return {
  html:list(files,false,choice),
  mount(root:HTMLElement){
   const group=root.querySelector<HTMLElement>('[data-scope-list="choose"]')
   if(group)bind(group,files,choice)
   else watchSelection(root,choice,()=>{})
  },
  selected(){
   const indices=files.map((_,i)=>i).filter(i=>!choice.removed.has(i))
   return files.length>500?indices:indices.map(i=>files[i].file)
  }
 }
}
