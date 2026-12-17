import {action,isRecord} from './protocol.js'
import {e} from './view.js'
import {localize,t} from './i18n.js'
import {matchesNoteScope,noteDigest,noteScope} from './extension-notes.js'

type Context={assistant_id:string,provider:string,project_id:string,access:string}
type Copy={file:string,relative_path?:string,data:string,blob?:File}
type Choice={id:string,version:string,path:string,sha256:string,digest:string,generation:number,grant:string,expires:number}
type Selection={project_id?:string,instruction_ids?:string[]}
const projectPattern=/^[A-Za-z0-9_-]{1,64}$/
const projectHint='项目编号只能包含 1 至 64 个英文字母、数字、下划线或短横线'
const changed='项目、助手、站点、权限或说明有变化，请重新查找并勾选说明'
const issued=new WeakMap<HTMLInputElement,{context:Context,choices:Choice[]}>()
const control=(form:HTMLFormElement,name:string)=>form.elements.namedItem(name) as HTMLSelectElement
const context=(form:HTMLFormElement,project:HTMLInputElement):Context=>({
  assistant_id:control(form,'assistant_id').value,provider:control(form,'provider').value,
  project_id:project.value.trim(),access:control(form,'access').value
})
const same=(a:Context,b:Context)=>a.project_id===b.project_id&&a.provider===b.provider&&
  a.assistant_id===b.assistant_id&&a.access===b.access

// A previously loaded extension may belong to a different project or site.
// Only an enabled, currently approved standalone Markdown entry can be chosen.
async function available({assistant_id,provider,project_id}:Context):Promise<Choice[]>{
 const list=async(name:string)=>{
   const result=await action(name,{assistant_id,op:'list'})
   if(result.assistant_id!==assistant_id||!Number.isSafeInteger(result.version)||!Array.isArray(result.items))
     throw Error('助手或权限记录不匹配，请重新查找')
   return result.items.filter(isRecord)
 }
 const [entries,grants]=await Promise.all([list('local_extensions'),list('local_permissions')])
 const choices:Choice[]=[]
 for(const entry of entries){
   const m=entry.manifest
   if(entry.enabled!==true||!isRecord(m)||typeof m.version!=='string'||!Number.isSafeInteger(entry.generation))continue
   let scope
   try{scope=noteScope(entry,project_id,provider)}catch{continue}
   const grant=grants.find(g=>g.status==='active'&&g.effective===true&&Number.isSafeInteger(g.expiresAt)&&
     Number(g.expiresAt)>Date.now()&&matchesNoteScope(g.scope,scope))
   if(!grant||typeof grant.id!=='string'||!grant.id)continue
   choices.push({id:scope.tool,version:m.version,path:scope.resource,sha256:String(m.sha256),digest:scope.digest,
     generation:Number(entry.generation),grant:grant.id,expires:Number(grant.expiresAt)})
 }
 return choices
}

// All note controls are unnamed. Only chosenNotes serializes a selection.
export function taskNotesFields():string {
 return `<details id="taskNotes"><summary>项目归组与说明（可选）</summary>
   <label>本地项目编号<input id="taskProject" maxlength="64" placeholder="例如 example" autocomplete="off"></label>
   <small>编号用于归组，并应用这位助手在该项目中的配置。不会读取项目目录或自动加入说明。</small>
   <div class="wrap"><button type="button" id="taskNoteLookup">查找可用说明</button></div>
   <small id="taskNoteHint" role="status"></small><div id="taskNoteChoices"></div></details>`
}

export function wireTaskNotes(form:HTMLFormElement):()=>void{
 const project=form.querySelector<HTMLInputElement>('#taskProject')
 if(!project)return ()=>{}
 const lookup=form.querySelector<HTMLButtonElement>('#taskNoteLookup')!
 const hint=form.querySelector<HTMLElement>('#taskNoteHint')!
 const panel=form.querySelector<HTMLElement>('#taskNoteChoices')!
 let request=0
 const clear=()=>{
   ++request
   issued.delete(project)
   panel.replaceChildren()
   const {project_id,provider,access}=context(form,project)
   const issue=!project_id?'如需加入说明，请先填写项目编号。':!projectPattern.test(project_id)?projectHint:
     !provider?'请先选择站点。':!['read','write','exec'].includes(access)?'加入说明需选择可读取文件副本的权限。':''
   lookup.disabled=!!issue
   hint.textContent=t(issue||'只查找当前助手、项目和站点已获读取授权的说明。')
 }
 project.oninput=clear
 control(form,'access').addEventListener('change',clear)
 control(form,'role').addEventListener('change',clear)
 lookup.onclick=async()=>{
   clear()
   if(lookup.disabled)return
   const seq=request,ctx=context(form,project)
   const current=()=>seq===request&&project.isConnected&&same(ctx,context(form,project))
   lookup.disabled=true
   hint.textContent=t('正在核对已启用说明与读取授权…')
   try{
     const choices=await available(ctx)
     if(!current())return
     issued.set(project,{context:ctx,choices})
     hint.textContent=t(choices.length?'勾选要作为说明的条目，并在上方勾选对应副本。相对路径和文件摘要须一致。说明正文可随任务发送到所选站点。':
       '暂无可用说明。请在该助手的扩展管理中登记、启用并申请读取，再到权限中心批准。')
     panel.innerHTML=localize(choices.map(item=>`<div class="entry">
       <label class="ack"><input type="checkbox" data-task-note="${e(item.id)}"><span>${e(item.id)} · ${e(item.version)} · ${e(item.path)}</span></label>
       <small>文件 SHA-256　${e(item.sha256)}<br>授权至 ${e(new Date(item.expires).toLocaleString('zh-CN',{hour12:false}))}</small></div>`).join(''))
   }catch(err){
     if(current())hint.textContent=String(err)
   }finally{if(current())lookup.disabled=false}
 }
 clear()
 return clear
}

async function verifyCopies(notes:Choice[],files:Copy[]){
 let total=0
 for(const note of notes){
   const matches=files.filter(f=>(f.relative_path||f.file)===note.path)
   if(matches.length!==1)throw Error('请勾选一份对应副本并核对相对路径 · '+note.path)
   const {data,blob}=matches[0]
   if(blob?!blob.size||blob.size>32768:!data||data.length>43692)throw Error('单份说明须非空且不超过 32 KiB · '+note.path)
   const bytes=blob?new Uint8Array(await blob.arrayBuffer()):Uint8Array.from(atob(data),ch=>ch.charCodeAt(0))
   if(bytes.length>32768||(total+=bytes.length)>65536)throw Error('单份说明最多 32 KiB，所选说明合计最多 64 KiB')
   if(await noteDigest(bytes.buffer)!==note.sha256)throw Error('说明文件摘要不符，请核对版本、编码和换行 · '+note.path)
 }
}

export async function chosenNotes(form:HTMLFormElement,files:Copy[],fields:Record<string,string>):Promise<Selection>{
 const project=form.querySelector<HTMLInputElement>('#taskProject')
 if(!project)return {}
 const ctx=context(form,project),{project_id}=ctx
 if(project_id&&!projectPattern.test(project_id))throw Error(projectHint)
 const selected=()=>[...form.querySelectorAll<HTMLInputElement>('[data-task-note]:checked')].map(el=>el.dataset.taskNote!)
 const ids=selected()
 if(!ids.length)return project_id?{project_id}:{}
 if(ids.length>16)throw Error('每个任务最多勾选 16 项说明')
 const record=issued.get(project)
 if(!record||!same(record.context,ctx)||ctx.assistant_id!==fields.assistant_id||ctx.provider!==fields.provider||
   ctx.access!==fields.access||new Set(ids).size!==ids.length)throw Error(changed)
 const notes=ids.map(id=>{
   const note=record.choices.find(item=>item.id===id)
   if(!note||note.expires<=Date.now())throw Error(changed)
   return note
 })
 await verifyCopies(notes,files)
 const live=await available(ctx)
 if(!project.isConnected||record!==issued.get(project)||!same(ctx,context(form,project))||
   JSON.stringify(ids)!==JSON.stringify(selected())||!notes.every(n=>live.some(m=>m.id===n.id&&m.digest===n.digest&&
     m.sha256===n.sha256&&m.path===n.path&&m.grant===n.grant&&m.generation===n.generation&&m.expires>Date.now())))throw Error(changed)
 return {project_id,instruction_ids:ids}
}
