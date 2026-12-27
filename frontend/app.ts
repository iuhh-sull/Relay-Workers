import {ProjectBoard} from './components/project-board.js'
import {imagesDialog} from './components/images.js'
import {computeFields,mountCompute,tr} from './components/compute-fields.js'
import {renderDialog} from './components/render.js'
import {collectionFlow} from './components/collection.js'
import {recoveryFlow} from './components/recovery-flow.js'
import {mountScopeFiles,scopeFiles} from './components/scope-files.js'
import {fileProgress} from './components/file-progress.js'
import {instructionProfile} from './components/instruction-profile.js'
import {sandboxDialog} from './components/sandbox.js'
import {storageDialog,pickStorageFolder} from './components/storage.js'
import {taskToolDialog} from './components/task-tools.js'
import {processSettingsDialog} from './components/process-settings.js'
import {clientExport} from './components/client-export.js'
import {editSiteDialog,siteCatalog} from './components/sites.js'
import {notificationDialog} from './components/notifications.js'
import {monitorDialog,exportMonitor,clearMonitor} from './components/monitor.js'
import {readProject} from './components/project-config.js'
import {taskMemoryPane,readTaskMemory,taskMemoryAction} from './components/task-memory.js'
import {scheduleFields,readSchedule,scheduleReport} from './components/schedule.js'
import {applyCeiling,ceilingDialog} from './components/ceiling.js'
import {quickStart,applyPreset,environmentDialog} from './components/quick-start.js'
import {workspaceFlow} from './components/workspace.js'
import {taskForm} from './components/submissions.js'
import {registerDialog,sitesDialog} from './components/sites.js'
import {waiting,waitTime,waited,remaining} from './components/gateway-view.js'
import {transferDialog} from './components/transfer.js'
import {scopeFields,wireScope,chosenCopies,editTaskScope,bindDraftDialog} from './components/scope.js'
import {localMemory,manageMemory} from './components/memory.js'
import {downloadArchive,downloadArtifact,downloadPatch,recoveryCopies} from './components/artifacts.js'
import {decisionDialog} from './components/decision.js'
import {peerReviewDialog} from './components/peer-review.js'
import {compareDialog} from './components/compare.js'
import {taskNotesFields,wireTaskNotes,chosenNotes} from './components/task-notes.js'
import {assistantsView,centers,managementPanel,manageAction} from './components/management.js'
import {Timeline} from './components/timeline.js'
import {latestTools} from './components/tool-activity.js'
import {readDetail} from './components/detail.js'
import {post,action,acknowledge,active,ended,pending,direct,restorable,afterReply,upgradeOnSend,queue,validId,onUpdate,visibleRange,
  UnconfirmedResponse,type Job,type Page,type Detail,type Data,type Bucket} from './components/protocol.js'
import {HistoryLists,recordMenu,recordAction,changeRecord} from './components/job-history.js'
import {initializeLocale,locale,setLocale,t,localize,localizePage,type Locale} from './components/i18n.js'
import {btn,board,blank,banner,demoSample,e,icon,identity,insights,jobCard,label,pane,pairs,pre,queueView,status,structured,tabs,taskNavigation,taskSettings,scopeSummary} from './components/view.js'
import {syncText,workspaceSyncButton,workspaceSyncStatus,workspaceSyncSuccess} from './components/view.js'
import {terminalSearch} from './components/terminal-search.js'
import {ConsoleView} from './components/terminal.js'
import {consoleLayout,nativeConsole} from './components/console-layout.js'
import {continuityFields,readContinuity,updateContinuity} from './components/continuity.js'
import {writeParams,queueChange,sendMessage,readView,canSend,canContinue,values} from './components/actions.js'
import {beginSubmission,bindReceipt,latestSubmission,receiptStatus,reconcileReceipt,shouldCheck,type Draft,type Submission} from './components/receipts.js'

const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T
const button=(id:string)=>$<HTMLButtonElement>(id)
const body=document.body, modal=$<HTMLDialogElement>('modal'), form=$<HTMLFormElement>('form')
const message=$<HTMLTextAreaElement>('message'), query=$<HTMLInputElement>('query')
const project=$<HTMLSelectElement>('project'), filter=$<HTMLSelectElement>('filter')
const content=$('content'), list=$('jobs')
const drafts=new Map<string,Draft>(), scrolls=new Map<string,number>()
let composing=false
let lastNotice=''
let markup=new WeakMap<Element,string>()
let jobs:Job[]=[], filtered:Job[]=[], metadata:Page|undefined, more=false
let current:Detail|undefined, extra:Data|undefined, readError='', id='', mode='home', tab='chat'
let diffFile=0,diffKey=''
let diffLayout:'side-by-side'|'line-by-line'='line-by-line'
let beside=false, managed='', assigned=''
let readSeq=0, detailSeq=0, frame=0, fontSize=14
let listing=false, reloadList=false, loadNext=false
const timeline=new Timeline()
let diagnostics:Data|undefined, reading='', needsRead=false, needsFull=false
let detailController=new AbortController(),lastDetailStart=0
let compactSince=0, warned=false, working=false, split=false, connected=false, stale=false
let waitKey='',waitStart=0,waitWarned=false,lastGatewayRead=0
const longWait='已等待两分钟。可在恢复页核对进度和操作，无需重复提交。'
const pageSize=60
const records=new HistoryLists()
let bucket:Bucket='main'
function render(el:HTMLElement,html:string) {
  html=localize(html)
  if (markup.get(el)===html) return false
  const open=[...el.querySelectorAll<HTMLDetailsElement>('details:not([data-tools])')].map(item=>item.open)
  const tools=new Map([...el.querySelectorAll<HTMLDetailsElement>('details[data-tools][open]')].map(item=>
    [item.dataset.tools,{scroll:item.querySelector('.toolBody')?.scrollTop??0,focused:item.firstElementChild===document.activeElement}]))
  const focus=el.contains(document.activeElement)?document.activeElement as HTMLElement:undefined
  el.innerHTML=html
  markup.set(el,html)
  if(focus?.dataset.do) {
    const replacement=[...el.querySelectorAll<HTMLElement>('[data-do]')].find(item=>
      item.dataset.do===focus.dataset.do && item.dataset.arg===focus.dataset.arg)
    replacement?.focus({preventScroll:true})
  }
  el.querySelectorAll<HTMLDetailsElement>('details:not([data-tools])').forEach((item,i)=>{if(i<open.length)item.open=open[i]})
  el.querySelectorAll<HTMLDetailsElement>('details[data-tools]').forEach(item=>{
    const state=tools.get(item.dataset.tools)
    if(!state)return
    item.open=true
    item.querySelector('.toolBody')!.scrollTop=state.scroll
    if(state.focused)item.querySelector('summary')!.focus({preventScroll:true})
  })
  return true
}
function warn(text:string) {
  lastNotice=text
  $('notice').hidden=false
  $('notice').querySelector('span')!.textContent=t(text)
}
const terminal=new ConsoleView($('xterm'),$('frames'),controls,warn)
const findTerminal=terminalSearch(terminal)
const surface=consoleLayout()
const flowHost={dialog,current:()=>current,guard:assertCurrent,refresh,warn}
const collection=collectionFlow(flowHost)
const recovery=recoveryFlow(flowHost)
const projectBoard=new ProjectBoard()
function refreshWithBoard(){
  projectBoard.reset()
  renderInsights()
  refresh()
}
function renderInsights(){
  if(current)render($('insights'),insights(current)+projectBoard.view(current.job_id))
}
const projectsFlow=workspaceFlow({form,dialog,working:()=>working,refresh:refreshWithBoard,openJob,warn,current:()=>current,guard:assertCurrent,
  page:()=>metadata,assistant:()=>assigned||'default',provider:()=>preference('provider'),remember:value=>preference('provider',value)})
function preference(key:string,write?:string) {
  try {
    if(write!==undefined) localStorage.setItem('relay.ui.'+key,write)
    return localStorage.getItem('relay.ui.'+key)
  } catch {return null}
}
function theme(value:string) {
  document.documentElement.dataset.theme=value
  terminal.applyTheme()
  preference('theme',value)
  const control=button('themeMode')
  const black=value==='dark'||value==='system'&&matchMedia('(prefers-color-scheme: dark)').matches
  control.textContent=black?'◐':'◑'
  control.title=t(black?'切换到白色主题':'切换到黑色主题')
  control.setAttribute('aria-label',control.title)
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change',()=>{
  if((preference('theme')??'system')==='system')theme('system')
})
function jobsView() {
  const {start,end}=visibleRange(filtered.length,list.scrollTop,list.clientHeight)
  render(list,filtered.length?
    `<div style="height:${start*74}px"></div>${filtered.slice(start,end).map(j=>jobCard(j,id)).join('')}<div style="height:${Math.max(0,filtered.length-end)*74}px"></div>`:
    blank(metadata?'暂无匹配的会话':'正在加载会话…'))
}
function navigation() {
  const view=filter.value==='archive'||filter.value==='trash'?filter.value:'main'
  if(view!==bucket){
    bucket=view
    list.scrollTop=0
    void refreshList()
  }
  const rows=records[bucket].rows
  more=records[bucket].pages.more
  if(current) {
    const selected=rows.find(j=>j.id===current?.job_id)
    if(selected&&new Date(selected.updated).getTime()<=new Date(current.updated).getTime()) {
      selected.status=current.status
      selected.event=current.event
      selected.awaiting_input=current.awaiting_input
      selected.paused=current.paused
      selected.stuck=current.stuck?.level==='pause'||undefined
      selected.updated=current.updated
    }
  }
  const q=query.value.trim().toLowerCase()
  const selected=project.value
  const projects=new Set([...jobs,...(bucket==='main'?[]:rows)].map(j=>j.project).filter((p):p is string=>!!p))
  if(selected)projects.add(selected)
  if(render(project,'<option value="">所有项目</option>'+[...projects].map(p=>`<option>${e(p)}</option>`).join('')))
    project.value=projects.has(selected)?selected:''
  const match=(j:Job)=>(!assigned||(j.assistant_id??'default')===assigned)&&(!project.value||j.project===project.value) &&
    [j.title,j.id,j.model,j.provider,j.role,label(j.role),label(j.provider),j.assistant_id].join(' ').toLowerCase().includes(q)
  const matches=jobs.filter(match)
  const test:Record<string,(j:Job)=>boolean>={
    active:j=>active(j.status)&&!j.paused,
    pending:j=>pending(j.status)||!!j.paused&&!ended(j.status),
    done:j=>['answered','completed'].includes(j.status),
    sleep:j=>['sleeping','hibernating'].includes(j.status)
  }
  filtered=bucket==='main'?matches.filter(j=>test[filter.value]?.(j)??true):rows.filter(match)
  $('count').textContent=String(matches.filter(j=>pending(j.status)||j.paused&&!ended(j.status)).length)
  $('loaded').textContent=t(`${filtered.length} / 已加载 ${rows.length}`)
  const cleanup=bucket==='trash'?metadata?.cleanup:undefined
  $('cleanup').hidden=!cleanup?.length
  render($('cleanup'),cleanup?.length?'部分本地副本待清理'+cleanup.map(c=>btn('cleanupRecord','重试清理 · '+c.id.slice(0,8),c.id)).join(''):'')
  $('more').hidden=!more
  const running=matches.filter(j=>active(j.status)&&!j.paused)
  render($('activity'),running.map(j=>`<button data-do="job" data-arg="${e(j.id)}" title="${e(j.title)}">${e(label(j.role))} ${status(j.status,j.awaiting_input,j.paused,j.stuck)}</button>`).join('')||'<small>暂无活动</small>')
  jobsView()
  if (!id && mode!=='assistants' && !Object.hasOwn(centers,mode)) {
    const home=mode==='home'&&bucket==='main'&&metadata&&!metadata.demo
    const workspaces=home?metadata?.workspaces:undefined
    const focus=document.activeElement as HTMLTextAreaElement|null
    const caret:[number,number]|undefined=focus?.id==='workTask'?[focus.selectionStart,focus.selectionEnd]:undefined
    const changed=render($('overview'),(assigned?btn('unassign','清除助手筛选 · '+assigned):'')+
      (home?quickStart(metadata?.storage,workspaces):'')+board(filtered,mode,metadata?.demo,bucket,!!workspaces))
    if(workspaces&&changed)projectsFlow.mount($('overview'),caret)
  }
  document.querySelectorAll('#rail nav button').forEach(b=>b.classList.toggle('chosen',!id && b.getAttribute('data-do')===mode))
}
function receiptView(d:Detail) {
  const record=latestSubmission(d.job_id)
  $('receipt').hidden=!record
  if(!record)return
  const state=record.receipt?.state
  const tone=state==='accepted'?'live':state==='queued'||state==='claimed'?'quiet':'warn'
  render($('receipt'),`<span class="${tone}">${e(receiptStatus(record))}</span>`+
    btn('receipt','查看回执',record.operation,'',record.busy?'正在提交':''))
}
function inTransit(job:string) {
  const record=latestSubmission(job)
  return new Set(record?.messageId && (record.busy||record.receipt?.state==='claimed'||record.receipt?.state==='accepted')?
    [record.messageId]:[])
}
function controls() {
  const d=current
  if (!d) return
  const controlled=terminal.writable
  const native=d.native_terminal&&nativeConsole(d)
  const canNativeAttach=!!native&&(d.live||d.can_native_attach===true)
  const external=native&&d.native_attached
  $('composer').classList.toggle('terminalOwned',!!(controlled||external))
  if(!external&&lastNotice==='已在系统终端接管，关闭窗口或按 Ctrl+] 归还。'){
    $('notice').hidden=true
    lastNotice=''
  }
  $('owner').textContent=t(controlled?'已接管 · 世代 '+terminal.control?.generation:external?'本地 CLI 已接管':'只读观察')
  for (const key of ['take','terminalTake']) {
    const el=button(key)
    el.classList.toggle('primary',!!native&&!external&&!controlled)
    el.textContent=t(controlled?'归还':external?'本地 CLI 已接管':native?'接管到本地 CLI':'接管')
    el.disabled=working || (!controlled && (!canNativeAttach&&(!d.live||!terminal.supported) || !!external || stale))
    el.title=t(external?'关闭本地窗口或按 Ctrl+] 归还':native&&!controlled?(d.live?'在系统终端打开当前 Codex CLI 会话':'恢复原任务并在系统终端接管'):el.disabled?'需要在线终端与本地组件':'')
  }
  button('takeInline').hidden=!native||!d.live||controlled||!!external
  button('takeInline').disabled=working||!terminal.supported||stale
  const blocked=working||stale||!!latestSubmission(d.job_id)?.busy
  receiptView(d)
  $('length').textContent=message.value.length+' / 8000'
  const schedule=afterReply(d,message.value,terminal.control)
  const steerLive=schedule&&d.can_steer_live===true
  button('send').textContent=t(upgradeOnSend(d)?'切换到新版并发送':d.status==='interrupted'?'继续并发送':
    steerLive?'立即补充':schedule?'答复后发送':queue(d).length?'排队':restorable(d)||canContinue(d)?'唤醒并发送':direct(d)?'发送':'排队')
  button('send').classList.toggle('primary',!!message.value.trim()||!native||!!controlled)
  button('send').disabled=blocked || composing || !canSend(d) || !message.value.trim()
  button('queueOnly').hidden=!schedule
  button('queueOnly').disabled=button('send').disabled
  button('afterReply').hidden=!steerLive
  button('afterReply').disabled=button('send').disabled
  message.placeholder=t(canSend(d)?'Enter 提交，Shift + Enter 换行':'当前无法发送，可在本页保留草稿')
  const pause=button('pause')
  const paused=d.status==='paused'||(d.paused??diagnostics?.paused===true)
  const caps=d.capabilities??diagnostics?.capabilities as Record<string,unknown>|undefined
  pause.textContent=t(paused?'继续':'暂停')
  pause.disabled=blocked||ended(d.status)||d.status==='awaiting_confirmation'||caps?.[paused?'resume':'pause']===false
  pause.title=t(pause.disabled?'当前状态无法操作':'暂停保留消息队列，继续后仍需核对中断请求')
  const steer=!!d.turnId && d.capabilities?.steer===true && !paused && !d.legacy && !queue(d).length && !controlled && !external
  button('steer').hidden=!steer
  button('steer').disabled=blocked || composing || !steer || !message.value.trim()
  button('steer').title=t(steer?'仅插入当前轮次':'当前运行时不支持插话，可排到下一轮')
  const interrupt=!!d.turnId && d.capabilities?.interrupt===true && !paused && !d.legacy && !controlled && !external
  button('interrupt').disabled=blocked || !interrupt
  button('interrupt').title=t(interrupt?'停止当前轮，保留队列和草稿':'当前运行时不支持单独停止本轮')
  button('terminalPaste').disabled=blocked||!controlled||!!paused
  button('terminalEffort').disabled=blocked||!controlled||d.status!=='answered'||!!paused||!!d.retry
  button('terminalEffort').hidden=!!d.demo
  button('terminalEffort').title=t('答复后接管终端，授权下一轮使用指定档位')
  $('queueCount').textContent=t(`消息队列 · ${queue(d).length}${queue(d)[0]?.delivery_state==='uncertain'?' · 待核对':queue(d)[0]?.delivery_state?' · 等待回执':''}`)
  $('outbox').hidden=!queue(d).length
}
// A large scan must not lock the terminal, navigation or an unrelated job.
const syncing=new Set<string>()
const waitingForSync=new Map<string,string>()
function syncControls(d:Detail){
  const busy=syncing.has(d.job_id)
  render($('tabs'),taskNavigation(tab)+workspaceSyncButton(d,busy))
  render($('taskOptions'),taskSettings(d,busy))
}
// The action receipt can arrive before detail, without its warnings.
function announceSync(d:Detail){
  const sync=d.workspace_sync,operation=waitingForSync.get(d.job_id)
  if(operation&&sync?.state&&(sync.state==='done'||sync.state==='failed')&&(!sync.operation||operation===sync.operation)){
    waitingForSync.delete(d.job_id)
    const summary=workspaceSyncSuccess(sync)
    if(summary)warn(summary)
  }
}
async function syncWorkspace(d:Detail,reviewSkipped=false){
  const job=d.job_id,sync=d.workspace_sync
  if(syncing.has(job)||!sync?.available||sync.state==='queued'||sync.state==='applying')return
  assertCurrent(d)
  const operation_id=crypto.randomUUID()
  syncing.add(job)
  syncControls(d)
  try{
    const response=await fileProgress(syncText('正在检查工作区中的变更…','Checking for workspace changes…'),
      ()=>action('local_workspace_sync',{job_id:job,revision:d.revision,operation_id,...reviewSkipped?{review_skipped:true}:{}}))
    if(response.ok!==true||(response.state!=='queued'&&response.state!=='done')||
      response.operation!==undefined&&response.operation!==operation_id||
      response.conflicts!==undefined&&(!Array.isArray(response.conflicts)||response.conflicts.some(v=>typeof v!=='string')))
      throw Error(syncText('未收到匹配的工作区同步回执，请刷新核对。','Sync receipt missing or mismatched. Refresh to verify.'))
    if(current?.job_id!==job)return
    waitingForSync.set(job,operation_id)
    const latest=current.workspace_sync
    // The event stream may already have delivered the final state.
    if(latest?.operation!==operation_id||!latest.state||latest.state==='queued'){
      current.workspace_sync={available:latest?.available??true,state:response.state,operation:operation_id,
        added:typeof response.added==='number'?response.added:undefined,skipped:typeof response.skipped==='number'?response.skipped:undefined,
        refreshed:typeof response.refreshed==='number'?response.refreshed:undefined,
        unknown:typeof response.unknown==='number'?response.unknown:undefined,
        unsent:typeof response.unsent==='number'?response.unsent:undefined,
        warnings:typeof response.warnings==='number'?response.warnings:undefined,
        conflicts:response.conflicts as string[]|undefined}
    }
  }finally{
    syncing.delete(job)
    if(current?.job_id===job){
      syncControls(current)
      clock()
      void refreshDetail()
    }
  }
}
function saveScroll() {
  if (!id || content.hidden) return
  const key=id+'/'+tab
  if(content.scrollTop)scrolls.set(key,content.scrollTop)
  else scrolls.delete(key)
}
function renderPane(restore=false) {
  // A live terminal receives several preview updates per second. Avoid
  // reparsing the conversation and highlighting code in an invisible pane.
  if (!current) return
  if(tab==='terminal'){
    const area=$('terminalActivity')
    const tools=split||timeline.more?'':latestTools(timeline.lines)
    area.hidden=!tools
    render(area,tools)
    if(!split)return
  }
  const patchKey=[current.job_id,current.reply,current.patch_sha256].join('/')
  if(patchKey!==diffKey){diffKey=patchKey;diffFile=0}
  const before=content.scrollTop, follow=content.scrollHeight-content.clientHeight-before<36
  const paging=timeline.error?blank(timeline.error)+btn('historyPage','重试','0'):
    timeline.number>1||timeline.more?`<div class="wrap">${btn('historyPage','上一页','-1','',timeline.number>1?'':'首页')} 第 ${timeline.number} 页 ${btn('historyPage','下一页','1','',timeline.more?'':'末页')}</div>`:''
  const chat=()=>paging+pane(timeline.more?{...current!,answer:undefined,partial_text:undefined,preview_text:undefined}:current!,'chat',undefined,'',timeline.lines)
  const base=tab==='memory'?taskMemoryPane(extra,readError):tab==='chat'||tab==='terminal'?chat():pane(current,tab,extra,readError,[],diffLayout,diffFile)
  const changed=render(content,base+(extra&&Object.hasOwn(centers,tab)?managementPanel(tab,current.assistant_id??'default',extra,current):''))
  $('sideChat').hidden=tab!=='changes'||!beside
  if(!$('sideChat').hidden)render($('sideChat'),chat())
  mountScopeFiles(content,current)
  if(!$('sideChat').hidden)mountScopeFiles($('sideChat'),current)
  if (restore) content.scrollTop=scrolls.get(id+'/'+tab)??0
  else if (changed) content.scrollTop=follow && tab==='chat' && current.status!=='awaiting_confirmation'?content.scrollHeight:before
}
function clock() {
  if (!current) return
  const now=Date.now(),retry=waiting(current)
  const elapsed=compactSince?(now-compactSince)/1000:0
  render($('banner'),banner(current,elapsed)+workspaceSyncStatus(current))
  if (elapsed>=120 && !warned) {warned=true;warn('压缩已超过两分钟，消息仍可排队。请在恢复页核对进度。')}
  // Only update clocks in the open panes. Avoid rebuilding the view under
  // keyboard focus or resetting scroll position once a second.
  if(retry&&!retry.in_flight){
    const seconds=waited(retry,now)
    document.querySelectorAll('[data-wait-time]').forEach(el=>el.textContent=t(waitTime(retry,now)))
    if(seconds!==undefined)content.querySelectorAll('[data-wait-elapsed]').forEach(el=>el.textContent=t('已等 '+seconds+' 秒'))
  }
  content.querySelectorAll<HTMLElement>('[data-recheck]').forEach(el=>{
    const at=Number(el.dataset.recheck)
    el.textContent=t(at>now?remaining(at,now):'已到复查时间，请刷新')
  })
  const related=retry?(retry.in_flight?'':'retry/'+(retry.since??retry.attempt)):
    ['handoff','recovering'].includes(current.status)?current.status:''
  const key=related?current.job_id+'/'+related:''
  if(key!==waitKey){
    if($('notice').querySelector('span')!.textContent===longWait)$('notice').hidden=true
    waitKey=key
    waitStart=now
    waitWarned=false
  }
  const seconds=(retry&&waited(retry,now))??(now-waitStart)/1000
  if(key&&seconds>=120&&!waitWarned&&!document.hidden&&$('notice').hidden){
    waitWarned=true
    warn(longWait)
  }
}
function display(restore=false) {
  const d=current
  if (!d) return
  $('desk').hidden=false
  $('overview').hidden=true
  body.classList.add('has-job')
  render($('identity'),identity(d))
  renderInsights()
  render($('queue'),queueView(d,inTransit(d.job_id)))
  syncControls(d)
  $('console').hidden=tab!=='terminal'
  const native=tab==='terminal'&&nativeConsole(d)&&terminal.supported
  $('cliTools').hidden=!native
  $('composer').classList.toggle('cli',native&&!split)
  content.hidden=tab==='terminal'&&!split
  $('panes').classList.toggle('split',tab==='terminal'&&split || tab==='changes'&&beside)
  const snapshot=tab==='terminal'&&!d.live&&d.terminal_snapshot
  $('snapshot').hidden=!snapshot
  $('xterm').hidden=!!snapshot
  if(snapshot){
    terminal.stop()
    $('frames').textContent=t('历史画面 · 世代 '+snapshot.generation+' · 序号 '+snapshot.seq)
    findTerminal.snapshot(snapshot.data)
  }else if (tab==='terminal') {findTerminal.live();terminal.open(id,fontSize)}
  if (!d.live && terminal.control) void terminal.giveBack().catch(err=>warn(String(err)))
  clock()
  controls()
  renderPane(restore)
}
async function readTab(memoryPage?:Data,refreshCounters=false) {
  const seq=++readSeq
  if(!refreshCounters)extra=undefined
  readError=''
  if (!current || tab==='chat'||tab==='terminal') return
  if(tab==='logs'||tab==='execution'){renderPane();return}
  if(['usage','recovery'].includes(tab))lastGatewayRead=Date.now()
  const d=current
  try {
    const result=tab==='memory'?await readTaskMemory(d,memoryPage):await readView(d,tab)
    if (seq!==readSeq || d.job_id!==id) return
    if (result.job_id && result.job_id!==id) throw Error('返回任务编号不匹配')
    if(Object.hasOwn(centers,tab)&&result.assistant_id!==(d.assistant_id??'default'))throw Error('助手编号不匹配')
    extra=result
  } catch (err) {
    if (seq!==readSeq) return
    if(refreshCounters)extra=undefined
    readError=String(err)
  }
  renderPane()
  controls()
}
function selectTab(next:string) {
  if(!Object.hasOwn(tabs,next)) return
  saveScroll()
  if(current)surface.choose(current,next)
  tab=next
  body.classList.remove('full','inspecting')
  if(tab!=='terminal')findTerminal.close()
  if(tab!=='terminal' && !terminal.control) terminal.stop()
  void readTab()
  display(true)
  if(tab==='terminal'&&terminal.writable)terminal.focus()
  $('tabs').querySelector('.chosen')?.scrollIntoView({block:'nearest',inline:'nearest'})
}
function scheduleDetail(full=false){
  needsFull ||= full
  if(pendingDetail||!id||stopped)return
  pendingDetail=window.setTimeout(()=>{
    pendingDetail=0
    void refreshDetail(!needsFull)
  },Math.max(60,lastDetailStart+500-performance.now()))
}
async function loadHistory(d:Detail,move=0) {
  const newer=await timeline.load(d,move)
  if(id!==d.job_id)return
  if(newer&&current?.event===d.event)scheduleDetail(true)
  renderPane()
}
async function refreshDetail(light=false) {
  if(stopped)return
  if (!id) return
  if (reading===id) {needsRead=true;needsFull ||= !light;return}
  if(pendingDetail){window.clearTimeout(pendingDetail);pendingDetail=0}
  light=light&&!needsFull&&!stale
  needsFull=false
  lastDetailStart=performance.now()
  const target=id, seq=++detailSeq
  reading=id
  needsRead=false
  try {
    const d=await readDetail(target,light?current:undefined,detailController.signal)
    if (seq!==detailSeq || id!==target || (current && d.event<current.event)) return
    const first=!current, changed=current?.event!==d.event||current?.record_version!==d.record_version
    const reloadHistory=first || !!timeline.error || current?.interactions!==d.interactions || current?.reply!==d.reply ||
      changed&&timeline.lines.at(-1)?.kind==='tool'
    // Never pull a reader out of a settings, review or recovery panel on SSE.
    if(tab==='chat'&&(!current||!nativeConsole(current))&&document.activeElement!==message)
      tab=surface.initial(d,terminal.supported)
    current=d
    projectBoard.bind(d,detailController.signal,renderInsights)
    announceSync(d)
    if(changed)navigation()
    const submission=latestSubmission(d.job_id)
    if(submission&&shouldCheck(submission,d))void checkSubmission(submission)
    if(reloadHistory && (first||!!timeline.error||!timeline.more)) void loadHistory(d)
    stale=false
    if ((changed || !diagnostics) && (first || d.status==='paused' || diagnostics?.paused===true || diagnostics?.status!==d.status) && !ended(d.status) && d.status!=='awaiting_confirmation') {
      void action('worker_diagnostics',{job_id:target}).then(result=>{
        if (target===id && d.event===current?.event && result.job_id===id) {
          diagnostics=result
          controls()
        }
      }).catch(()=>{/* The legacy detail endpoint can still be used for reading. */})
    }
    if(d.status==='compacting') compactSince ||=Date.now()
    else {compactSince=0;warned=false}
    if(changed && tab!=='chat' && tab!=='terminal' && !['config','permissions','extensions','memory'].includes(tab)) void readTab()
    // Another process can change a shared cooldown without adding a task
    // event. Piggyback on the existing detail refresh, never on each tick.
    else if(!changed&&!document.hidden&&!d.demo&&!d.legacy&&['usage','recovery'].includes(tab)&&
      Date.now()-lastGatewayRead>=12000)void readTab(undefined,true)
    display(first)
  } catch(err) {
    if(seq!==detailSeq || target!==id) return
    stale=true
    if(!current) render($('overview'),blank(String(err))+btn('refresh','重新读取'))
    else {warn('详情读取失败，请刷新。'+String(err));controls()}
  } finally {
    if(seq===detailSeq) {
      reading=''
      if(needsRead) scheduleDetail()
    }
  }
}
async function refreshList(append=false) {
  if(stopped)return
  if(listing) {
    if(append) loadNext=true
    else reloadList=true
    return
  }
  listing=true
  button('more').disabled=true
  const view=bucket,offset=append?records[view].pages.offset:0
  try {
    const page=await post<Page>('list',{offset,limit:pageSize,bucket:view==='main'?undefined:view,history_after:records.cursor})
    if(!Array.isArray(page.jobs)) throw Error('列表格式异常')
    const keep=new Set([...drafts.keys(),id])
    const merged=records.merge(view,page,append,keep,pageSize)
    // A concurrent archive advances the history cursor even when we must
    // discard an appended page. Drop revoked notes before that early return.
    if(current&&projectBoard.invalidated(page)){
      projectBoard.reset()
      projectBoard.bind(current,detailController.signal,renderInsights)
      renderInsights()
    }
    if(!merged){
      reloadList=true
      return
    }
    jobs=records.main.rows
    for(const group of [records.main,records.archive,records.trash])for(const job of group.rows)keep.add(job.id)
    for(const move of page.moves??[]){
      if(move.bucket==='purged'){
        drafts.delete(move.id)
        keep.delete(move.id)
      }
      if(move.id!==id)continue
      if(move.bucket==='purged'||move.bucket==='trash'&&current?.bucket!=='trash'){
        message.value=''
        void overview('home')
      }else if(current?.record_version!==move.version)void refreshDetail()
    }
    for(const key of scrolls.keys())if(!keep.has(key.split('/')[0]))scrolls.delete(key)
    if(page.profile_issue&&page.profile_issue!==metadata?.profile_issue)warn(page.profile_issue)
    metadata=page
    $('demoFlag').hidden=!page.demo
    document.title=t(page.demo?'Relay Workers · 本地演练':'Relay Workers · 助手工作台')
  $('connection').textContent=t(connected?'● 实时':'定时刷新')
    navigation()
  } catch(err) {
    $('connection').textContent=t('连接异常 · 重试')
    if(!metadata||view!=='main')warn(String(err))
    if(!metadata)render(list,blank('暂时无法读取会话'))
  } finally {
    listing=false
    button('more').disabled=false
    if(loadNext && more&&!reloadList) {loadNext=false;void refreshList(true)}
    else {
      loadNext=false
      if(reloadList) {reloadList=false;void refreshList()}
    }
  }
}
function refresh() {if(stopped)return;if(reading!==id||current)void refreshDetail();void refreshList()}
function reset() {
  saveScroll()
  $('notice').hidden=true
  composing=false
  ++detailSeq
  detailController.abort()
  projectBoard.reset()
  render($('insights'),'')
  detailController=new AbortController()
  window.clearTimeout(pendingDetail)
  pendingDetail=lastDetailStart=0
  needsRead=needsFull=false
  reading=''
  diagnostics=undefined
  ++readSeq
  current=undefined
  timeline.reset()
  render($('terminalActivity'),'')
  render($('sideChat'),'')
  findTerminal.reset()
  id=''
  extra=undefined
  stale=false
  readError=''
  compactSince=0
  warned=false
  terminal.stop()
  tab='chat'
  $('desk').hidden=true
  $('overview').hidden=false
  $<HTMLDetailsElement>('outbox').open=false
  body.classList.remove('has-job','drawer','inspecting','full','focus')
  render(content,'')
  $('overview').scrollTop=0
}
function openJob(next:string) {
  if(!validId(next)) return warn('会话编号无效')
  if(next===id && current) {body.classList.remove('drawer');return}
  reset()
  id=next
  history.replaceState(null,'','#'+id)
  message.value=drafts.get(id)?.text??''
  render($('overview'),blank('正在读取会话…'))
  jobsView()
  void refreshDetail()
}
function renderManagement(data:Data) {
  const title=`<div class="row"><h1>${e(centers[mode])}</h1>${btn('assistants','返回助手')}${btn('manage','刷新',mode+'/'+managed)}</div>`
  render($('overview'),mode==='assistants'?assistantsView(data):title+managementPanel(mode,managed,data))
}
async function overview(next:string) {
  reset()
  history.replaceState(null,'',location.pathname)
  const priorMode=mode
  mode=next
  if(mode==='assistants') assigned=''
  if(mode==='pending') filter.value='pending'
  else if(priorMode==='pending'&&filter.value==='pending') filter.value='all'
  navigation()
  if(Object.hasOwn(centers,mode)) {
    const seq=++readSeq
    render($('overview'),blank('正在读取…'))
    try{
      const result=await action('local_'+mode,{op:mode==='config'?'get':'list',assistant_id:managed})
      if(seq!==readSeq)return
      if(result.assistant_id!==managed)throw Error('返回助手不匹配')
      extra=result
      renderManagement(result)
    }catch(err){if(seq===readSeq)render($('overview'),blank(String(err))+btn('assistants','返回助手'))}
    return
  }
  if(mode==='assistants') {
    const seq=++readSeq
    render($('overview'),blank('正在读取助手…'))
    try {
      const data=await action('assistant_list')
      if (seq===readSeq) {
        extra=data
        renderManagement(data)
      }
    } catch(err) {
      if(seq===readSeq) render($('overview'),blank(String(err))+btn('assistants','重新读取'))
    }
  }
}

type Submit=(fields:Record<string,string>)=>Promise<void>|void
let submit:Submit|undefined
function dialog(title:string,fields:string,caption='',handler?:Submit) {
  $('notice').hidden=true
  $('fields').oninput=$('fields').onchange=null
  $('workTarget').textContent=''
  $('dialogTitle').textContent=t(title)
  $('fields').innerHTML=localize(fields)
  $('fields').scrollTop=0
  $('formError').textContent=''
  button('submit').textContent=t(caption)
  button('submit').classList.remove('destructive')
  button('submit').hidden=!handler
  submit=handler
  if(!modal.open) modal.showModal()
}
function report(title:string,result:unknown) {dialog(title,structured(result))}
function dismiss() {
  modal.close()
  // Discard the form, selected files and callback before the next dialog.
  submit=undefined
  $('fields').replaceChildren()
  $('formError').textContent=''
  $('workTarget').textContent=''
  $('dialogTitle').textContent=''
  body.classList.remove('drawer','inspecting')
}
async function run(fn:()=>Promise<void>) {
  if(working) return
  working=true
  button('submit').disabled=true
  controls()
  try {await fn()}
  catch(err) {
    const text=(err instanceof UnconfirmedResponse?err.message:String(err))+'。请核对当前状态，未自动重试。'
    if(modal.open) $('formError').textContent=t(text)
    else warn(text)
    void refreshDetail()
  } finally {working=false;button('submit').disabled=!!form.querySelector('#workSite:invalid');controls()}
}
form.onsubmit=ev=>{
  ev.preventDefault()
  const callback=submit
  if(callback) void run(async()=>{
    await callback(Object.fromEntries(new FormData(form)) as Record<string,string>)
    if(submit===callback) dismiss()
  })
}
const input=(name:string,title:string,value='',max=8000)=>`<label>${e(title)}<textarea rows="4" name="${name}" required maxlength="${max}">${e(value)}</textarea></label>`
async function newTask(chosen='default',sample=false,preset='',clone?:Detail) {
  const assistants=(await action('assistant_list')).assistants
  if(!Array.isArray(assistants)||!assistants.some(v=>v.assistant_id===chosen))throw Error('未找到助手，请刷新')
  if(!metadata?.providers?.length)return dialog('先登记交互站点','<p>请在站点与限额中登记公开 HTTPS 站点或本机回环网关，并指定默认模型。</p>'+btn('siteNew','登记站点'))
  if(!metadata.roles?.length)throw Error('没有可选的角色，请检查配置')
  const {roles,providers,demo}=metadata
  if(sample&&!demo)throw Error('只能在本地演练中试用示例')
  const opts=(list:string[])=>list.map(v=>`<option value="${e(v)}">${e(label(v))}</option>`).join('')
  const providerOptions=(list:typeof providers)=>list.map(p=>`<option value="${e(p.id)}">${e(p.id)}${!demo&&p.host?' · '+e(p.host):''}${p.paused?' · 已暂停':''}</option>`).join('')
  const provider=providers.find(p=>p.id===(clone?.provider??preference('provider')))??(demo||providers.length===1?providers[0]:undefined)
  const assistantVersion=(id:string)=>assistants.find(a=>a.assistant_id===id)?.version
  const create=taskForm()
  let changes=0
  dialog(demo?'新建本地演练任务':'新建任务',`${input('task',demo?'输入需要统计的示例文字和数字':'任务要求 · 仅限公开或已批准的材料',sample?t(demoSample):'',16000)}
    ${clone?'<p>沿用助手、站点、模型、权限和提醒值。请重新输入任务并选择副本。不会复制旧正文、命令规则或消息。</p>':''}
    <label>绑定助手<select name="assistant_id">${assistants.map(a=>`<option value="${e(a.assistant_id)}" ${a.assistant_id===chosen?'selected':''}>${e(a.assistant_id==='default'?'默认助手':a.assistant_id)} · 版本 ${e(a.version)}${a.model?' · '+e(a.model):''}${a.effort?' · '+e(a.effort):''}</option>`).join('')}</select></label>
    <div class="grid">
    <label ${demo?'hidden':''}>渠道<select name="provider" required><option value="">请选择交互站点</option>${providerOptions(providers)}</select></label>
    <label>角色<select name="role">${opts(roles)}</select></label>
    <label ${demo?'hidden':''}>模型覆盖<input name="model" maxlength="96" list="siteModels"><datalist id="siteModels"></datalist><small id="siteModelHint"></small></label>
    <label ${demo?'hidden':''}>推理档位<select name="effort"></select></label>
    </div>
    <small id="ceilingHint"></small>
    ${scopeFields(demo,sample)}
    ${demo?'':taskNotesFields()}
    <details ${demo?'hidden':''}><summary>提醒与接力</summary>
      <div class="grid"><label>时间提醒（秒）<input type="number" min="1" max="604800" name="timeout" placeholder="不提醒"></label>
      <label>轮数提醒<input type="number" min="1" max="100000" name="max_turns" placeholder="不提醒"></label>
      <label>Token 提醒<input type="number" min="1" max="1000000000" name="token_budget" placeholder="不提醒"></label>
      <label ${metadata?.finite_token_pool?'':'hidden'}>Token 调度预留<input type="number" min="1" max="1000000000" name="token_reservation" placeholder="仅有限调度池使用，留空沿用初始提醒值"></label>
      <label>手动接力候选<select name="backup"></select></label></div>
      <p>手动接力时另选材料并确认站点。达到提醒值后任务继续运行，不限制费用。</p>
      <div id="directChoices" hidden>
       <label class="ack"><input type="checkbox" name="auto_switch" value="yes">允许本单在下列直连站点之间自动切换</label>
       <fieldset id="directTargets" hidden disabled><legend>备用直连站点</legend>
        <div id="directSites"></div>
        <small>最多另选 7 个。主站与勾选站点均可收到副本内容、对话和工具结果。模型名保持不变，按列表顺序切换。使用按站授权的项目说明时仅能手动接力。</small>
       </fieldset>
       <small>可在「独立助手 → 权限上限」设置自动切站默认值。</small>
      </div>
    </details>
    ${demo?'':computeFields()}
    ${scheduleFields(jobs)}
    ${continuityFields('task',provider?.effective_continuity)}
    ${demo?'':'<label class="ack"><input type="checkbox" name="inline_preview" value="yes">在这里核对并启动，免去跳转确认</label>'}
    <p id="routeSummary">${demo?'本机按规则统计，不联网、不执行命令。创建后请核对内容并确认启动。':'创建后需核对实际发送内容和所选站点并确认启动。'}</p>`,'创建并核对',async fields=>{
    if(!fields.task.trim()) throw Error('请输入任务要求')
    if(!fields.provider)throw Error('请选择允许的交互站点')
    const {task,provider,role,assistant_id,model,access,effort,backup,public_search,timeout,max_turns,token_budget}=fields
    const params={task,provider,role,assistant_id,model}
    const research=public_search==='yes'
    const submittedAt=changes
    const files=await chosenCopies(form,access)
    const notes=demo?{}:await chosenNotes(form,files,fields)
    const bound=notes.project_id?await readProject(assistant_id,assistantVersion(assistant_id),notes.project_id):undefined
    if(changes!==submittedAt)throw Error('填写内容或所选附件发生变化，请重新核对再提交')
    const assistant=assistants.find(a=>a.assistant_id===params.assistant_id)
    if(!assistant)throw Error('助手已变化，请重新核对')
    const target=providers.find(site=>site.id===params.provider)
    if(target?.paused)throw Error('本站已暂停，请在站点与限额中恢复后再创建')
    const defaultModel=bound?bound.runtime.model:assistant.model
    if(target?.models&&!target.models.includes(params.model.trim()||defaultModel||target.model))throw Error('请从本站允许的模型中选择，或检查助手默认值')
    const job={...params,compute:compute?.value(),project_version:bound?.revision,timeout:Number(timeout),max_turns:Number(max_turns),token_budget:Number(token_budget),token_reservation:Number(fields.token_reservation)||undefined,config_version:assistant.version,continuity:readContinuity(fields),model:params.model.trim()||undefined,effort:effort||undefined,fallback:false}
    const schedule=readSchedule(fields,jobs)
    const review=access==='exec'&&fields.command_review==='yes'?{command_review:true,
      command_rules:fields.command_rules?.trim()?fields.command_rules:undefined}:{}
    if(schedule&&fields.inline_preview==='yes')throw Error('排队任务到达队首后才能启动，请取消表单内启动')
    const auto_backups=fields.auto_switch==='yes'?new FormData(form).getAll('direct_site').map(String):undefined
    if(auto_backups&&(!auto_backups.length||auto_backups.length>7))throw Error('请在提醒与接力中勾选 1 至 7 个备用直连站点')
    const next=await create({...job,...notes,...review,access,files,mask_identity:files.length&&fields.mask_identity==='yes'?true:undefined,search:research,backup:backup||undefined,auto_backups,fallback:!!backup||!!auto_backups,schedule})
    if(!demo)preference('provider',params.provider)
    if(!demo&&fields.inline_preview==='yes'){
      void refreshList()
      const detail=await readDetail(next)
      if(detail.status!=='awaiting_confirmation'||!detail.preview||detail.scope_conflict||detail.dependencies?.changed){
        openJob(next)
        warn('任务已保存，请在对话里核对当前状态。')
        return
      }
      dialog('核对并启动',`<p>任务已在本机创建。返回后仍可在对话中核对启动。</p>
        ${pairs([['站点',detail.site??detail.provider],['模型',detail.model],['推理档位',detail.effort],['角色',label(detail.role)]])}
        ${scopeSummary(detail)}${detail.command_review?.rules?'<h3>本单命令规则</h3>'+pre(detail.command_review.rules):''}
        <h3>实际发送预览</h3>${pre(detail.preview)}`,'核对并启动',async()=>{
        try{
          await acknowledge('confirm',{id:next,revision:detail.revision,expected_version:detail.event,...(detail.demo?{demo_locale:locale()}:{})})
          openJob(next)
        }catch(error){
          openJob(next)
          dismiss()
          warn(String(error)+'，请核对当前任务和启动回执。')
        }
      })
      mountScopeFiles($('fields'),detail)
      return
    }
    openJob(next)
    void refreshList()
  })
  const compute=demo?undefined:mountCompute(form,clone?.compute,metadata?.compute_defaults)
  form.querySelector('#run-profile')?.addEventListener('full-copy',()=>compute?.preset('all_allow'))
  const field=(name:string)=>form.elements.namedItem(name) as HTMLSelectElement
  field('provider').value=provider?.id??''
  $('fields').oninput=$('fields').onchange=()=>{changes++}
  let allowed:unknown[]|null=null
  const update=()=>{
    const p=providers.find(v=>v.id===field('provider').value)
    updateContinuity(form,p?.effective_continuity)
    const backups=providers.filter(v=>v.id!==p?.id&&(!allowed||allowed.includes(v.id)))
    field('backup').innerHTML=localize('<option value="">无 · 固定本站</option>'+providerOptions(backups))
    const candidates=backups.filter(v=>!v.paused&&!v.upstream_gateway&&!v.strict_destination)
    const canSwitch=!demo&&!!p&&!p.strict_destination&&!p.upstream_gateway&&!!candidates.length
    $('directChoices').hidden=!canSwitch
    const toggle=form.querySelector<HTMLInputElement>('[name=auto_switch]')!
    const policy=assistants.find(a=>a.assistant_id===field('assistant_id').value)?.ceiling?.policy
    const ids=canSwitch&&policy?.default_fallback&&Array.isArray(policy.providers)?
      candidates.filter(v=>policy.providers.includes(v.id)).map(v=>v.id):[]
    $('directSites').innerHTML=candidates.map(v=>`<label class="ack"><input type="checkbox" name="direct_site" value="${e(v.id)}" ${ids.includes(v.id)?'checked':''}>${e(v.id)} · ${e(v.host??v.model)}</label>`).join('')
    toggle.disabled=!canSwitch
    toggle.checked=ids.length>0
    if(toggle.checked)toggle.closest('details')!.open=true
    const reflect=()=>{
     const targets=$('directTargets') as HTMLFieldSetElement
     targets.hidden=targets.disabled=!toggle.checked
     field('backup').disabled=toggle.checked
     if(toggle.checked)field('backup').value=''
     if(!demo)$('routeSummary').textContent=t(toggle.checked?
       '本单已开启自动切站，请先核对上方备用站点和允许发送的材料。':
       p?.upstream_gateway?'本单由聚合网关转发，请核对网关路由和允许发送的材料。':
       '本单不会自动切站。创建后请核对实际发送内容和所选站点。')
    }
    toggle.onchange=reflect
    reflect()
    refreshNotes()
    $('siteModels').innerHTML=(p?.models??(p?[p.model]:[])).map(id=>`<option value="${e(id)}"></option>`).join('')
    $('siteModelHint').textContent=t(p?.paused?'该站已暂停，请恢复后再启动。':p?.models?.length?'本站仅允许 '+p.models.join('、'):'')
    if(!p)return
    field('model').value=''
    field('model').setAttribute('placeholder',t('继承助手或 '+p.model))
    field('effort').innerHTML=localize('<option value="">跟随配置</option>'+opts(p.efforts??['none','minimal','low','medium','high','xhigh','max','ultra','persistent']))
  }
  field('provider').onchange=update
  if(roles.includes('general')) field('role').value='general'
  wireScope(form,demo,compute)
  const refreshNotes=demo?()=>{}:wireTaskNotes(form)
  const apply=(initial:boolean)=>{
    const assistant=assistants.find(a=>a.assistant_id===field('assistant_id').value)
    if(assistant)allowed=applyCeiling(form,assistant,initial)
    update()
  }
  field('assistant_id').onchange=()=>apply(false)
  apply(true)
  if(preset&&!demo)applyPreset(form,preset)
  if(clone){
    const allowed=clone.tool_status?.requested
    field('model').value=clone.model
    field('effort').value=clone.effort==='default'?'':clone.effort??''
    field('role').value=clone.role
    field('access').value=allowed?(allowed.run!=='off'?'exec':allowed.write_file?'write':allowed.list_files||allowed.read_file?'read':'text'):clone.level||'text'
    const search=form.elements.namedItem('public_search') as HTMLInputElement
    search.checked=!search.disabled&&(allowed?.web_search??clone.network==='public-search')
    ;(form.elements.namedItem('command_review') as HTMLInputElement).checked=(allowed?.run==='confirm'||!allowed&&!!clone.command_review)
    field('access').dispatchEvent(new Event('change'))
    for(const k of ['timeout','max_turns','token_budget'] as const)field(k).value=String(clone.task_scope?.[k]||'')
    if(metadata?.finite_token_pool)field('token_reservation').value=String(clone.task_scope?.token_reservation||'')
  }
}
function settings() {
  dialog('工作台设置',`<label>外观<select name="theme"><option value="system">跟随系统</option><option value="light">白色</option><option value="dark">黑色</option></select></label>
    <label>终端字号<input name="font" type="number" required min="10" max="26" value="${fontSize}"></label>
    ${!metadata?.demo?'<div class="wrap">'+btn('recoveryFlow','异常恢复策略','settings')+btn('storage','保存位置与 WSL')+btn('sandboxSettings','沙箱资源与测试')+btn('images',tr('工具镜像与依赖','Tool images & packages'))+btn('siteLimits','站点与限额')+btn('monitor','连接监测')+btn('environment','检查本机环境')+btn('shutdown','停止后台工作台','','danger')+'</div>':''}
    <p>Enter 发送或排队 · Shift + Enter 换行 · Ctrl K 搜索 · Esc 退出专注或全屏。会话草稿仅保存在此页面内存，刷新前请先排队。</p>`,'应用',v=>{
    theme(v.theme)
    setFont(Number(v.font))
  })
  ;(form.elements.namedItem('theme') as HTMLSelectElement).value=preference('theme')??'system'
}
function setFont(size:number) {
  fontSize=Math.min(26,Math.max(10,size||14))
  preference('font',String(fontSize))
  terminal.font(fontSize)
}
function assertCurrent(d:Detail) {
  if(!current || current.job_id!==d.job_id || stale) throw Error('请重新读取当前任务')
}
function clearSubmitted(job:string,submitted:Draft|undefined) {
  // The user may have retyped the same message while waiting for a receipt.
  if(!submitted || drafts.get(job)!==submitted) return
  drafts.delete(job)
  if(id===job && message.value===submitted.text) message.value=''
}
function acknowledgeSubmission(record:Submission) {
  if(!record.receipt||latestSubmission(record.job)!==record)return
  if(record.receipt.queued||record.receipt.delivered)clearSubmitted(record.job,record.submitted)
  else if(record.submitted?.operation===record.operation)delete record.submitted.operation
  record.submitted=undefined
}
async function checkSubmission(record:Submission) {
  try {
    if(await reconcileReceipt(record))acknowledgeSubmission(record)
  } catch {/* An interrupted status read must not trigger another submission. */}
  if(current?.job_id===record.job){
    controls()
    render($('queue'),queueView(current,inTransit(record.job)))
  }
}
async function send(d:Detail,messageId?:string,queueOnly=false,after=false) {
  assertCurrent(d)
  const submitted=messageId?undefined:drafts.get(d.job_id)
  const text=messageId?queue(d).find(m=>m.id===messageId)?.message:submitted?.text
  if(!text||(queueOnly||after)&&!afterReply(d,text,terminal.control)) throw Error('消息已变化')
  if(messageId && inTransit(d.job_id).has(messageId)) throw Error('已收到该消息的发送回执，请等待队列刷新')
  const record=beginSubmission(d.job_id,submitted,messageId)
  controls()
  if(messageId)render($('queue'),queueView(d,inTransit(d.job_id)))
  try {
    const schedule=!messageId&&!queueOnly&&afterReply(d,text,terminal.control)
    const submit=()=>sendMessage(d,text,terminal.control,messageId,record.operation,schedule,schedule&&!after&&d.can_steer_live===true)
    const receipt=await (canContinue(d)?fileProgress(t('正在核对恢复副本'),submit):submit())
    if(bindReceipt(record,receipt))acknowledgeSubmission(record)
  } catch(err) {
    record.problem=String(err)
    await checkSubmission(record)
    if(id===d.job_id&&!record.receipt)warn(record.problem+'。请核对回执和队列，未自动重发。')
  } finally {
    record.busy=false
    if(current?.job_id===record.job) {
      controls()
      render($('queue'),queueView(current,inTransit(d.job_id)))
      void refreshDetail()
    }
    void refreshList()
  }
}
function confirmation(d:Detail,op:'cancel'|'close'|'confirm') {
  assertCurrent(d)
  const title={cancel:'取消任务',close:'保存并结束',confirm:'确认启动'}[op]
  const copy={cancel:'停止后续请求并申请释放环境。已发生的操作无法撤销。',
    close:`事件 ${e(d.event)} · 待发消息 ${queue(d).length} 条。请先核对终端输入、消息及变更，提交后等待服务保存与释放。`,
    confirm:'确认将核对过的内容交给所选渠道。'}[op]
  dialog(title,`<p>${d.demo&&op==='confirm'?'确认在本机统计文字与数字，不调用模型或执行命令。':copy}</p><h3>${d.demo?'本地演练':e(label(d.provider))+' · '+e(d.model)+' · '+e(d.effort)}</h3>${op==='confirm'?scopeSummary(d):''}${pre(op==='confirm'?d.preview:d.task)}`,title,async()=>{
    assertCurrent(d)
    if(op==='close' && d.event!==current?.event)
      throw Error('任务已更新，请返回核对最新状态后重新选择「保存并结束」')
    if(d.revision!==current?.revision || d.status!==current.status || (op==='confirm'&&(!d.preview||d.preview!==current.preview)))
      throw Error('任务内容已变化，请重新核对')
    await acknowledge(op,{id:d.job_id,revision:d.revision,expected_version:d.event,...(d.demo&&op==='confirm'?{demo_locale:locale()}:{})})
    warn('已收到请求回执，请核对任务状态')
    refresh()
  })
  if(op==='confirm')mountScopeFiles($('fields'),d)
}
async function copyText(text:string){
  try{await navigator.clipboard.writeText(text)}
  catch{
    const area=document.createElement('textarea')
    area.value=text
    ;(modal.open?form:document.body).append(area)
    try{area.select();if(!document.execCommand('copy'))throw Error('剪贴板不可用，请手动复制')}
    finally{area.remove()}
  }
  if(!modal.open)warn('已复制到剪贴板')
}
async function handle(op:string,arg:string) {
  switch(op) {
    case 'workspace':return projectsFlow.handle(arg)
    case 'collection':return collection(arg)
    case 'recoveryFlow':return recovery(arg)
    case 'addRequest':if(current){if(tab!=='chat')selectTab('chat');if(current.status==='awaiting_confirmation')content.querySelector('[data-do=confirm]')?.scrollIntoView({behavior:'smooth',block:'center'});else message.focus()}return
    case 'resumeStuck':{
      const d=current
      if(!d||d.demo||d.backend==='sdk')return
      return dialog('插话并解除软暂停',`${d.stuck?.hint?'<p class="alert" data-user-content>'+e(d.stuck.hint)+'</p>':''}
        ${input('text','告诉助手换一种排查思路或新要求',drafts.get(d.job_id)?.text??'')}`,'发送并恢复',async v=>{
        assertCurrent(d)
        const msg=v.text.trim()
        if(!msg)throw Error('请输入补充说明')
        await action('local_resume_stuck',{job_id:d.job_id,message:msg,operation_id:crypto.randomUUID(),expected_version:d.event})
        drafts.delete(d.job_id)
        if(id===d.job_id)message.value=''
        warn('已解除软暂停并发送补充要求')
        refresh()
      })
    }
    case 'job':if(modal.open)dismiss();return openJob(arg)
    case 'theme':{
      const dark=document.documentElement.dataset.theme==='dark'||document.documentElement.dataset.theme==='system'&&matchMedia('(prefers-color-scheme: dark)').matches
      theme(dark?'light':'dark')
      return
    }
    case 'mainRecords':filter.value='all';return overview('home')
    case 'fileJob':if(current)showRecordMenu({...current,id, title:current.task.slice(0,110)},$('taskSettings'));return
    case 'cleanupRecord':{
      const entry=metadata?.cleanup?.find(c=>c.id===arg)
      if(!entry)throw Error('请刷新回收站')
      return dialog('重试清理本地副本',pairs([['已删除会话',entry.id]])+'<p>只清理这条已永久删除记录的本地工作副本。</p>','重试清理',async()=>{
        warn(await changeRecord({id:arg,record_version:entry.version},'cleanup',refreshList))
      })
    }
    case 'assistants':case 'board':case 'home':case 'pending':return overview(op)
    case 'tab':return selectTab(arg)
    case 'refresh':return refreshWithBoard()
    case 'more':return refreshList(true)
    case 'instructionProfile':return instructionProfile(dialog,arg||'default')
    case 'ceiling':return ceilingDialog(dialog,arg,()=>{if(current)refresh();else void overview(mode)})
    case 'siteLimits':return sitesDialog(dialog,undefined,refresh)
    case 'images':return imagesDialog(dialog,refresh)
    case 'sandboxSettings':return sandboxDialog(dialog,refresh)
    case 'storage':return storageDialog(dialog,refresh)
    case 'pickStorage':return pickStorageFolder()
    case 'monitor':return monitorDialog(dialog,arg)
    case 'monitorExport':return exportMonitor()
    case 'monitorClear':return clearMonitor(dialog,Number(arg))
    case 'quickSites':return sitesDialog(dialog,undefined,refresh)
    case 'quickAssistants':return overview('assistants')
    case 'environment':return environmentDialog(dialog)
    case 'preset':return newTask(assigned||'default',false,arg)
    case 'siteModify':case 'siteRemove':return editSiteDialog(dialog,arg,op==='siteRemove',refreshList)
    case 'siteClient':return clientExport(dialog,arg)
    case 'siteCatalog':return siteCatalog(dialog,arg)
    case 'shutdown':return dialog('停止后台工作台','<p>当前页面及其他工作台标签页将断开。请先保存草稿，结束托管终端。本操作不关闭独立终端。</p>','确认停止',async()=>{
      await acknowledge('shutdown',{})
      stopped=true
      events?.close();terminal.stop()
      dialog('工作台已停止','<p>可以关闭此页。下次使用时重新打开工作台。</p>')
    })
    case 'siteNew':return registerDialog(dialog,refreshList)
    case 'siteEdit':return sitesDialog(dialog,arg,refresh)
    case 'new':return newTask()
    case 'sample':return newTask('default',true)
    case 'byAssistant':assigned=arg;filter.value='all';project.value='';query.value='';return overview('home')
    case 'unassign':assigned='';return overview('home')
    case 'chatWith':return newTask(arg)
    case 'manage':{
      const [section,assistant]=arg.split('/')
      if(!assistant||!Object.hasOwn(centers,section))return
      managed=assistant
      return overview(section)
    }
    case 'components':return report('组件与版本',await action('worker_components',{op:'list'}))
    case 'projectConfig':case 'configure':case 'history':case 'catalog':case 'copyConfig':case 'importConfig':case 'exportConfig':
    case 'configDiff':case 'rollback':case 'requestGrant':case 'revoke':case 'approve':case 'narrow':
    case 'toolHistory':case 'builtin':case 'toolRun':case 'previewRollback':
    case 'stage':case 'enableExt':case 'disableExt':case 'rollbackExt':{
      const section=current?tab:mode, assistant=current?current.assistant_id??'default':managed
      if(!Object.hasOwn(centers,section)||!extra||extra.assistant_id!==assistant)throw Error('请刷新助手记录')
      const task=current
      return manageAction(op,arg,section,assistant,extra,dialog,()=>{
        if(current){void readTab();if(op==='toolRun')refresh()}else void overview(mode)
      },task,()=>{
        if(!task||current?.job_id!==task.job_id||current.event!==task.event||tab!==section)throw Error('任务已变化，请重新核对')
      })
    }
    case 'schedule':{
      const {jobs:rows}=await action('worker_queue',{op:'jobs'})
      if(!Array.isArray(rows))throw Error('没有收到完整的调度队列')
      return dialog('调度队列',scheduleReport(rows,jobs))
    }
    case 'settings':return settings()
    case 'manageMemory':return manageMemory(arg)
    case 'assistantMemory':case 'projectMemory':case 'retention':case 'retrieve':case 'retentionPreview':
      return localMemory(op,arg||current?.assistant_id||'default',dialog,current,()=>{
        if(current&&tab==='memory')void readTab()
        else if(Object.hasOwn(centers,mode))void overview(mode)
      })
    case 'drawer':body.classList.toggle('drawer');return
    case 'inspector':
      if(matchMedia('(max-width: 1100px)').matches) body.classList.toggle('inspecting')
      else body.classList.toggle('collapsed')
      return
    case 'focus':body.classList.toggle('focus');return
    case 'full':case 'split':case 'smaller':case 'larger':
      if(op==='full')body.classList.toggle('full')
      else if(op==='split'){split=!split;display(true)}
      else setFont(fontSize+(op==='larger'?1:-1))
      if(tab==='terminal'&&terminal.writable)terminal.focus()
      return
    case 'createAssistant':
      return dialog('创建独立助手',`<label>助手编号<input name="assistant_id" required maxlength="64" placeholder="例如 建模助手"></label>
        <div class="grid"><label>默认模型<input name="assistant_model" list="assistantModels" maxlength="96" placeholder="跟随渠道">
        <datalist id="assistantModels">${[...new Set(metadata?.providers.map(p=>p.model))].map(model=>`<option value="${e(model)}"></option>`).join('')}</datalist></label>
        <label>默认推理档位<select name="assistant_effort"><option value="">跟随渠道</option>${['none','minimal','low','medium','high','xhigh','max','ultra','persistent'].map(v=>`<option value="${v}">${v}</option>`).join('')}</select></label></div>
        <p>每个新任务单独选择范围和副本。需要沿用上下文时，请打开原会话追问。Persistent 是客户端推理档位。</p>
        <details><summary>其他初始配置</summary>${input('config','JSON 对象','{}')}</details>`,'创建',async v=>{
        const initial=values(v.config)
        if(v.assistant_model.trim())initial.model=v.assistant_model.trim()
        if(v.assistant_effort)initial.model_reasoning_effort=v.assistant_effort
        report('创建回执',await action('assistant_create',{assistant_id:v.assistant_id,values:initial,expectedVersion:0,operationId:crypto.randomUUID()}))
        void overview('assistants')
      })
  }
  const d=current
  if(!d) return
  const job_id=d.job_id, assistant_id=d.assistant_id??'default'
  switch(op) {
    case 'syncReport':return dialog(syncText('同步详情','Sync details'),workspaceSyncStatus(d,true))
    case 'render':return renderDialog(d,dialog)
    case 'processSettings':return processSettingsDialog(d,dialog,refresh)
    case 'taskTools':case 'previousTools':case 'resetTools':case 'resetToolDefault':case 'reloadTools':case 'stopToolCommand':
      return taskToolDialog(d,op,dialog,refresh)
    case 'copyJob':return copyText(job_id)
    case 'copyHead':{
      const head=queue(d)[0]
      if(!head||head.id!==arg||head.delivery_state)throw Error('队首已变化，请重新核对')
      return copyText(head.message)
    }
    case 'cloneJob':return newTask(assistant_id,false,'',d)
    case 'retryUnstarted':case 'continueText':{
      if(!d.awaiting_input||op==='retryUnstarted'&&d.permission_notice?.executed!==false)throw Error('未确认操作状态，请先核对回执')
      const text=op==='retryUnstarted'?'按当前工具权限继续，只重试已确认未执行的步骤，不要重复已完成或结果未知的操作。':'本轮仅用文字继续，说明已完成和未完成的部分，不要调用工具。'
      return dialog('续作指令',input('text','请核对后发送',text),!queue(d).length&&restorable(d)?'唤醒并发送':direct(d)&&!queue(d).length?'确认发送':'加入原任务队列',async v=>{
        assertCurrent(d)
        if(!v.text.trim())throw Error('请输入续作指令')
        await sendMessage(d,v.text,terminal.control,undefined,crypto.randomUUID())
        void refreshDetail()
      })
    }
    case 'pasteTerminal':{
      if(!terminal.writable)throw Error('请先接管终端')
      const gen=terminal.control?.generation
      let value=''
      try{value=await navigator.clipboard.readText()}catch{/* Paste manually in the dialog. */}
      return dialog('粘贴到终端',input('paste','核对文本，粘贴后请自行按回车',value), '粘贴文本',async v=>{
        if(current?.job_id!==job_id||terminal.control?.generation!==gen)throw Error('请重新核对终端控制权')
        terminal.paste(v.paste)
      })
    }
    case 'taskEvents':
      assertCurrent(d)
      return notificationDialog(d,arg,()=>current?.job_id===job_id&&!stale,dialog)
    case 'compare':
      assertCurrent(d)
      return compareDialog(d,jobs,()=>current?.job_id===job_id&&current.event===d.event&&!stale,dialog)
    case 'nextStage':case 'peerReview':
      assertCurrent(d)
      return peerReviewDialog(d,metadata?.providers??[],()=>current?.job_id===job_id&&current.event===d.event&&!stale,dialog,openJob,op==='nextStage')
    case 'beside':beside=!beside;return display()
    case 'historyPage':
      await loadHistory(d,Number(arg))
      if(id===job_id)content.scrollTop=0
      return
    case 'read':return readTab()
    case 'recoverFiles':
      assertCurrent(d)
      return recoveryCopies(d,()=>current?.job_id===d.job_id&&current.event===d.event&&!stale,dialog)
    case 'download':
      assertCurrent(d)
      await downloadArtifact(d,arg,()=>current?.job_id===d.job_id&&current.reply===d.reply&&!stale&&
        (!d.partial_manifest||current.event===d.event&&current.partial_manifest===d.partial_manifest))
      warn('校验通过，已请求浏览器下载副本。打开前请检查内容。')
      return
    case 'diffFile':
      if(tab==='changes'&&/^\d{1,4}$/.test(arg)){
        diffFile=Number(arg)
        renderPane()
        content.querySelector<HTMLElement>('#patchFile')?.focus({preventScroll:true})
      }
      return
    case 'diffLayout':
      diffLayout=arg==='side-by-side'?'side-by-side':'line-by-line'
      return renderPane()
    case 'copyApply':
      await copyText('git apply '+(arg==='check'?'--check ':'')+'-- changes.patch')
      return warn('命令已复制。请在项目根目录核对补丁路径后执行。')
    case 'downloadPatch':
      assertCurrent(d)
      await downloadPatch(d,()=>current?.job_id===d.job_id&&current.reply===d.reply&&current.patch_sha256===d.patch_sha256&&!stale)
      return warn('补丁校验通过，已请求浏览器下载。')
    case 'downloadZip':
      assertCurrent(d)
      warn('正在核对本轮清单和文件…')
      await downloadArchive(d,()=>current?.job_id===d.job_id&&current.event===d.event&&!stale)
      warn('变更包校验通过，已请求浏览器下载。请解压到新目录，审阅后再使用。')
      return
    case 'receipt':{
      const submission=latestSubmission(job_id)
      if(submission?.operation!==arg||submission.busy)return
      await checkSubmission(submission)
      if(current?.job_id!==job_id||latestSubmission(job_id)!==submission)return
      dialog('消息回执',pairs([
        ['状态',receiptStatus(submission)],['任务编号',job_id],['操作编号',submission.operation],
        ['消息编号',submission.messageId??'待核对'],['投递编号',submission.receipt?.delivery_id],
        ['事件版本',submission.receipt?.version]
      ])+(submission.problem?pre(submission.problem):'')+
        '<p>已送达表示客户端确认收到输入。任务答复和文件变更请在对应页面核对。</p>')
      return
    }
    case 'showQueue':body.classList.remove('inspecting');$<HTMLDetailsElement>('outbox').open=true;return
    case 'clearQueue':return dialog('清空消息队列',`<p>撤回全部 ${queue(d).length} 条排队消息。保留当前任务与对话。</p>`,'确认清空',async()=>{
      assertCurrent(d)
      await action('worker_queue',writeParams(d,{op:'clear'}))
      refresh()
    })
    case 'resolveDelivery':{
      const m=queue(d)[0]
      if(m?.id!==arg||m.delivery_state!=='uncertain'||!m.delivery_id)throw Error('请先核对队首状态')
      return dialog('核对投递结果',pre(m.message)+`<p>请先核对终端和对话记录。无法确认时请返回，消息会留在队列中。</p>
        <label>核对结论<select required name="outcome"><option value="">请选择</option><option value="accepted">已收到，移出队列</option><option value="rejected">确定未收到，允许自动消息按策略重试</option></select></label>`,'记录核对结果',async v=>{
        assertCurrent(d)
        await action('local_delivery',{job_id,delivery_id:m.delivery_id,outcome:v.outcome})
        refresh()
      })
    }
    case 'effort':{
      assertCurrent(d)
      const pending=d.status==='awaiting_confirmation'
      const lease=terminal.control
      if(!pending&&(!lease||!terminal.writable||d.status!=='answered'))throw Error('请在答复完成后接管终端')
      const levels=['none','minimal','low','medium','high','xhigh','max','ultra','persistent']
      return dialog('修改推理档位',`<p>当前档位 ${e(d.effort)}</p>
        <label>新档位<input required name="effort" list="effortLevels" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_.\\-]{0,63}" autocomplete="off"></label>
        <datalist id="effortLevels">${levels.map(level=>'<option value="'+level+'"></option>').join('')}</datalist>
        <p>${pending?'修改仅适用于本次任务，启动前需重新核对。':'请同时在官方终端选择相同档位，保持接管并发送下一条消息。主请求匹配后生效，归还控制权后未生效的授权自动失效。'}</p>`,
        pending?'修改并重新核对':'授权下一轮',async fields=>{
          assertCurrent(d)
          if(!pending&&(!terminal.writable||terminal.control?.generation!==lease?.generation))throw Error('接管已失效')
          await acknowledge('effort',{id:job_id,expected_version:d.event,revision:d.revision,operation_id:crypto.randomUUID(),
            effort:fields.effort,owner:lease?.owner,generation:lease?.generation})
          warn(pending?'档位已修改，请重新核对任务':'授权已登记，请在终端选择相同档位后发送下一轮')
          refresh()
        })
    }
    case 'interrupt':{
      assertCurrent(d)
      if(!d.turnId||d.capabilities?.interrupt!==true)throw Error('当前轮次不可停止')
      const receipt=await action('local_interrupt',{job_id,expectedTurnId:d.turnId})
      if(receipt.ok!==true||receipt.turnId!==d.turnId||receipt.status!=='interrupted')
        throw Error('未收到当前轮停止回执，请核对任务状态')
      warn('已停止当前轮，队列和草稿已保留')
      refresh()
      return
    }
    case 'steer':{
      assertCurrent(d)
      const submitted=drafts.get(job_id)
      const text=submitted?.text??''
      if(!d.turnId||d.capabilities?.steer!==true||!text.trim())throw Error('当前轮次不可插话')
      const record=beginSubmission(job_id,submitted)
      try{
        const result=await action('local_steer',writeParams(d,{expectedTurnId:d.turnId,text},record.operation))
        if(result.ok!==true||result.turnId!==d.turnId||result.state!=='accepted')
          throw Error('插话缺少匹配回执，请核对队列')
        if(bindReceipt(record,result as NonNullable<Submission['receipt']>))acknowledgeSubmission(record)
      }catch(err){
        record.problem=String(err)
        await checkSubmission(record)
        if(!record.receipt&&id===job_id)throw err
      }finally{
        record.busy=false
        refresh()
      }
      if(id===job_id)warn('本轮插话 · '+receiptStatus(record))
      return
    }
    case 'reopen':{
      assertCurrent(d)
      if(!d.can_reopen)throw Error(t('请刷新任务状态'))
      const operation_id=crypto.randomUUID()
      const receipt=await fileProgress(t('正在核对恢复副本'),()=>action('local_reopen',writeParams(d,{revision:d.revision},operation_id)))
      if(receipt.ok!==true||receipt.job_id!==job_id||receipt.operation_id!==operation_id)throw Error(t('请刷新任务状态'))
      if(id===job_id){
        await refreshDetail()
        if(id===job_id){selectTab('chat');message.focus()}
      }
      return
    }
    case 'rebuild':{
      assertCurrent(d)
      const stamp={id:job_id,revision:d.revision,expected_version:d.event}
      const data=await fileProgress('正在核对恢复副本',()=>action('local_rebuild_preview',stamp))
      assertCurrent(d)
      if(data.id!==job_id||data.version!==d.event||data.revision!==d.revision||
        data.provider!==d.provider||data.model!==d.model||typeof data.proof!=='string'||
        typeof data.prompt!=='string'||!Array.isArray(data.files))throw Error('恢复内容与当前任务不匹配')
      const operation_id=crypto.randomUUID()
      const files=data.files as NonNullable<Detail['inputs']>
      const review=data.review===true
      const origin=({input:'仅原始输入，未保存后续文件',previous:'上次保存的副本，可能缺少后续变更',answer:'上次完整答复的副本',partial:'终端停止时回收的副本',checkpoint:'已保存的检查点'} as Record<string,string>)[String(data.source)]??'已保存的检查点'
      const when=typeof data.at==='number'?new Date(data.at).toLocaleString():''
      dialog('核对同站恢复',`<p>${t(d.demo?'本地演练将在本机接续，不调用模型。':'按原权限在同一站点继续。新请求可能计费，保留任务编号、用量和待发队列。')}</p>
        ${pairs([['原站',d.site??d.provider],['模型',d.model],['推理档位',d.effort],['恢复来源',t(origin)],['保存时间',when],['已变更文件',data.changed],['待发消息',queue(d).length]])}
        ${review?`<p class="alert">${t('仅恢复已保存的文件。上次命令可能已生效，请先核对。')} ${data.pending?e(t('待核对记录'))+' · '+e(data.pending):''}</p>
         <label class="ack"><input type="checkbox" name="reviewed" value="yes" required>${t('我已核对工具执行与副本，从这份副本继续，不重放旧命令。')}</label>`:''}
        ${scopeSummary(d)}<h3>将恢复的副本</h3>${files.length?scopeFiles(files,false):'无'}
        <h3>交接内容</h3>${pre(data.prompt)}`,'确认同站恢复',async fields=>{
        assertCurrent(d)
        if(review&&fields.reviewed!=='yes')throw Error(t('请先核对工具执行与副本'))
        const submitted={...stamp,proof:data.proof,operation_id,...(review?{reviewed:true}:{})}
        const result=await fileProgress('正在准备原站接续',()=>post('rebuild',submitted)).catch(async err=>{
          const receipt=await action('local_rebuild_receipt',submitted).catch(()=>undefined)
          if(!receipt||receipt.state==='unknown')throw err
          return receipt
        })
        if(result.ok!==true||result.id!==job_id||result.operation_id!==operation_id||result.version!==d.event+1)
          throw Error('未收到对应的恢复回执')
        warn('已提交同站恢复请求，请核对任务状态')
        refresh()
      })
      mountScopeFiles($('fields'),{inputs:files})
      return
    }
    case 'transfer':
      assertCurrent(d)
      return transferDialog(d,dialog,openJob,refresh)
    case 'reviewCommand':case 'rejectCommand': {
      const item=d.command_review?.pending
      if(!item||item.execution_id!==arg)throw Error('待确认的命令有变化，请刷新')
      const answer=async(allow:boolean,prefix_length?:number)=>{
        assertCurrent(d)
        if(current?.command_review?.pending?.digest!==item.digest)throw Error('命令已经变化，请刷新后重新核对')
        const operation_id=crypto.randomUUID()
        const receipt=await action('local_command',{job_id:d.job_id,operation_id,expected_version:current.event,
          execution_id:item.execution_id,digest:item.digest,allow,prefix_length})
        if(receipt.operation_id!==operation_id||receipt.execution_id!==item.execution_id||receipt.allow!==allow||receipt.prefix_length!==prefix_length)
          throw Error('未收到匹配的命令回执，请刷新后核对')
        refresh()
      }
      if(op==='rejectCommand')return answer(false)
      const argv=item.argv.map((v,i)=>i+'  '+JSON.stringify(v).replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
        c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))).join('\n')
      dialog('核对隔离命令',`<p>${e(d.provider)} · ${e(d.model)} · ${item.seconds?item.seconds+' 秒':'不单独限时'}</p>
        <p>${item.matched?'规则要求询问。':'未匹配自动允许或禁止规则。'}下方每行是一个原始参数，第 0 项是程序。</p>
        ${pairs([['工作目录',item.cwd??'/work']])}${pre(argv)}
        ${item.matched?'':`<label class="ack"><input name="rememberCommand" type="checkbox" value="yes">本单放行同类命令前缀</label>
        <div id="rememberRule" hidden><label>匹配前几个参数，包含程序名<input type="number" min="1" max="${item.argv.length}" step="1" name="prefixLength" value="${item.argv.length}"></label>
        <pre id="rulePreview"></pre><p class="alert">该前缀后可追加任意参数，在本单所有工作目录生效。请勿只放行通用解释器或 Shell。规则保存在本单 .rules 中。</p></div>`}
        <small>程序可改动副本，调用脚本时请一并核对脚本内容。关闭窗口可回到任务选择拒绝。</small>`,
        '仅允许这一次',fields=>answer(true,fields.rememberCommand==='yes'?Number(fields.prefixLength):undefined))
      if(!item.matched){
        const toggle=form.elements.namedItem('rememberCommand') as HTMLInputElement
        const length=form.elements.namedItem('prefixLength') as HTMLInputElement
        const update=()=>{
          $('rememberRule').hidden=!toggle.checked
          length.disabled=!toggle.checked
          length.required=toggle.checked
          button('submit').textContent=t(toggle.checked?'允许并保存本单规则':'仅允许这一次')
          $('rulePreview').textContent='prefix_rule(pattern='+JSON.stringify(item.argv.slice(0,Number(length.value)))+', decision="allow")'
        }
        length.oninput=toggle.onchange=update
        update()
      }
      return
    }
    case 'bindDraft':
      assertCurrent(d)
      return bindDraftDialog(d,dialog,form,()=>assertCurrent(d),refresh)
    case 'previewInput':case 'editTaskScope':
      assertCurrent(d)
      return editTaskScope(d,dialog,refresh,op==='previewInput'?arg:undefined)
    case 'confirm':case 'cancel':return confirmation(d,op)
    case 'close':
      // A release may already have advanced the event before the next
      // coalesced page update. Refresh before opening, never on submission.
      await refreshDetail()
      assertCurrent(d)
      if(!current||d.revision!==current.revision||d.status!==current.status)
        throw Error('任务内容已变化，请重新核对')
      return confirmation(current,op)
    case 'take':case 'takeInline':
      if(terminal.control) return terminal.giveBack()
      assertCurrent(d)
      if(op==='take'&&d.native_terminal&&nativeConsole(d)){
        await acknowledge('attach',{id:d.job_id,revision:d.revision})
        if(current?.job_id===d.job_id){
          current.native_attached=true
          void refreshDetail()
          warn('已在系统终端接管，关闭窗口或按 Ctrl+] 归还。')
        }
        return
      }
      selectTab('terminal')
      return terminal.acquire()
    case 'preview':
      return dialog('未完成片段',pre(d.preview_text||d.partial_text||'暂无可查看的片段'))
    case 'up':case 'down':case 'remove':case 'edit': {
      const m=d.queue?.find(m=>m.id===arg)
      if(!m) throw Error('消息已变化，请刷新')
      const change=async(text?:string)=>{
        assertCurrent(d)
        await action('worker_queue',queueChange(d,op,arg,text))
        refresh()
      }
      if(op==='remove') return dialog('撤回排队消息',pre(m.message),'撤回',()=>change())
      if(op==='edit') return dialog('编辑排队消息',input('message','消息',m.message),'保存',v=>change(v.message))
      return change()
    }
    case 'stopRetry':{
      assertCurrent(d)
      if(!d.retry||d.capabilities?.stop_retry!==true||arg!==(d.retry.retry_id??''))throw Error('本次重试状态已变化，请刷新')
      const result=await action('worker_control',writeParams(d,{op:'stop_retry'}))
      if(result.requested===false){
        warn('本次重试已结束，无需停止。')
        refresh()
        return
      }
      if(result.requested!==true)throw Error('未收到停止重试的回执')
      diagnostics=undefined
      warn((result.in_flight??d.retry.in_flight)?'已请求停止后续重试。已发出的请求仍可正常回复。':'已请求停止本次重试。终端保留，后续请求沿用原设置。')
      refresh()
      return
    }
    case 'pause':case 'retry':case 'compact':case 'checkpoint': {
      assertCurrent(d)
      const name=op==='pause'&&(current?.status==='paused'||current?.paused)?'resume':op
      const request=async()=>{
        assertCurrent(d)
        const result=await action('worker_'+name,writeParams(d))
        if(result.requested===true) diagnostics=undefined
        if(result.requested===true) warn('请求已受理，等待运行时更新')
        else report('操作回执',result)
        refresh()
      }
      if(op==='retry') return dialog('请求重试','<p>请先确认上一次执行的结果，避免重复提交。重试可能产生额外费用。</p>','请求重试',request)
      return request()
    }
    case 'recover':return report('恢复核对',await action('worker_recover',{job_id}))
    case 'handoff':return report('本地交接预览',await action('worker_handoff',{job_id}))
    case 'lastCheck':{
      const check=d.recorded_check
      if(!check)throw Error('未记录核验')
      const result=await action('worker_verify',{job_id,op:'get',event:check.event})
      assertCurrent(d)
      if(result.job_id!==job_id||result.version!==check.event||result.digest!==check.digest||current?.event!==d.event)
        throw Error('核验记录与当前答复不匹配')
      return report('已记录的核验 · 当时的证据',result)
    }
    case 'decide':
      assertCurrent(d)
      return decisionDialog(d,()=>current?.job_id===d.job_id&&current.event===d.event&&!stale,dialog,refresh)
    case 'verify':return dialog('核对测试证据',input('commands','预期测试命令 · 每行一条')+
      '<label>允许变更的文件 · 每行一个，留空表示不允许变更<textarea rows="4" name="scope" maxlength="8000"></textarea></label>'+
      '<p>只核对已有证据，不执行命令。</p>','核验',async v=>{
      const lines=(s:string)=>s.split(/\r?\n/).map(line=>line.trim()).filter(Boolean)
      const fields={commands:lines(v.commands),scope:lines(v.scope)}
      const result=await action('worker_verify',{job_id,...fields})
      if(result.job_id!==job_id||result.version!==d.event||current?.job_id!==job_id||current.event!==d.event)
        throw Error('答复已变化，请重新核对')
      dialog('核验结果',structured(result),'记录核验结果',async()=>{
        assertCurrent(d)
        const saved=await action('worker_verify',writeParams(d,{...fields,op:'record'}))
        report('核验记录回执',saved)
        void refreshDetail()
      })
    })
    case 'taskMemory':return taskMemoryAction(d,arg,extra,dialog,()=>{
      assertCurrent(d)
      if(tab!=='memory')throw Error('请重新打开记忆')
    },async p=>{await readTab(p);if(tab==='memory'&&d.job_id===id)content.scrollTop=0})
  }
}


const showRecordMenu=recordMenu($('jobMenu'),(job,op)=>void run(async()=>{
  await recordAction(job,op,dialog,async command=>{
    const note=await changeRecord(job,command,refreshList)
    warn(command==='archive'&&!ended(job.status)?note+'。任务仍保留原状态。':note)
  },openJob)
}))
function cardMenu(target:Element,point?:MouseEvent){
  const row=target.closest<HTMLElement>('.jobRow')
  if(!row||working||modal.open)return
  const job=records[bucket].rows.find(item=>item.id===row.dataset.job)
  if(job)showRecordMenu(job,row.querySelector<HTMLElement>('.jobMore')!,point)
}
document.addEventListener('contextmenu',ev=>{
  if(!(ev.target as Element).closest('.jobRow'))return
  ev.preventDefault()
  cardMenu(ev.target as Element,ev)
})
document.querySelectorAll<HTMLElement>('[data-icon]').forEach(el=>el.insertAdjacentHTML('afterbegin',icon(el.dataset.icon!)))
initializeLocale()
localizePage(body)
$<HTMLSelectElement>('language').value=locale()
$<HTMLSelectElement>('language').onchange=()=>{
  setLocale($<HTMLSelectElement>('language').value as Locale)
  $<HTMLSelectElement>('language').value=locale()
  localizePage(body)
  document.title=t(metadata?.demo?'Relay Workers · 本地演练':'Relay Workers · 助手工作台')
  $('connection').textContent=t(connected?'● 实时':'重连中 · 定时刷新')
  if(lastNotice)$('notice').querySelector('span')!.textContent=t(lastNotice)
  markup=new WeakMap<Element,string>()
  navigation()
  if(current){display(true);renderPane(true)}
  else if(!id&&extra&&(mode==='assistants'||Object.hasOwn(centers,mode)))renderManagement(extra)
  theme(preference('theme')??'system')
}
document.addEventListener('click',ev=>{
  const target=(ev.target as Element).closest<HTMLButtonElement>('button[data-do]')
  if(!target || target.disabled) return
  ev.preventDefault()
  const {do:op,arg}=target.dataset
  if(op==='jobMenu')return cardMenu(target)
  if(target.closest?.('#taskDrawer'))$('taskDrawer').hidePopover()
  if(op==='copyAnswer'){
    const text=arg==='answer'?current?.answer:arg==='preview'?current?.preview_text:timeline.lines.find(line=>line.kind==='answer'&&line.seq===Number(arg))?.text
    if(text)void copyText(text).then(()=>warn('答复已复制')).catch(()=>warn('复制失败，请手动选择文本'))
    return
  }
  if(op==='copyBlock'){
    const pre=target.closest('.copyBlock')?.querySelector('pre')
    if(pre)void copyText(pre.textContent??'').then(()=>{const prior=target.textContent;target.textContent=t('已复制');setTimeout(()=>target.textContent=prior,1600)}).catch(()=>warn('复制失败，请手动选择文本'))
    return
  }
  if(op==='hide') {$('notice').hidden=true;return}
  if(op==='dismiss') {if(!working)dismiss();return}
  if(op==='boardRefresh'||op==='boardMore'){
    if(current)void projectBoard.read(current.job_id,op==='boardMore',detailController.signal,renderInsights)
    return
  }
  if(op==='syncWorkspace'||op==='syncReview'){
    const d=current
    if(!working&&d)void syncWorkspace(d,op==='syncReview').catch(err=>{if(id===d.job_id)warn(String(err))})
    return
  }
  if(op==='send'||op==='deliver'||op==='queueOnly'||op==='afterReply') {
    const d=current
    if(!working&&d&&!latestSubmission(d.job_id)?.busy)
      void send(d,op==='deliver'?arg:undefined,op==='queueOnly',op==='afterReply').catch(err=>{if(id===d.job_id)warn(String(err))})
    return
  }
  if(op) void run(()=>handle(op,arg??''))
})
modal.oncancel=ev=>{
  if(ev.target!==modal)return
  ev.preventDefault()
  if(!working)dismiss()
}
message.oninput=()=>{
  if(id) {
    if(message.value) drafts.set(id,{text:message.value})
    else drafts.delete(id)
  }
  controls()
}
document.addEventListener('compositionstart',ev=>{
  if(ev.target===message){composing=true;controls()}
})
document.addEventListener('compositionend',ev=>{
  if(ev.target===message){composing=false;controls()}
})
content.addEventListener('change',ev=>{
  if(ev.target instanceof HTMLSelectElement&&ev.target.id==='patchFile')void handle('diffFile',ev.target.value)
})
document.addEventListener('keydown',ev=>{
  if(ev.defaultPrevented || ev.isComposing || ev.keyCode===229 || modal.open || composing && ev.target===message) return
  // Esc dismisses the CLI menu and Ctrl+K edits its prompt. Leave both with
  // xterm while the user controls the console, including in full screen.
  if(terminal.writable&&$('xterm').contains(ev.target as Node))return
  if((ev.key==='ContextMenu'||ev.shiftKey&&ev.key==='F10')&&(ev.target as Element).closest('.jobRow')){
    ev.preventDefault()
    return cardMenu(ev.target as Element)
  }
  if(ev.key==='Enter' && ev.target===message && !ev.shiftKey && !ev.altKey) {
    ev.preventDefault()
    if(!ev.repeat && !button('send').disabled) button('send').click()
    return
  }
  if(ev.key==='Escape') {dismiss();body.classList.remove('full','focus')}
  if(ev.ctrlKey || ev.metaKey) {
    if(ev.key.toLowerCase()==='k') {ev.preventDefault();query.focus();query.select()}
  }
})
for(const field of [query,project,filter]) field.oninput=()=>{
  list.scrollTop=0
  if(mode==='pending'&&filter.value!=='pending') mode='home'
  navigation()
  if(field===query && id && matchMedia('(max-width: 750px)').matches) body.classList.add('drawer')
}
query.onkeydown=ev=>{
  if(ev.key==='Enter' && !ev.isComposing && ev.keyCode!==229 && !ev.repeat && filtered.length) openJob(filtered[0].id)
}
list.onscroll=()=>{
  if (!frame) frame=requestAnimationFrame(()=>{frame=0;jobsView()})
}
new ResizeObserver(jobsView).observe(list)
for(const side of ['left','right']) {
  const grip=$(side+'Grip')
  const resize=(n:number)=>body.style.setProperty('--'+side,Math.max(220,Math.min(370,n))+'px')
  const saved=preference(side)
  if(saved && Number.isFinite(Number(saved))) resize(Number(saved))
  grip.onpointerdown=ev=>grip.setPointerCapture(ev.pointerId)
  grip.onpointermove=ev=>{
    if(grip.hasPointerCapture(ev.pointerId)) resize(side==='left'?ev.clientX:innerWidth-ev.clientX)
  }
  grip.onlostpointercapture=()=>preference(side,String(grip.parentElement!.offsetWidth))
}
let stopped=false
let events:EventSource|undefined, pendingList=0, pendingDetail=0
function connect() {
  if(stopped||!window.EventSource || events) return
  events=new EventSource('./updates')
  events.onopen=()=>{connected=true;if(id)void refreshDetail(true);if(!listing)void refreshList()}
  events.addEventListener?.('history',ev=>{
    if(Number((ev as MessageEvent).data)!==records.cursor)void refreshList()
  })
  events.onerror=()=>{
    connected=false
    $('connection').textContent=t('重连中 · 定时刷新')
  }
  events.onmessage=ev=>onUpdate(ev.data,(job,event)=>{
    if(!pendingList&&(job!==id||event!==(current?.event??0)))
      pendingList=window.setTimeout(()=>{pendingList=0;void refreshList()},800)
    if(job===id&&event>=(current?.event??0))scheduleDetail()
    else if(current?.reviews?.some(r=>r.id===job)||current?.next_stages?.some(r=>r.id===job)||current?.dependencies?.items.some(r=>r.id===job))
      scheduleDetail(true)
  })
}
window.onhashchange=()=>location.hash?openJob(location.hash.slice(1)):void overview('home')
window.onpagehide=()=>{
  events?.close()
  events=undefined
  connected=false
  terminal.stop()
}
window.onpageshow=ev=>{if(ev.persisted){connect();refresh()}}
document.addEventListener('visibilitychange',()=>{if(!document.hidden) refresh()})
theme(preference('theme')??'system')
setFont(Number(preference('font'))||14)
if(location.hash) openJob(location.hash.slice(1))
void refreshList()
connect()
window.setInterval(clock,1000)
window.setInterval(()=>{
  if (!document.hidden && !connected) {scheduleDetail();void refreshList()}
  else if (!document.hidden && current?.status==='running') scheduleDetail()
},4000)
window.setInterval(()=>{if(connected && !document.hidden) {scheduleDetail();void refreshList()}},30000)

