import {mountImportTree} from './import-tree.js'
import {writebackSharingHint} from './collection.js'
import {computeFields,mountCompute,tr} from './compute-fields.js'
import {persistentOptions} from './workflow-view.js'
import {capacityFields,mountCapacity} from './workspace-capacity.js'
import {fileProgress} from './file-progress.js'
import {copyPresetMarkup,showCopyPreset} from './copy-permissions.js'
import {sameCapacity} from '../../shared/project-capacity.js'
import {newWorkspaceCompute} from '../../shared/compute.js'
import {action,post,acknowledge,validId,type Data,type Detail,type Page,type WorkspaceAccess,type WorkspaceMode,type WorkspaceSummary} from './protocol.js'
import {btn,e} from './view.js'
import {locale,localize,t} from './i18n.js'
import {accessLabels,amount,modeLabels,option,previewMarkup,skippedNotice,startLabel,summary,type ProjectPreview,type ProjectSkip} from './workspace-view.js'

type Workspace=WorkspaceSummary&{delegate_mask?:boolean,folder:string,destination:string,identity:string,notes:string[],include?:string,ignore:string,file_scope?:string[]}
type List={items:Workspace[],bundles:string[],can_pick:boolean,sites:{provider:string,host:string,destination:string}[]}
type Assistant={assistant_id:string,ceiling?:{policy?:{max_access:string,providers?:string[],public_search?:boolean}}}
type Receipt={bundle:string,version:number,count:number,bytes:number,skipped:ProjectSkip,warning_count?:number,job_id?:string,revision?:number,event?:number,writeback_paused?:string[]}
type Writeback={bundle:string,version:number,workspace_version:number,mode:'review'|'merge',after_command?:boolean,delete_files?:boolean}
type Host={
  form:HTMLFormElement,
  dialog:(title:string,html:string,caption?:string,submit?:()=>Promise<void>)=>void,
  refresh:()=>void,openJob:(id:string)=>void,warn:(text:string)=>void,
  current:()=>Detail|undefined,guard:(d:Detail)=>void,page:()=>Page|undefined,
  assistant:()=>string,provider:()=>string|null,remember:(id:string)=>void,
  working:()=>boolean
}
type Edit={draft?:Detail,existing?:Workspace,withTask?:boolean}
const stages:Record<string,string>={
  preview:'正在扫描目录并检查忽略规则…',resolve:'正在核对工作区名称和目录…',
  save:'正在检查文件并保存工作区…',use:'正在导入最新文件并创建隔离副本…',
  pick:'等待选择本机目录…',list:'正在读取工作区…'
}
const rpc=async <T>(op:string,params:Data={})=>{
  const tracked=['save','preview','use'].includes(op)
  const progress_id=tracked?crypto.randomUUID():undefined
  const send=async()=>await action('local_workspace',{op,...params,progress_id}) as T
  if(!tracked)return stages[op]?fileProgress(stages[op],send):send()
  return fileProgress(stages[op],async report=>{
    let active=true,timer:ReturnType<typeof setTimeout>
    const poll=async()=>{
      try{
        const {progress:p}=await post<{progress?:{phase:string,files:number,bytes:number,
          total_files?:number,total_bytes?:number,remaining_ms?:number,reused_bytes:number}}> ('progress',{id:progress_id})
        if(p&&active){
          const en=locale()==='en'
          const stats=[p.phase==='scan'?(en?'Scanning':'筛选'):(en?'Snapshot':'加密快照'),
            p.files+(p.total_files?'/'+p.total_files:'')+(en?' files':' 个文件'),amount(p.bytes)]
          if(p.reused_bytes)stats.push((en?'Reused ':'已复用 ')+amount(p.reused_bytes))
          if(p.remaining_ms)stats.push((en?'~':'约剩 ')+Math.ceil(p.remaining_ms/1000)+(en?'s':' 秒'))
          report(p.total_bytes?p.bytes:p.files,p.total_bytes??p.total_files??0,undefined,stats.join(' · '))
        }
      }catch{/* The actual submission owns the final success or error. */}
      if(active)timer=setTimeout(poll,600)
    }
    timer=setTimeout(poll,380)
    try{return await send()}finally{active=false;clearTimeout(timer)}
  })
}
const stamp=(d:Detail)=>({job_id:d.job_id,revision:d.revision,expected_version:d.event})
const levels=['text','read','write','exec']
const modeHint:Record<WorkspaceMode,string>={
  auto:'助手可以自动开始。主端可在原任务追问和同步新增文件。',
  commands:'助手可以自动开始，每条命令都要你确认。',
  confirm:'先保存为草稿，等你核对后再开始。'
}
const picker=(id:string,names:Record<string,string>,selected:string)=>
  `<select id="${id}">${Object.entries(names).map(([value,label])=>option(value,t(label),selected===value)).join('')}</select>`

export function workspaceFlow(host:Host){
  // Only the current page holds the unsent prompt. Never put a host folder
  // or task text in the URL, localStorage or the history filter.
  const plan=persistentOptions()
  let text='',selection:string|undefined
  let firstMount=true
  const desktop=()=>matchMedia('(min-width: 760px)').matches&&!matchMedia('(pointer: coarse)').matches
  const choose=()=>host.page()?.workspaces?.find(w=>w.bundle===selection)
  const form=host.form
  const field=<T extends HTMLElement>(id:string)=>form.querySelector<T>('#'+id)!
  const select=(id:string)=>field<HTMLSelectElement>(id)
  const input=(id:string)=>field<HTMLInputElement>(id)

  function mount(root:HTMLElement,caret?:[number,number]){
    const task=root.querySelector<HTMLTextAreaElement>('#workTask')
    if(!task)return
    const project=root.querySelector<HTMLSelectElement>('#workProject')
    const start=root.querySelector<HTMLButtonElement>('[data-do=workspace][data-arg=start]')!
    const settings=root.querySelector<HTMLButtonElement>('[data-do=workspace][data-arg=current]')!
    const subtitle=root.querySelector<HTMLElement>('#workSummary')!
    const items=host.page()?.workspaces??[]
    if(selection===undefined&&items.length)selection=items[0].bundle
    if(selection&&!choose())selection=''
    if(project)project.value=selection??''
    function update(){
      const current=choose()
      plan.mount(root,current?.persistent_default)
      settings.hidden=!current
      start.textContent=t(current?startLabel(current.mode):'导入工作区')
      subtitle.textContent=current?summary(current):t('只使用隔离副本，原文件保持不变。')
    }
    if(project)project.onchange=()=>{selection=project.value;update()}
    task.value=text
    task.oninput=()=>{text=task.value}
    task.onkeydown=ev=>{
      if((ev.ctrlKey||ev.metaKey)&&ev.key==='Enter'&&!ev.repeat&&!ev.isComposing&&ev.keyCode!==229){
        ev.preventDefault()
        start.click()
      }
    }
    if(caret){task.focus({preventScroll:true});task.setSelectionRange(...caret)}
    else if(firstMount&&desktop()&&document.activeElement===document.body&&!document.querySelector('dialog[open]'))
      task.focus({preventScroll:true})
    firstMount=false
    update()
  }

  function check(d:Detail){
    host.guard(d)
    const current=host.current()
    if(!d.can_bind||!current?.can_bind||current.status!=='awaiting_confirmation'||
      current.revision!==d.revision||current.event!==d.event)throw Error(t('草稿已更新，请重新打开工作区。'))
  }

  async function finish(receipt:Receipt,mode:WorkspaceMode,draft?:Detail,task?:string){
    if(!receipt.bundle||!Number.isSafeInteger(receipt.version))throw Error(t('工作区回执不完整，请刷新核对。'))
    selection=receipt.bundle
    const count=receipt.warning_count??0
    const paused=receipt.writeback_paused
    const skipped=[paused?.includes('answer')?tr('自动写回已暂停，请在项目设置中重新选择。','Automatic write-back paused. Choose it again in project settings.'):
      paused?.includes('command')?tr('命令后写回已暂停，请在项目设置中重新选择。','Command write-back paused. Choose it again in project settings.'):'',
      paused?.includes('delete')?tr('自动删除已暂停，请在成果回收中重新确认。','Automatic deletion paused. Reconfirm it in collection settings.'):'',
      Number.isSafeInteger(count)&&count>0?t('已带入，建议检查')+' '+count:'',skippedNotice(receipt.skipped)].filter(Boolean).join(' · ')
    if(!draft&&!task){
      host.refresh()
      host.warn([t('工作区已保存'),receipt.bundle,skipped].filter(Boolean).join(' · '))
      return
    }
    const id=receipt.job_id
    if(!id||!validId(id)||draft&&id!==draft.job_id||!Number.isSafeInteger(receipt.revision)||!Number.isSafeInteger(receipt.event))
      throw Error(t('任务回执不完整，请刷新核对。'))
    if(task&&task===text){text='';plan.clear()}
    // There is now a durable draft. Never repeat a successful import if
    // the subsequent launch fails or its acknowledgement was lost.
    let issue=''
    if(mode!=='confirm'){
      try{await fileProgress('正在启动任务…',()=>acknowledge('confirm',{id,revision:receipt.revision,expected_version:receipt.event}))}
      catch(error){issue=t('项目已导入，请核对当前任务的启动状态。')+' '+String(error)}
    }
    host.openJob(id)
    host.refresh()
    if(issue||skipped)host.warn([issue,skipped].filter(Boolean).join(' · '))
  }

  async function use(w:WorkspaceSummary,draft?:Detail,task?:string){
    if(draft)check(draft)
    if(!draft&&!task?.trim())throw Error(t('请填写任务要求。'))
    const receipt=await rpc<Receipt>('use',{bundle:w.bundle,expected_version:w.version,operation_id:crypto.randomUUID(),
      ...(draft?{draft:stamp(draft)}:{task,...plan.values()})})
    if(receipt.bundle!==w.bundle)throw Error(t('工作区回执不完整，请刷新核对。'))
    await finish(receipt,w.mode,draft,task)
  }

  function startSaved(w:Workspace){
    host.dialog('使用此项目',`<strong data-user-content>${e(w.bundle)}</strong>
      <p data-user-content>${e(summary(w))}</p>
      <p>${e(modeHint[w.mode])}</p>
      <label>任务要求<textarea id="workRequest" required rows="3" maxlength="16000">${e(text)}</textarea></label>
      <p>只在隔离副本里工作。文件内容和工具结果可能发往所选站点。</p>`,startLabel(w.mode),async()=>{
        await use(w,undefined,field<HTMLTextAreaElement>('workRequest').value)
      })
    field('workRequest').focus()
  }

  function manage(list:List){
    host.dialog('管理工作区',`<div class="workManager">
      <div class="row"><strong>已授权项目</strong>${btn('workspace','导入工作区','add')}</div>
      <p>每次开始都会读取最新文件并创建隔离副本。</p>
      ${list.items.length?list.items.map(w=>`<section>
        <strong data-user-content>${e(w.bundle)}</strong><p data-user-content>${e(summary(w))}</p>
        <small>${e(t(w.count+' 个文件 · '+amount(w.bytes)))}</small>
        <details><summary>查看本机目录</summary><code>${e(w.folder)}</code></details>
        <div class="wrap">${btn('workspace','使用此项目','select/'+w.bundle)}
          ${btn('workspace','项目设置','edit/'+w.bundle)}
          ${btn('collection','成果回收','policy:'+w.bundle)}
          ${btn('instructionProfile','技能与 AGENTS.md',w.assistant_id)}
          ${btn('workspace','撤销授权','revoke/'+w.bundle,'danger')}</div>
        </section>`).join(''):'<p>还没有工作区。导入一次，以后可按项目名称直接派单。</p>'}
    </div>`)
  }
  function revoke(w:Workspace){
    host.dialog('撤销工作区授权',`<p><strong data-user-content>${e(w.bundle)}</strong></p>
      <p>停止新任务导入和本机文件同步。已有任务仍可使用原副本继续，原目录和成果保留。</p>`,'撤销授权',async()=>{
      const result=await rpc<{ok:boolean,bundle:string}>('revoke',{bundle:w.bundle,expected_version:w.version,operation_id:crypto.randomUUID()})
      if(!result.ok||result.bundle!==w.bundle)throw Error(t('工作区回执不完整，请刷新核对。'))
      if(selection===w.bundle)selection=''
      host.refresh()
      host.warn(t('已撤销工作区授权'))
    })
    field('submit').classList.add('destructive')
  }

  async function edit(list:List,{draft,existing,withTask}:Edit){
    if(!list.sites.length)return host.dialog('先登记交互站点',btn('siteNew','登记站点'))
    const proposal=draft?.project_proposal
    const proposedFiles=proposal?.selected_files?.map(item=>item.file)
    const scope=proposedFiles??existing?.file_scope
    const who=draft?.assistant_id??existing?.assistant_id??host.assistant()
    const where=draft?.provider??existing?.provider??host.provider()
    const stale=!!existing&&!list.sites.some(s=>s.provider===where&&s.destination===existing.destination)
    const saved=existing?await post<Writeback>('action',{action:'local_collection',op:'get',
      bundle:existing.bundle,workspace_version:existing.version}):undefined
    if(saved&&(saved.bundle!==existing?.bundle||saved.workspace_version!==existing?.version||!Number.isSafeInteger(saved.version)))
      throw Error(t('工作区已变化，请刷新。'))
    const currentWriteback=saved?.mode==='merge'?(saved.after_command?'command':'answer'):'review'
    const assistantData=await action('assistant_list')
    const assistants=assistantData.assistants as Assistant[]
    if(!Array.isArray(assistants)||!assistants.length)throw Error(t('未找到助手，请刷新'))
    if(draft)check(draft)
    const duplicate=proposal&&list.items.find(w=>w.folder===proposal.folder&&(!proposal.bundle||w.bundle===proposal.bundle))
    const available=draft?list.items.filter(w=>w.assistant_id===who&&w.provider===where&&(!draft.project||draft.project===w.bundle)&&
      (draft.role!=='reviewer'||w.access==='read'||w===duplicate&&draft.level==='read')):[]
    const matched=available.find(w=>w===duplicate&&w.access===proposal?.access&&w.mode===proposal.mode&&!!w.public_search===!!proposal.public_search)
    const level=draft?.role==='reviewer'?'read':existing?.access??proposal?.access??(draft?(draft.level||'read'):'exec')
    const mode=existing?.mode??proposal?.mode??(draft?'confirm':'auto')
    const bundle=existing?.bundle??proposal?.bundle??draft?.project??''
    const recipient=assistants.find(a=>a.assistant_id===who)
    if(!recipient)throw Error(t('未找到助手，请刷新'))
    // A request in a draft is a suggestion, never a saved workspace grant.
    const search=existing?.public_search===true
    const suggested=!existing&&(proposal?.public_search||draft?.network==='public-search')
    if(draft&&!list.sites.some(s=>s.provider===where))throw Error(t('当前站点不可用，请核对站点与限额。'))
    let preview:ProjectPreview|undefined,previewIdentity:string|undefined,tree:ReturnType<typeof mountImportTree>
    const include=()=>field<HTMLTextAreaElement>('workInclude').value
    const manifest=()=>input('workLock').checked
    const notes=new Set(existing?.notes??[])
    let busy=false
    const selected=()=>available.find(w=>w.bundle===select('workUse')?.value)
    const site=()=>list.sites.find(s=>s.provider===select('workSite').value)
    const taskText=()=>field<HTMLTextAreaElement>('workRequest')?.value
    const ignore=()=>field<HTMLTextAreaElement>('workIgnore').value
    const instructions=()=>({
      trust_instructions:input('workTrust').checked,include_skills:input('workSkills').checked,
      notes:input('workTrust').checked?[]:[...notes]
    })
    const fileScope=()=>{
      if(proposedFiles)return proposedFiles
      if(!input('workLimitFiles').checked)return existing?.file_scope?null:undefined
      const files=field<HTMLTextAreaElement>('workScope').value.split('\n').filter(line=>line.trim())
      if(!files.length)throw Error(t('请填写要导入的文件，每行一个相对路径。'))
      return files
    }
    host.dialog(draft?'为当前任务导入工作区':existing?'项目设置':'导入工作区',`<section id="workEditor">
      ${draft?`<h3>任务要求</h3><p data-user-content>${e(draft.task)}</p>
        ${proposal?'<p class="workProposal">助手已填好建议，请核对本机目录和权限。</p>':''}`:''}
      ${proposedFiles?`<label>仅导入指定文件<textarea id="workScope" rows="3" readonly data-user-content>${e(proposedFiles.join('\n'))}</textarea></label>
        <small>此任务只使用清单内的文件。新工作区会记住这份清单。</small>`:''}
      ${available.length?`<label>使用已授权项目<select id="workUse">${option('',t('导入新目录'),!matched)}
        ${available.map(w=>option(w.bundle,w.bundle+(draft?.role==='reviewer'?(locale()==='en'?' (read-only for this task)':'（本次只读）'):''),matched===w)).join('')}</select></label>`:''}
      <section id="workReused" hidden></section>
      <fieldset id="workSetup">
        <label>本机项目目录<span class="workFolder">
          <input id="workFolder" aria-keyshortcuts="Enter" required autocomplete="off" maxlength="2048" placeholder="粘贴完整的本机目录路径" value="${e(existing?.folder??proposal?.folder??'')}" ${existing?'readonly':''}>
          ${list.can_pick&&!existing?'<button type="button" id="workPick">选择文件夹</button>':''}</span></label>
        <div class="workFormRow">
          <label>助手<select id="workAssistant" ${draft?'disabled':''}>${assistants.map(a=>option(a.assistant_id,a.assistant_id==='default'?t('默认助手'):a.assistant_id,a.assistant_id===who)).join('')}</select></label>
          <label>站点<select id="workSite" required ${draft?'disabled':''}>
            <option value="" disabled>请选择交互站点</option>
            ${list.sites.map(s=>option(s.provider,s.provider+' · '+s.host,!stale&&s.provider===where)).join('')}</select></label>
        </div>
        <div class="workspacePresets">
          <button type="button" id="workReview">${tr('只读审查','Review')}</button>
          <button type="button" id="workStandard">${tr('标准开发','Standard')}</button>
          <button type="button" id="workAuto">${tr('高自主开发','Autonomous')}</button>
          ${copyPresetMarkup('workFull')}
        </div>
        <div class="workFormRow">
          <label>助手可以做什么${picker('workLevel',accessLabels,Object.hasOwn(accessLabels,level)?level:'read')}</label>
          <label>什么时候问我${picker('workMode',modeLabels,mode)}</label>
        </div>
        <label>${tr('写回本机','Local write-back')}<select id="workWriteback" aria-describedby="workWritebackHint">
          ${option('review',tr('只保存到任务库','Save to the task only'),currentWriteback==='review')}
          ${option('answer',tr('完整答复后自动写回','After each complete answer'),currentWriteback==='answer')}
          ${option('command',tr('命令成功后提前写回','After successful commands'),currentWriteback==='command')}
        </select></label>
        <small id="workWritebackHint" role="status"></small>
        <label class="ack"><input type="checkbox" id="workSearch" aria-describedby="workSearchHint" ${search?'checked':''}>允许公开搜索</label>
        <small id="workSearchHint" role="status"></small>
        <p id="workHint"></p>
        <label class="ack" id="workPersistentRow"><input type="checkbox" id="workPersistent" ${existing?.persistent_default?'checked':''}>${tr('默认持久开发，完成或需要决定时停止','Continue by default until done or a decision is needed')}</label>
        <div class="wrap"><button type="button" id="workPreview">预览文件和项目说明</button>
          <small>自动跳过受限与超限文件</small></div>
        <div id="workFiles" aria-live="polite"></div>
        <section class="workTrust">
          <div class="wrap">
            <label><input id="workTrust" type="checkbox" aria-describedby="workTrustHint" ${existing?.trust_instructions?'checked':''}>
              <strong>完全信任此工作区</strong></label>
            <button type="button" id="workTrustImport" aria-describedby="workTrustHint">信任并一键导入</button>
          </div>
          <small id="workTrustHint">自动带入 AGENTS.md、MEMORY.md、规则和技能，今后新增的也会带入。仅限所选文件范围，遵守忽略规则。</small>
        </section>
        ${computeFields()}
        ${capacityFields}
        <label id="workManualSkills"><input id="workSkills" type="checkbox" ${!existing||existing.include_skills===true?'checked':''}>
          <span>带入项目技能 <code>.agents/skills</code></span></label>
        <details id="workOptions"${existing?.file_scope||proposal?.bundle&&!proposedFiles?' open':''}><summary>项目名称与忽略规则</summary>
          <label>项目名称<input id="workName" maxlength="64" value="${e(bundle)}" ${existing||draft?.project?'readonly':''} placeholder="留空自动命名"></label>
          <small>可使用英文、数字、短横线和下划线。</small>
          ${!proposedFiles?`<label><input id="workLimitFiles" type="checkbox" ${scope?'checked':''}>仅导入指定文件</label>
            <div id="workScopeEditor" ${scope?'':'hidden'}>
              <label>每行填写一个相对路径<textarea id="workScope" rows="3" placeholder="scripts/mesh.py" data-user-content>${e(scope?.join('\n')??'')}</textarea></label>
              <small>工作区只会导入这些文件。取消勾选后将导入整个目录中符合规则的文件。</small>
            </div>`:''}
          <label>${tr('只带入匹配项（可选）','Include only matching files (optional)')}<textarea id="workInclude" maxlength="131072" rows="2" placeholder="src/**&#10;*.md" data-user-content>${e(existing?.include??proposal?.include??'')}</textarea></label>
          <label>额外忽略的文件<textarea id="workIgnore" maxlength="131072" rows="2" placeholder="每行一条，例如 cache/**">${e(existing?.ignore??proposal?.ignore??'')}</textarea></label>
          <small>${tr('每行一个 glob 模式。排除规则优先。留空时包含全部可导入文件。','One glob per line. Exclusions take priority. Leave blank to include all eligible files.')}</small>
          <label class="ack"><input id="workDelegateMask" type="checkbox" ${existing?.delegate_mask?'checked':''}>${tr('允许主端请求代脱敏','Allow masking requests from the host agent')}</label>
          <small>${tr('仅动态目录。主端可请求自动遮盖新文件中的简单凭据，无法安全遮盖时仍需本人核对。','Dynamic folders only. The host can request masking for simple credentials, including in new files. Other matches still require your review.')}</small>
          <label class="ack"><input id="workLock" type="checkbox" ${existing?.lock_manifest||proposal?.lock_manifest?'checked':''}>${tr('锁定 SHA-256 清单','Lock SHA-256 manifest')}</label>
          <small>${tr('只使用本次选中的文件和版本。文件内容变化后需重新导入。','Pin the selected files and versions. Reimport after their contents change.')}</small>
        </details>
      </fieldset>
      ${withTask?`<label>任务要求<textarea id="workRequest" rows="2" maxlength="16000" placeholder="可留空，先保存工作区">${e(text)}</textarea></label>`:''}
      <p>只在隔离副本里工作。文件内容和工具结果可能发往所选站点。</p>
    </section>`,'保存工作区',async()=>{
      if(busy)throw Error(t('请等待当前操作完成。'))
      if(draft)check(draft)
      const w=selected()
      if(w)return use(w,draft)
      const target=site()
      if(!target||siteField.selectedOptions[0]?.disabled)throw Error(t('当前站点不可用，请核对站点与限额。'))
      const task=taskText()?.trim()?taskText():undefined
      const name=input('workName').value.trim()||undefined
      if(name&&!/^[a-zA-Z0-9_-]{1,64}$/.test(name)){
        field<HTMLDetailsElement>('workOptions').open=true
        input('workName').focus()
        throw Error(t('可使用英文、数字、短横线和下划线。'))
      }
      const persistent_default=!input('workPersistent').disabled&&input('workPersistent').checked
      // Pin the policy shown in the editor even if the user kept the default.
      // Displaying a saved choice is not consent to extend it to a wider scope.
      const when=writeback.value===currentWriteback?undefined:writeback.value
      const request={capacity:capacity(),compute:compute.value(),include:include(),lock_manifest:manifest(),persistent_default,
        preview_sha256:await tree?.digest(),folder:input('workFolder').value.trim(),bundle:name||preview?.bundle,
        ...instructions(),public_search:input('workSearch').checked,file_scope:fileScope(),
        ...(saved||when?{writeback:{when,expected_version:saved?.version}}:{}),
        ...(input('workDelegateMask').checked&&!manifest()&&!fileScope()?{delegate_mask:true}:{}),
        assistant_id:select('workAssistant').value,provider:target.provider,destination:target.destination,
        access:select('workLevel').value,mode:select('workMode').value as WorkspaceMode,ignore:ignore(),
        identity:existing?.identity??previewIdentity,expected_version:existing?.version??0,
        operation_id:crypto.randomUUID(),...(draft?{draft:stamp(draft)}:task?{task,...plan.values()}:{})}
      if(!request.folder)throw Error(t('请选择或粘贴项目目录。'))
      if(!existing&&request.bundle&&list.items.some(w=>w.bundle.toLowerCase()===request.bundle!.toLowerCase()))
        throw Error(t('项目名称已使用。请选择已授权项目或更换名称。'))
      if(!existing){
        // Only recover a revoked version. An active alias is never an
        // invitation to override another page's authorization.
        const result=await rpc<{bundle:string,version:number,revoked:boolean,active:boolean}>('resolve',
          {folder:request.folder,bundle:request.bundle})
        if(result.active||list.bundles.includes(result.bundle)){
          field<HTMLDetailsElement>('workOptions').open=true
          throw Error(t('项目名称已使用。请选择已授权项目或更换名称。'))
        }
        if(!result.bundle||!Number.isSafeInteger(result.version)||result.version<0||
          request.bundle&&result.bundle!==request.bundle||result.version>0&&!result.revoked)
          throw Error(t('工作区回执不完整，请刷新核对。'))
        request.expected_version=result.version
        request.bundle=result.bundle
        if(draft)check(draft)
      }
      const result=await rpc<Receipt>('save',request)
      if(request.bundle&&request.bundle!==result.bundle)throw Error(t('工作区回执不完整，请刷新核对。'))
      host.remember(target.provider)
      await finish(result,request.mode,draft,task)
    })
    const root=field('workEditor'),folder=input('workFolder'),name=input('workName')
    const initial=existing?existing.compute:draft?proposal?.compute??draft.compute:newWorkspaceCompute()
    const compute=mountCompute(root,initial,host.page()?.compute_defaults)
    const submit=field<HTMLButtonElement>('submit')
    const levelField=select('workLevel'),modeField=select('workMode'),siteField=select('workSite')
    if(stale||!where||!list.sites.some(s=>s.provider===where))siteField.value=''
    const writeback=select('workWriteback')
    const full=field<HTMLButtonElement>('workFull'),searchField=input('workSearch')
    const trust=input('workTrust'),trustImport=field<HTMLButtonElement>('workTrustImport')
    const request=field<HTMLTextAreaElement>('workRequest')
    const area=field('workFiles')
    let initialSite=true
    const update=()=>{
      const w=selected()
      const setup=field<HTMLFieldSetElement>('workSetup')
      setup.hidden=setup.disabled=!!w
      field('workReused').hidden=!w
      const taskAccess=w&&(draft?.role==='reviewer'||draft?.level==='read'?'read':
        draft?.level==='write'&&w.access==='exec'?'write':w.access)
      if(w){
        const label=taskAccess==='write'?tr('本次可修改副本，不能执行命令。工作区授权上限','File edits only for this task. Workspace permissions'):
          tr('本次只读。工作区授权上限','Read-only for this task. Workspace permissions')
        field('workReused').innerHTML=localize(`${taskAccess&&taskAccess!=='exec'?'<strong>'+e(label)+'</strong>':''}<p data-user-content>${e(summary(w))}</p><code>${e(w.folder)}</code><p>${e(modeHint[w.mode])}</p>`)
      }
      const policy=assistants.find(a=>a.assistant_id===select('workAssistant').value)?.ceiling?.policy
      const ceiling=draft?.role==='reviewer'?'read':policy?.max_access??'exec'
      for(const id of ['workStandard','workAuto'])field<HTMLButtonElement>(id).disabled=ceiling!=='exec'
      for(const o of levelField.options)o.disabled=levels.indexOf(o.value)>levels.indexOf(ceiling)
      if(levelField.selectedOptions[0]?.disabled)levelField.value=ceiling
      searchField.disabled=policy?.public_search===false
      if(searchField.disabled)searchField.checked=false
      field('workSearchHint').textContent=t(searchField.disabled?'当前助手未开放公开搜索，请在独立助手中调整权限上限。':
        searchField.checked?'仅限已脱敏或非敏感副本。搜索词会发给所选站点，已发出的检索词无法撤回。':
        suggested?'Agent 建议公开搜索。勾选后才会授权这个工作区。':'关闭时仍可在隔离副本中工作。')

      for(const o of siteField.options)o.disabled=!o.value||!!policy?.providers?.length&&!policy.providers.includes(o.value)
      if(!draft&&siteField.selectedOptions[0]?.disabled){
        // Never replace a saved binding or guess between multiple recipients.
        const allowed=[...siteField.options].filter(o=>!o.disabled)
        siteField.value=initialSite&&!existing&&allowed.length===1?allowed[0].value:''
      }
      initialSite=false
      modeField.querySelector<HTMLOptionElement>('option[value=commands]')!.disabled=levelField.value!=='exec'
      if(modeField.value==='commands'&&levelField.value!=='exec')modeField.value='confirm'
      const auto=levelField.value==='exec'&&modeField.value==='auto'
      field('workPersistentRow').hidden=input('workPersistent').disabled=!auto
      compute.execution(levelField.value==='exec'&&modeField.value!=='commands')
      const selectedFull=auto&&searchField.checked&&compute.allEnabled()
      showCopyPreset(full,selectedFull,ceiling==='exec'&&!searchField.disabled)
      const activePreset=!selectedFull&&auto&&compute.workspaceCli()&&compute.teamEnabled()?'workAuto':auto&&!searchField.checked?'workStandard':
        levelField.value==='read'&&!searchField.checked?'workReview':''
      for(const id of ['workReview','workStandard','workAuto'])field(id).setAttribute('aria-pressed',String(id===activePreset))
      const target=site()
      const maxed=levelField.value===''||siteField.selectedOptions[0]?.disabled||!target
      const selectedMode=w?.mode??modeField.value as WorkspaceMode
      const limited=proposedFiles||(w?w.files_only:input('workLimitFiles')?.checked)
      const access=taskAccess??levelField.value as WorkspaceAccess
      writeback.disabled=access==='read'
      const early=writeback.querySelector<HTMLOptionElement>('option[value=command]')!
      early.disabled=selectedMode!=='auto'||!!limited||manifest()
      if(writeback.disabled||early.disabled&&writeback.value==='command')writeback.value='review'
      const hint=writeback.disabled?tr('只读工作区不会写回本机。','Read-only workspaces cannot change local files.'):
        writeback.value==='review'?tr('本机目录不会自动收到成果。','Results stay in the task.'):
        writeback.value==='command'?tr('提前写回无冲突的新增和修改，可能触发 IDE 热重载。','Early additions and edits can trigger IDE hot reload.'):
        tr('只写回无冲突的新增和修改。','Write back additions and edits without conflicts.')
      field('workWritebackHint').textContent=[hint,
        writeback.value!=='review'?writebackSharingHint():'',
        saved&&writeback.value!=='review'&&writeback.value===currentWriteback?tr('扩大权限或文件范围后，自动写回会暂停。','Extending permissions or file access pauses automatic write-back.'):'',
        saved?.after_command&&writeback.value!=='command'?tr('保存后将暂停命令后写回，可在此重新选择。','Saving pauses command write-back unless you reselect it here.'):'',
        saved?.delete_files?tr('保存后将暂停自动删除，需在成果回收中重新确认。','Saving pauses automatic deletion. Reconfirm it in collection settings.'):''
      ].filter(Boolean).join(' ')
      const recipient=field('workTarget')
      const route=!target&&[...siteField.options].some(o=>!o.disabled)?t('请选择交互站点'):
        maxed?t('当前助手无法使用这个范围，请检查助手权限。'):
        [target!.host,t(accessLabels[access]),t(modeLabels[selectedMode])].join(' · ')
      const targetSummary=!w&&!maxed&&['answer','command'].includes(writeback.value)?
        route+' · '+writeback.selectedOptions[0].textContent:route
      if(recipient.textContent!==targetSummary)recipient.textContent=targetSummary
      field('workHint').textContent=maxed?route:t(
        limited&&selectedMode==='auto'?'仅导入清单内的文件，主端可在原任务追问。':modeHint[selectedMode])
      const hasTask=!!draft||!!taskText()?.trim()
      submit.textContent=t(hasTask?startLabel(selectedMode):'保存工作区')
      submit.disabled=busy||(!w&&!!maxed)
      const delegate=input('workDelegateMask')
      delegate.disabled=!!w||manifest()||!!limited
      if(delegate.disabled)delegate.checked=false
      field('workManualSkills').hidden=trust.checked
      trustImport.hidden=trust.checked
      trustImport.disabled=submit.disabled||!!w
      trustImport.textContent=t(!hasTask?'信任并一键导入':selectedMode==='confirm'?'信任并导入，稍后核对':'信任并开始任务')
    }
    // A recipient change must not silently carry over local opt-ins.
    const resetRecipient=()=>{
      writeback.value='review'
      searchField.checked=false
      input('workDelegateMask').checked=false
      if(trust.checked||notes.size){
        notes.clear()
        trust.checked=false
        invalidate()
      }
    }
    select('workAssistant').onchange=siteField.onchange=resetRecipient
    // Use the normal validated save path, including any preview identity,
    // draft revision, file restrictions and the chosen launch mode.
    trustImport.onclick=()=>{
      if(busy||host.working()||selected()||submit.disabled||!form.reportValidity())return
      trust.checked=true
      // A pinned preview must still match after opting in to instructions.
      if(!manifest())invalidate()
      update()
      submit.click()
    }
    trust.onchange=()=>invalidate()
    const choosePreset=(id:'review'|'standard'|'autonomous'|'all_allow')=>{
      levelField.value=id==='review'?'read':'exec'
      modeField.value='auto'
      searchField.checked=!searchField.disabled&&['all_allow','autonomous'].includes(id)
      input('workPersistent').checked=id==='all_allow'
      if(id==='all_allow'&&!existing&&select('workCapacity').value==='standard'){
        select('workCapacity').value='large'
        select('workCapacity').dispatchEvent(new Event('change',{bubbles:true}))
      }
      compute.preset(id)
      invalidate()
      update()
    }
    field('workReview').onclick=()=>choosePreset('review')
    field('workStandard').onclick=()=>choosePreset('standard')
    field('workAuto').onclick=()=>choosePreset('autonomous')
    full.onclick=()=>{if(!full.disabled)choosePreset('all_allow')}
    const invalidate=(clear=false)=>{
      // Option changes can invalidate the file list, but never unbind a
      // previewed directory until the user actually changes the path.
      if(clear){previewIdentity=undefined;notes.clear();trust.checked=false;writeback.value='review';update()}
      preview=undefined;tree=undefined
      area.replaceChildren()
    }
    const capacity=mountCapacity(root,existing?.capacity??proposal?.capacity,invalidate)
    const inspect=async(fn:()=>Promise<void>)=>{
      if(busy||host.working())return
      // These reads never save or launch anything. Keep the dialog dismissible
      // while preventing an overlapping preview or submission.
      busy=true
      submit.disabled=true
      const actions=root.querySelectorAll<HTMLButtonElement>('#workPreview,#workPick,#workExpand,#workSuggest')
      for(const button of actions)button.disabled=true
      field('formError').textContent=''
      try{await fn()}
      catch(error){if(root.isConnected)field('formError').textContent=t(String(error))}
      finally{
        busy=false
        for(const button of actions)button.disabled=false
        if(root.isConnected)update()
      }
    }
    const pick=field<HTMLButtonElement>('workPick')
    if(pick)pick.onclick=()=>inspect(async()=>{
      const prior=folder.value
      const result=await rpc<{folder?:string}>('pick')
      if(!root.isConnected||folder.value!==prior||!result.folder)return
      folder.value=result.folder
      invalidate(true)
    })
    const listContents=async()=>{
      const value=folder.value.trim()
      if(!value){folder.focus();throw Error(t('请选择或粘贴项目目录。'))}
      const data={capacity:capacity(),mode:modeField.value,workspace_cli:compute.workspaceCli(),include:include(),folder:value,bundle:name.value.trim()||undefined,...instructions(),ignore:ignore(),file_scope:fileScope()}
      const result=await rpc<ProjectPreview>('preview',data)
      if(!root.isConnected||value!==folder.value.trim()||data.bundle!==(name.value.trim()||undefined)||data.ignore!==ignore()||data.include!==include()||data.mode!==modeField.value||data.workspace_cli!==compute.workspaceCli()||
         data.trust_instructions!==trust.checked||data.include_skills!==input('workSkills').checked||!sameCapacity(data.capacity,capacity())||
         JSON.stringify(data.file_scope)!==JSON.stringify(fileScope()))return
      preview=result
      previewIdentity=result.identity
      area.innerHTML=localize(previewMarkup(result,notes,trust.checked))
      tree=mountImportTree(area,result,{include:data.include,ignore:data.ignore,fixed:!!data.file_scope,notes,readOnly:!!proposedFiles},scope=>{
        if(proposedFiles)return
        field<HTMLTextAreaElement>('workInclude').value=scope.include
        field<HTMLTextAreaElement>('workIgnore').value=scope.ignore
        input('workLimitFiles').checked=!!scope.files
        field('workScopeEditor').hidden=!scope.files
        field<HTMLTextAreaElement>('workScope').value=scope.files?.join('\n')??''
        update()
      })
      tree?.setLocked(manifest())
      const picker=area.querySelector<HTMLDetailsElement>('.importTree')
      if(picker)picker.open=true
      for(const toggle of area.querySelectorAll<HTMLInputElement>('[data-note]')){
        const file=result.notes[Number(toggle.dataset.note)].file
        toggle.onchange=()=>{
          if(toggle.checked)notes.add(file);else notes.delete(file)
          const scope=input('workLimitFiles')
          if(scope?.checked){
            const files=new Set(field<HTMLTextAreaElement>('workScope').value.split('\n').filter(Boolean))
            if(toggle.checked)files.add(file);else files.delete(file)
            field<HTMLTextAreaElement>('workScope').value=[...files].join('\n')
          }
          tree=undefined
          void inspect(listContents)
        }
      }
      const expand=field<HTMLButtonElement>('workExpand')
      if(expand){
        if(select('workCapacity').value!=='standard')expand.hidden=true
        expand.onclick=()=>inspect(async()=>{
          const mode=select('workCapacity')
          mode.value='large'
          mode.dispatchEvent(new Event('change',{bubbles:true}))
          await listContents()
        })
      }
      const apply=field<HTMLButtonElement>('workSuggest')
      if(apply)apply.onclick=()=>inspect(async()=>{
        field<HTMLTextAreaElement>('workIgnore').value=[ignore().trimEnd(),result.suggestions].filter(Boolean).join('\n')
        invalidate()
        await listContents()
      })
      area.scrollIntoView({block:'nearest'})
    }
    const previewButton=field<HTMLButtonElement>('workPreview')
    previewButton.onclick=()=>inspect(listContents)
    // Enter in a path field is a local preview, never an implicit grant.
    folder.onkeydown=ev=>{
      if(ev.key!=='Enter'||ev.isComposing||ev.keyCode===229)return
      ev.preventDefault()
      if(!ev.repeat)previewButton.click()
    }
    if(!proposedFiles){
      input('workLimitFiles').onchange=()=>{
        field('workScopeEditor').hidden=!input('workLimitFiles').checked
        invalidate()
      }
      field('workScope').oninput=()=>invalidate()
    }
    input('workLock').onchange=()=>tree?.setLocked(manifest())
    input('workSkills').onchange=()=>invalidate()
    folder.oninput=()=>invalidate(true)
    for(const key of ['run-cli','run-team','run-studio','run-defaults']){
      field(key).addEventListener(key==='run-cli'?'change':'click',()=>{invalidate();update()})
    }
    levelField.onchange=modeField.onchange=name.oninput=field('workIgnore').oninput=field('workInclude').oninput=()=>invalidate()
    if(request)request.oninput=()=>{text=request.value;update()}
    root.onchange=()=>update()
    if(stale)resetRecipient()
    update()
    if(!existing&&!draft&&desktop())folder.focus({preventScroll:true})
  }

  async function handle(arg:string){
    const [op,bundle]=arg.split('/')
    if(op==='start'&&choose()){
      if(!text.trim()){
        document.getElementById('workTask')?.focus()
        throw Error(t('请填写任务要求。'))
      }
      return use(choose()!,undefined,text)
    }
    const draft=op==='draft'?host.current():undefined
    if(op==='draft'){
      if(!draft)return
      check(draft)
    }
    const list=await rpc<List>('list')
    if(draft)check(draft)
    if(op==='manage')return manage(list)
    if(op==='add'||op==='start'||op==='draft')return edit(list,{draft,withTask:op==='start'})
    const w=list.items.find(w=>w.bundle===(op==='current'?selection:bundle))
    if(!w)throw Error(t('工作区已变化，请刷新。'))
    if(op==='edit'||op==='current')return edit(list,{existing:w})
    if(op==='revoke')return revoke(w)
    if(op==='select')return startSaved(w)
  }
  return {handle,mount}
}
