import {commandNetwork,packageHosts} from '../../shared/compute.js'
import {executionPhase} from './execution-phase.js'
import {agentTree} from './agent-tree.js'
import {taskResources} from './task-resources.js'
import {stagingBanner} from './workflow-view.js'
import {collectionPanel} from './collection.js'
import {recoveryCard} from './recovery-flow.js'
import {scopeFiles} from './scope-files.js'
import {locale,t} from './i18n.js'
import {patchIndex} from './patch-index.js'
import {changesPanel,liveChanges,previewAction} from './change-preview.js'
import {destinationNotice} from '../../shared/gateway.js'
import type {Line} from './timeline.js'
import {toolGroup} from './tool-activity.js'
import {configuration} from './config-snapshot.js'
import {parsePatch} from 'diff'
import {answerText,escapeHTML,numberedDiff,type Layout} from './readable.js'
import {active,direct,restorable,ended,idle,isRecord,pending,queue,type CopyReport,type Data,type Detail,type Job} from './protocol.js'
import {gatewayView,waiting,milestones} from './gateway-view.js'

export const e=escapeHTML
const paths:Record<string,string>={
  archive:'M3 4h18v5H3zM5 9v11h14V9M9 13h6',restore:'M4 10l5-5M4 10l5 5M4 10h10a6 6 0 0 1 0 12',
  trash:'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  menu:'M3 5h18M3 12h18M3 19h18', home:'M3 10l9-7 9 7v11h-7v-7h-4v7H3Z',
  board:'M3 4h18v16H3zM9 4v16M15 4v16', users:'M15 21v-3a6 5 0 0 0-12 0v3M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 4q6 4 0 8m0 3q5 0 4 6',
  plus:'M12 4v16M4 12h16',close:'M5 5l14 14M19 5 5 19',side:'M3 4h18v16H3zM15 4v16',
  expand:'M3 9V3h6M15 3h6v6M21 15v6h-6M9 21H3v-6', terminal:'M3 5h18v14H3zM6 9l3 3-3 3M12 15h5',
  inbox:'M3 13l3-9h12l3 9v7H3zM3 13h5l2 3h4l2-3h5',search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  settings:'M3 6h4m4 0h10M3 18h10m4 0h4M7 4h4v4H7zM13 16h4v4h-4z'
}
export const icon=(key:string)=>`<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[key]}"/></svg>`
export const btn=(op:string,text:string,arg='',cls='',disabled='')=>`<button type="button" data-do="${e(op)}" data-arg="${e(arg)}" class="${e(cls)}" ${disabled?'disabled title="'+e(t(disabled))+'"':''}>${e(t(text))}</button>`
export const blank=(text:string)=>`<p class="blank">${e(text)}</p>`
export const pre=(text:unknown)=>text==null||text===''?'':`<div class="copyBlock"><pre>${e(text)}</pre>${btn('copyBlock','复制')}</div>`
const labels:Record<string,string>={
  running:'运行中',retrying:'重试中',queued:'已排队',starting:'启动中',awaiting_confirmation:'待确认',paused:'已暂停',
  awaiting_approval:'待审批',waiting_approval:'待审批',answered:'已答复',completed:'已完成',closed:'已结束',failed:'失败',
  interrupted:'中断',cancelled:'已取消',sleeping:'休眠',hibernating:'休眠',recovering:'恢复中',compacting:'压缩中',
  archived:'归档',uncertain:'待核对',handoff:'交接中',waiting:'等待中',reviewer:'审查员',general:'通用助手',
  researcher:'研究员',developer:'开发助手',tester:'测试员',analyst:'建模分析',creator:'素材创作',designer:'设计师',
  provider:'渠道',role:'角色',model:'模型',status:'状态',version:'版本',changes:'变更',usage:'用量',requested:'请求已提交',
  tests:'测试记录',verified:'已核验',user_accepted:'用户接受',tests_passed:'测试通过',conflicts:'冲突',unverified:'未验证',
  job_id:'任务编号',assistant_id:'助手编号',paused_state:'暂停状态',queue_length:'排队消息',interactions:'交互项',
  capabilities:'支持能力',delivered:'已投递',text:'正文',source:'来源',effective:'生效值',history:'历史',reason:'原因',
  description:'说明',type:'类型',risk:'风险',restart:'需要重启',default_value:'默认值',enabled:'启用',name:'名称',
  kind:'类别',entries:'条目',values:'配置值',created_at:'创建时间',updated_at:'修改时间',sharing:'共享范围',
  file:'文件',bytes:'字节',base:'基线',code:'退出码',timeout:'超时',finished:'已结束',applied:'已应用',
  commands:'测试命令',baseline:'基线摘要',priority:'优先级',depends_on:'依赖任务',schedule:'调度信息',
  group:'调度组',deadline:'截止时间',jobs:'任务',assistants:'助手',registered:'已登记',generation:'世代',
  command:'命令',exit_code:'退出码',scope:'范围',tools:'工具',network:'网络',disabled:'已禁用',default:'默认',
  'public-search':'公开检索',public:'公开',exec:'隔离执行',read:'只读',write:'可写',
  added:'新增',modified:'修改',deleted:'已删除',decision:'本人决定',comparison:'比对来源',
  proof:'依据摘要',reply:'答复编号',event:'事件序号',at:'记录时间',
  tests_sha256:'测试证据哈希',verified_commands:'已核验命令',executed:'已执行',
  reason_code:'拒绝原因码',non_cached:'非缓存 Token',cache_hit_ratio:'缓存命中率'
}
export const label=(s?:string)=>t(s && Object.hasOwn(labels,s)?labels[s]:s||'—')
export const status=(s:string,awaitingInput?:boolean,isPaused?:boolean,stuckPause?:boolean)=>{
  if (isPaused&&!ended(s)) return `<span class="status warn">! ${e(t(stuckPause?'已软暂停':'已暂停'))}</span>`
  if (s==='interrupted'&&awaitingInput) return `<span class="status quiet">○ ${e(t('等你回复'))}</span>`
  const [tone,symbol]=s==='failed'?['bad','×']:pending(s)?['warn','!']:active(s)?['live','●']:ended(s)?['rest','■']:['quiet','○']
  return `<span class="status ${tone}">${symbol} ${e(t(label(s)))}</span>`
}
export const pairs=(rows:[string,unknown][])=>`<dl>${rows.map(([k,v])=>`<div><dt>${e(k)}</dt><dd>${e(v??'—')}</dd></div>`).join('')}</dl>`
export function structured(value:unknown,depth=0,field=""):string {
  if (depth>=5 && typeof value==='object') return pre(JSON.stringify(value,null,2))
  if (Array.isArray(value)) return value.length?value.map(v=>`<div class="entry">${structured(v,depth+1)}</div>`).join(''):blank('无记录')
  if (isRecord(value)) return Object.entries(value).map(([key,v])=>
    v && typeof v==='object' ? `<details ${depth===0?'open':''}><summary>${e(label(key))}</summary>${structured(v,depth+1)}</details>` :
    `<div class="field"><small>${e(label(key))}</small>${structured(v,depth+1,key)}</div>`).join('') || blank('未返回字段')
  const text=String(typeof value==='boolean'?value?'是':'否':value??'—')
  return depth===0||text.length>100||text.includes('\n')||/(?:^|_)(?:id|sha256|digest|hash|command|argv|stdout|stderr)$/i.test(field)
    ?pre(text):'<span class="scalar">'+e(text)+'</span>'
}
export const date=(stamp:string|number)=>new Date(stamp).toLocaleString(locale()==='zh'?'zh-CN':'en-US',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
function compactTok(n:number){
  if(n>=1_000_000)return (n/1_000_000).toFixed(n>=10_000_000?0:1)+'M'
  if(n>=1_000)return (n/1_000).toFixed(n>=10_000?0:1)+'K'
  return String(n)
}
export function jobCard(j:Job,id='') {
  const tok=j.non_cached!==undefined&&j.non_cached>0?compactTok(j.non_cached)+(locale()==='en'?' net':' 净')+(j.cache_hit_ratio!==undefined?' · '+Math.round(j.cache_hit_ratio*100)+'%':'')
    :j.tokens&&j.tokens>0?compactTok(j.tokens)+' tok':''
  const chg=j.changed&&j.changed>0?j.changed+(locale()==='en'?' diff':' 变更'):''
  const meta=j.demo?t('本地演练'):[j.project,label(j.provider),tok,chg].filter(Boolean).join(' · ')
  const tip=[j.title||j.id,meta].filter(Boolean).join('\n')
  return `<div class="jobRow" data-job="${e(j.id)}"><button class="job ${id===j.id?'chosen':''}" data-do="job" data-arg="${e(j.id)}" title="${e(tip)}">
    <strong data-user-content>${e(j.title||j.id)}</strong><span>${status(j.status,j.awaiting_input,j.paused,j.stuck)} <small>${e(meta)}</small><time>${e(date(j.updated))}</time></span></button>
    <button class="jobMore icon" type="button" data-do="jobMenu" aria-label="${e(t('会话操作'))} · ${e(j.title||j.id)}" aria-haspopup="menu" aria-controls="jobMenu" aria-expanded="false" title="${e(t('会话操作（也可右键）'))}">⋯</button></div>`
}
export const demoSample='统计今日完成数量，设计 3，开发 5，测试 7'
export function board(jobs:Job[],mode:string,demo=false,bucket='main',hasWorkspace=false) {
  if(bucket!=='main'){
    const trash=bucket==='trash'
    return `<div class="row"><h1>${trash?'回收站':'已归档'}</h1>${btn('mainRecords','返回未归档')}</div>
      <p>${trash?'删除的记录保留在本机。可恢复，也可永久删除以清理工作副本。':'归档不会停止助手。可通过右键或「⋯」取消归档。'}</p>
      ${jobs.length?`<div class="recent">${jobs.map(j=>jobCard(j)).join('')}</div>`:blank(trash?'回收站中没有匹配的记录':'没有匹配的归档会话')}`
  }
  const groups=['待处理','运行与排队','已答复与休眠','已结束']
  const lists=groups.map(()=>[] as Job[])
  for (const j of jobs) lists[pending(j.status)||j.paused&&!ended(j.status)?0:ended(j.status)?3:active(j.status)?1:2].push(j)
  if (mode==='board') return `<h1>任务看板</h1><p>按当前筛选显示已加载的会话</p><div class="board">
    ${groups.map((name,i)=>`<section><h3>${name}<b>${lists[i].length}</b></h3>
    ${lists[i].map(j=>jobCard(j)).join('')||blank('暂无任务')}</section>`).join('')}</div>`
  const showSample=demo&&mode==='home'
  const intro=showSample?`<section class="demoIntro">
    <div class="demoCopy"><strong>本地演练</strong><h1>从一份统计报告开始</h1>
    <p>用示例数据派单，试试追问、接管终端和下载文件。<br>本机按规则统计文字和数字，全程离线，不调用模型或执行命令。</p>
    ${btn('sample','试用示例任务','','primary')}${btn('new','自定义任务')}</div>
    <div class="demoExample"><div class="row"><strong>示例数据</strong><small>今日完成数量</small></div>
      <div class="demoBars">${[['设计',3],['开发',5],['测试',7]].map(([team,n])=>`<div><span>${team}</span><meter value="${n}" max="7" aria-label="${team}"></meter><strong>${n}</strong></div>`).join('')}</div>
      <div class="row"><small>预计生成文件</small><strong>summary.md</strong></div>
    </div></section>`:''
  if(hasWorkspace&&mode==='home')return `<section class="workRecent">
    <div class="row"><h2>最近会话</h2>${btn('board','打开看板')}</div>
    <p>当前筛选 · 已加载 ${jobs.length} 个会话</p>
    ${jobs.length?`<div class="recent">${jobs.map(j=>jobCard(j)).join('')}</div>`:blank('没有匹配的会话。可调整筛选或新建任务。')}</section>`
  return `${intro}<div class="row"><h1>${mode==='pending'?'待处理':showSample?'任务概览':'工作台'}</h1>${showSample?'':btn('new','＋ 新建任务','','primary')}</div>
    <p>当前筛选 · 已加载 ${jobs.length} 个会话</p><div class="summary">${groups.map((name,i)=>
      `<div><small>${name}</small><strong>${lists[i].length}</strong></div>`).join('')}</div>
    <div class="row"><h2>${mode==='pending'?'需要你处理':'最近会话'}</h2>${btn('board','打开看板')}</div>
    ${jobs.length?`<div class="recent">${jobs.map(j=>jobCard(j)).join('')}</div>`:blank(mode==='pending'?'当前没有待处理的会话':'没有匹配的会话。可调整筛选或新建任务。')}`
}
export const tabs:Record<string,string>={chat:'对话',terminal:'终端',changes:'变更',tests:'测试',logs:'日志',usage:'用量',memory:'记忆',config:'配置',extensions:'扩展',permissions:'权限',recovery:'恢复',execution:'执行明细'}
export const tab=(name:string)=>btn('tab',tabs[name],name)
const groups:Record<string,string[]>={changes:['changes','tests'],recovery:['recovery','usage','execution']}
const settings=['permissions','config','extensions','memory','logs']
export function taskNavigation(current:string){
  const parents={chat:'对话',changes:'变更与测试',terminal:'终端',recovery:'运行与恢复'}
  const group=Object.keys(groups).find(k=>groups[k].includes(current))??current
  return Object.entries(parents).map(([key,text])=>btn('tab',text,key,group===key?'chosen':'')).join('')
}
export function sectionTabs(name:string){
  const group=Object.values(groups).find(items=>items.includes(name))??(settings.includes(name)?settings:undefined)
  return group?'<nav class="sections" aria-label="当前视图分区">'+group.map(k=>btn('tab',tabs[k],k,name===k?'chosen':'')).join('')+'</nav>':''
}
const processButton=(d:Detail)=>d.process_settings?
  btn('processSettings',d.process_settings.pending.length?'本次设置 · 待生效':'本次设置'):''
export const syncText=(zh:string,en:string)=>locale()==='en'?en:zh
export function workspaceSyncButton(d:Detail,scanning=false){
  const sync=d.workspace_sync
  if(!sync)return ''
  const waiting=sync.state==='queued'||sync.state==='applying'
  if(!sync.available&&!waiting&&!scanning)return ''
  const label=scanning?syncText('正在扫描…','Scanning…'):sync.state==='queued'?syncText('等待同步','Sync queued'):
    sync.state==='applying'?syncText('正在同步…','Syncing…'):syncText('同步工作区','Sync workspace')
  const hint=syncText('加入新文件，刷新副本中未修改的文件。冲突和删除保留副本。','Add new files and refresh unchanged copies. Keep local edits and deletions.')
  return `<span class="tabActions"><button type="button" class="tabAction" data-do="syncWorkspace" title="${e(hint)}" ${waiting||scanning?'disabled':''}>${e(label)}</button>`+
    (!waiting&&!scanning&&sync.revisit?btn('syncReview',syncText('重新核对已跳过项','Review skipped files'),'','tabAction'):'')+'</span>'
}
export function workspaceSyncSuccess(sync:NonNullable<Detail['workspace_sync']>){
  if(sync.state!=='done'||sync.conflicts?.length||sync.skipped||sync.warnings||sync.unknown||sync.unsent||sync.review_required||sync.missing_count)return ''
  return syncText('工作区同步完成 · 新增 ','Workspace synced · Added ')+(sync.added??0)+
    syncText(' · 刷新 ',' · Refreshed ')+(sync.refreshed??0)
}
export function workspaceSyncStatus(d:Detail,details=false){
  const sync=d.workspace_sync
  if(!sync?.state)return ''
  const conflicts=sync.conflicts??[]
  const text=sync.state==='queued'?syncText('等待当前工具执行结束后同步。','Waiting for the current tool to finish.'):
    sync.state==='applying'?syncText('正在同步，保留副本中的修改。','Syncing while keeping local edits.'):
    sync.state==='failed'?syncText('工作区同步中断 · 新增 ','Workspace sync interrupted · Added ')+(sync.added??0):
    syncText('同步完成 · 新增 ','Sync complete · Added ')+(sync.added??0)
  const counts=(sync.refreshed?syncText(' · 刷新 ',' · Refreshed ')+sync.refreshed:'')+
    (sync.unknown?syncText(' · 待核对送达 ',' · Unverified ')+sync.unknown:'')+
    (sync.unsent?syncText(' · 尚未发完 ',' · Unsent ')+sync.unsent:'')+
    (sync.review_required?syncText(' · 待核对，点击「同步工作区」 ',' · Review via Sync workspace ')+sync.review_required:'')+
    (conflicts.length?syncText(' · 冲突未覆盖 ',' · Conflicts kept ')+conflicts.length:'')+
    (sync.warnings?syncText(' · 内容提醒 ',' · Content warnings ')+sync.warnings:'')+
    (sync.skipped?syncText(' · 跳过 ',' · Skipped ')+sync.skipped:'')
  if(details)return `<p>${e(text+counts)}</p>
    ${sync.message?'<p>'+e(t(sync.message))+'</p>':''}
    <p>${e(syncText('加入新文件，刷新未改动的副本。保留双方冲突，不传播删除，不写回原目录。','New files and clean updates only. Conflicts stay in the copy. Nothing is deleted or written back.'))}</p>
    ${sync.missing?.length?'<h3>'+e(syncText('原目录中已删除或不再可用，副本保留','Missing or no longer available, kept in the copy'))+' ('+sync.missing.length+'/'+sync.missing_count+')</h3>'+pre(sync.missing.join('\n')):''}
    ${conflicts.length?'<h3>'+e(syncText('同名文件，已保留副本版本','Existing files kept in the copy'))+'</h3>'+pre(conflicts.join('\n')):''}`
  if(workspaceSyncSuccess(sync))return ''
  return `<div class="alert" role="status">${e(text+counts)} ${btn('syncReport',syncText('同步详情','Sync details'))}</div>`
}
export function taskSettings(d:Detail,scanning=false){
  return workspaceSyncButton(d,scanning)+(d.workspace_sync?.state?btn('syncReport',syncText('同步详情','Sync details')):'')+
    processButton(d)+(d.compute?.gpu&&d.compute.gpu!=='off'?btn('render',syncText('渲染与设备','Render & devices')):'')+(d.tool_status?btn('taskTools','本次工具 · '+d.tool_status.enabled.length+' 开启'):'')+
    settings.map(k=>btn('tab',({logs:'详细事件日志',config:'配置快照',permissions:'权限与范围',memory:'任务记忆',extensions:'扩展管理'} as Record<string,string>)[k],k)).join('')+
    (!d.legacy&&d.bucket?btn('fileJob',d.bucket==='trash'?'恢复或永久删除':d.bucket==='archive'?'取消归档或删除':'归档或删除'):'')
}
const gateway=gatewayView({btn,e,pairs,tab,label,blank})
export function identity(d:Detail) {
  const name=e(d.assistant_id && d.assistant_id!=='default'?d.assistant_id:label(d.role))
  return `<h2><span class="assistantName" title="${name}">${name}</span> ${status(d.status,d.awaiting_input,d.paused,d.stuck?.level==='pause')}${persistentTag(d)}</h2><small>${d.bucket==='archive'?t('已归档')+' · ':d.bucket==='trash'?t('回收站')+' · ':''}${d.demo?t('本地演练')+' · 规则统计 · 未调用模型':e(label(d.provider))+' · '+e(d.model)+' · '+e(label(d.effort))} ${d.legacy?' · 旧版':''}</small>`
}
export function queueView(d:Detail,sentIds=new Set<string>()) {
  const entries=queue(d)
  const locked=entries.some(m=>m.delivery_state || sentIds.has(m.id))
  const external=!d.live&&['standalone','legacy'].includes(d.tool_status?.terminal??'')
  return (external&&entries.length?'<p class="alert">待本人在原终端确认。按顺序复制到原终端提交，收到匹配回执后才显示已送达。旧版进程可能需要手动核对。</p>':'')+entries.map((m,i)=>{
    const legacy=!d.queue?.some(v=>v.id===m.id)
    const uncertain=m.delivery_state==='uncertain'
    const pending=m.delivery_state==='claimed'||sentIds.has(m.id)
    const ops=uncertain?btn('resolveDelivery','核对投递结果',m.id,'danger'):pending?btn('refresh','刷新回执'):
      (external&&i===0?btn('copyHead','复制续作指令',m.id):btn('deliver',restorable(d)?'同站恢复并发送':'发送',m.id,'',!(direct(d)||restorable(d))||i!==0?'在线答复后可发送队首消息':''))+
      (legacy?'':btn('edit','修改',m.id)+btn('remove','撤回',m.id)+
        btn('up','上移',m.id,'',locked?'等待队首回执':!i?'已在开头':'')+
        btn('down','下移',m.id,'',locked?'等待队首回执':i===entries.length-1?'已在末尾':''))
    return `<div class="entry"><small>${uncertain?'投递结果未知 · 请勿重发':pending?'等待客户端回执':legacy?'待发草稿':m.upgrading?t('等待旧终端保存，切换后自动发送。修改后需手动发送。'):d.after_reply_id===m.id?'答复后自动发送，修改后需手动发送':'排队 '+(i+1)}</small>${pre(m.message)}<div class="wrap">${ops}</div></div>`
  }).join('')+(d.queue?.length?btn('clearQueue','清空队列','','danger',locked?'请先核对投递结果':''):'')
}
export function excludedNotice(x:Detail['excluded']){
  return x?`<p class="alert">部分文件未回收。受限 ${e(x.restricted)} 项，超出容量或数量 ${e(x.limits)} 项，读取失败 ${e(x.unreadable)} 项。未确认删除项。可先下载可用成果，终端在线时可让助手整理后重新提交。</p>`:''
}
const rejectReasonText:Record<string,string>={
  policy_changed:'策略或授权已变化',deadline_exceeded:'超过任务时限',capability_denied:'工具能力未授权',
  empty_or_duplicate_output:'上游返回空或重复内容',invalid_output_schema:'响应结构或工具协议异常',
  response_too_large:'响应体积超过上限',effort_conflict:'推理强度与要求冲突',
  model_unavailable:'所选模型不可用',rejected_unknown:'未分类本地拒绝'
}
export function banner(d:Detail,elapsed:number) {
  const notice=d.workspace_notice?`<div class="alert" role="status">${e(t(d.workspace_notice))}</div>`:''
  const computeWarn=d.compute_warnings?.length?`<div class="alert" role="status">! ${e(d.compute_warnings.map(w=>(w.code==='gpu_fallback'?t('GPU 已回落为 CPU'):t('软件源已回落为离线'))+'（'+w.reason+'）').join(' · '))} ${tab('recovery')}</div>`:''
  const rejectWarn=d.rejected_reason&&(d.status==='interrupted'||d.status==='failed')?`<div class="alert" role="status">! ${e(t('最近一次上游响应未通过本地检查'))}：${e(t(rejectReasonText[d.rejected_reason]??d.rejected_reason))} ${tab('recovery')}</div>`:''
  return stagingBanner(d)+taskBanner(d,elapsed)+computeWarn+rejectWarn+notice
}
function taskBanner(d:Detail,elapsed:number) {
  if(d.can_upgrade&&!queue(d).length&&!d.paused&&!d.scope_conflict)
    return `<div class="alert" role="status">${t('发消息时自动切到新版，保留任务编号和副本。正在运行的任务会先完成本轮。')}</div>`
  if(d.can_reopen&&d.status==='completed'&&!d.live&&(!d.bucket||d.bucket==='main'))
    return `<div class="alert" role="status">${t('已保存答复和副本。发送下一条消息时才会唤醒助手。')} ${btn('reopen','继续此任务','','primary')} ${d.reopen_limits?.length?btn('processSettings','调整提醒'):''}</div>`
  if(d.reopen_blocked&&d.status==='completed'&&!d.live&&(!d.bucket||d.bucket==='main')){
    const reasons={timeout:'已达到时间提醒值',max_turns:'已达到轮数提醒值',token_budget:'已达到 Token 提醒值'}
    const why=[t(d.reopen_blocked),...d.reopen_limits?.map(k=>t(reasons[k]))??[]].join(' · ')
    return `<div class="alert" role="status">${e(why)} ${d.reopen_limits?.length?btn('processSettings','调整提醒','','primary'):''}</div>`
  }
  if(d.command_review?.pending)return `<div class="alert" role="status">一条隔离命令在等你确认。暂未执行。
    ${btn('reviewCommand','查看命令',d.command_review.pending.execution_id,'primary')}
    ${btn('rejectCommand','拒绝这条',d.command_review.pending.execution_id)}</div>`
  const copy=d.recovery_files?btn('recoverFiles','取回中断副本'):''
  if(d.excluded&&d.status==='answered')return excludedNotice(d.excluded)+tab('changes')
  const recovery=recoveryCard(d)
  if(recovery)return recovery
  if(d.rebuild?.review){
    const reason=d.scope_conflict??d.rebuild.blocked
    const text=d.rebuild.uncertain?'上次工具执行缺少回执。核对后可继续，旧命令不会自动重放。':'原终端已离线。核对保存的副本后可继续。'
    return `<div class="alert" role="status"><span>${t(text)}</span> ${reason?e(t(reason)):btn('rebuild','核对后继续','','primary')}${copy}${tab('recovery')}</div>`
  }
  if(d.recovery_files?.uncertain)return `<div class="alert">执行结果待核对。可取回 ${e(date(d.recovery_files.at))} 保存的副本，后续操作请先核实。${copy}${tab('recovery')}</div>`
  if (d.scope_conflict)return `<div class="alert">${e(d.scope_conflict)} ${copy}${tab('permissions')}</div>`
  if (d.rebuild||d.recovery_files)return `<div class="alert">原终端已断开，${e(date((d.rebuild??d.recovery_files)!.at))} 保存了本地进度。${d.rebuild?.blocked?e(d.rebuild.blocked)+'。':''}${copy}${d.rebuild&&!d.rebuild.blocked?btn('rebuild','核对同站恢复'):''}${tab('recovery')}</div>`
  if (d.legacy) return '<div class="alert">旧版归档 · 只读查看</div>'
  if (d.status==='awaiting_confirmation'&&!d.project_proposal) {
    const risk=d.network==='public-search'?' · 已申请公开检索（public-search），请核对敏感信息':''
    return `<div class="alert" role="status">待你确认后才会启动${e(risk)}。${btn('addRequest','定位确认区','','primary')} ${btn('cancel','取消草稿','','danger')}</div>`
  }
  if (queue(d).some(m=>m.delivery_state==='uncertain'))return `<div class="alert">投递结果未知，请核对队首。 ${btn('showQueue','查看队列')}</div>`
  if ((d.paused||d.status==='paused')&&!ended(d.status)){
    if(d.stuck?.level==='pause'){
      const steerBtn=!d.demo&&d.backend!=='sdk'?btn('resumeStuck','插话并继续','','primary'):''
      return `<div class="alert" role="status">! ${e(d.stuck.hint)} ${steerBtn} ${d.capabilities?.resume===true?btn('pause','直接恢复','',steerBtn?'':'primary'):''} ${btn('cancel','终止任务','','danger')} ${btn('tab','查看诊断','recovery')}</div>`
    }
    return `<div class="alert">任务已暂停。恢复后请核对中断记录。 ${d.capabilities?.resume===true?btn('pause','继续任务','','primary'):''} ${tab('recovery')}</div>`
  }
  const retry=waiting(d)
  if (retry)return gateway.alert(d,retry)
  if(d.tool_status?.reload?.state==='failed'&&!d.permission_notice&&!d.error&&d.tool_status.pending.length)
    return `<div class="alert">${t('重载未完成，保留原终端。')} ${e(t(d.tool_status.reload.message??''))} ${btn('taskTools','检查工具')}</div>`
  if (d.permission_notice && !d.error && !ended(d.status)) {
    const tip=d.tool_status?.terminal==='standalone'?'待本人在原终端确认。':d.awaiting_input?(queue(d).length?'可以发送队首消息。':'在下方直接回复即可继续。'):
      d.status==='running'?'正在按原权限继续。':''
    const message=t(d.permission_notice.message??'已跳过未获准的操作')
    const advice=t(d.permission_notice.alternative)
    return `<div class="alert" role="status">${e(locale()==='en'?[message,advice,t(tip)].filter(Boolean).join(' '):message+'。'+advice+tip)} ${d.tool_status?btn('taskTools','调整工具'):tab('permissions')}
     ${d.awaiting_input&&d.permission_notice.executed===false?btn('retryUnstarted','重试未执行步骤'):''}
     ${d.awaiting_input?btn('continueText','继续文字工作'):''}</div>`
  }
  if (d.status==='recovering'||d.status==='handoff') return `<div class="alert">正在恢复工作现场 ${tab('recovery')}</div>`
  if (d.status==='compacting') return `<div class="alert">正在压缩上下文 ${elapsed>=30?'· 已等待 '+Math.floor(elapsed)+' 秒，等待压缩回执':''}</div>`
  const message=gateway.notice(d)
  return message?`<div class="alert">${message} ${tab('recovery')}</div>`:''
}
export function insights(d:Detail) {
  const u=d.usage, count=d.window??d.interactions, threshold=d.threshold??90
  const rules=isRecord(d.config_snapshot?.continuity)?d.config_snapshot.continuity:{}
  const byCount=rules.enabled!==false&&rules.interactions!==false
  const totalUsed=typeof u.used==='number'&&Number.isSafeInteger(u.used)?u.used:undefined
  const cachedUsed=typeof u.cached==='number'&&Number.isSafeInteger(u.cached)?u.cached:undefined
  const inputUsed=typeof u.input==='number'&&Number.isSafeInteger(u.input)?u.input:undefined
  const nonCachedUsed=d.execution_phase?.non_cached_tokens??(totalUsed!==undefined&&cachedUsed!==undefined?Math.max(0,totalUsed-cachedUsed):undefined)
  const hitRatio=d.execution_phase?.cache_hit_ratio??(inputUsed&&cachedUsed!==undefined?cachedUsed/inputUsed:undefined)
  const fmtTok=(n?:number)=>n!==undefined?n.toLocaleString('en-US'):'—'
  const next=d.status==='awaiting_confirmation'?'核对内容后，在对话中确认启动。':
    queue(d)[0]?.delivery_state==='uncertain'?'投递结果未知，请核对队首消息。':
    d.paused||d.status==='paused'?(d.stuck?.hint?e(d.stuck.hint):'任务已暂停。'):gateway.notice(d)||
    (d.after_reply_id&&queue(d)[0]?.id===d.after_reply_id?'答复后自动发送，接管期间等待归还。':queue(d).length?'答复后展开消息队列，发送队首消息。':
      d.demo&&d.status==='answered'?'输入数字继续统计，或接管终端手动输入。':'')
  return `${status(d.status,d.awaiting_input,d.paused,d.stuck?.level==='pause')}<p>${e(date(d.updated))} ${e(t('更新'))}</p>
    ${next?`<h3>下一步</h3><p>${next}</p><div class="wrap">${queue(d).length?btn('showQueue','查看队列'):d.error||d.retry||d.stuck?tab('recovery'):tab('chat')}${d.files?.length?tab('changes'):''}</div>`:''}
    ${executionPhase(d)}${agentTree(d)}${taskResources(d)}
    <h3>交互项 <b>${e(count??'—')}${byCount?' / '+e(threshold):''}</b></h3>
    ${!byCount?'<small>'+(rules.enabled===false?'Relay 自动压缩已关闭':'按交互项压缩已关闭')+'</small>':''}
    ${byCount&&count!==undefined?`<progress max="${e(threshold)}" value="${e(count)}"></progress>`:''}
    <small>本窗口 · 累计 ${e(d.interactions??"—")} 项${d.reminder?" · 即将切换上下文":""}</small>
    ${pairs([['逻辑轮',u.turns],[d.demo?'本地统计':'网络尝试',u.attempts],['重试',u.retries],['工具调用',u.tools],
      ['总 Token',totalUsed===0&&u.input!==0&&u.output!==0?'—':fmtTok(totalUsed)],
      ...(nonCachedUsed!==undefined?[['非缓存 Token',fmtTok(nonCachedUsed)] as [string,string]]:[]),
      ...(typeof hitRatio==='number'&&Number.isFinite(hitRatio)?[['缓存命中率',(hitRatio*100).toFixed(1)+'%'] as [string,string]]:[])])}
    <h3>计划与进度</h3>${(d.plan??milestones(d)).slice(-4).map(t=>`<p class="step">${e(t)}</p>`).join('')||blank('尚无进度记录')}
    <h3>权限申请</h3>${d.approvals?.length?structured(d.approvals):tab('permissions')}
    <h3>会话操作</h3><div class="wrap">${tab('recovery')}${idle(d.status)?btn('close','保存并结束'):''}
    ${!ended(d.status)?btn('cancel','取消任务','','danger'):''}</div>
    <p>${e(d.job_id)}</p>`
}
const scanReasons:Record<string,string>={
  credentials:'可能含凭据',identity:'可能含个人信息',private_address:'可能含私有地址或用户目录',
  path:'路径受限',link:'链接或特殊文件',unreadable:'无法读取',unsupported:'不支持的二进制格式',
  script:'脚本文件',native:'本机二进制文件'
}
export function copyReportMarkup(report?:CopyReport){
  if(!report)return ''
  const group=(title:string,rows:CopyReport['warnings'],total:number)=>{
    if(!Array.isArray(rows)||!Number.isSafeInteger(total)||total<=0)return ''
    const list=rows.slice(0,500).map(({file,reason,line,column})=>{
      const visible=typeof file==='string'&&file.length<=200&&!/[\\:\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(file)&&
        !file.split('/').some(part=>!part||part==='.'||part==='..')
      const position=[line,column].map((n,i)=>n&&Number.isSafeInteger(n)&&n>0?t(i?'列':'行')+' '+n:'').filter(Boolean)
      const why=Object.hasOwn(scanReasons,reason)?scanReasons[reason]:'需要检查'
      return '<li><code dir="auto">'+e(visible?file:t('文件名已隐藏'))+'</code><small>'+
        e([...position,t(why)].join(' · '))+'</small></li>'
    })
    return '<details class="copyReport"><summary>'+e(t(title))+' · '+total+'</summary>'+
      (list.length?'<ul>'+list.join('')+'</ul>':'')+(total>list.length?'<small>'+e(t('仅显示部分记录'))+'</small>':'')+'</details>'
  }
  return group('已带入，建议检查',report.warnings,report.warning_count)+group('已跳过及原因',report.restricted,report.restricted_count)
}
export function scopeSummary(d:Detail,editable=false){
  const files=d.inputs??[]
  const local=d.demo
  const notice=!local&&destinationNotice(d,files.length>0)
  const captions:Record<string,string>={text:'只发文字',read:'只读副本',write:'读写副本',exec:'副本内执行'}
  const live=d.tool_status,allowed=live?.connected?live.effective:live?.requested
  const mode=allowed?(allowed.run!=='off'?'exec':allowed.write_file?'write':allowed.list_files||allowed.read_file?'read':'text'):(d.level||'text'),task=d.task_scope
  const limits=[task?.timeout?task.timeout+' 秒':'',task?.max_turns?task.max_turns+' 轮':'',task?.token_budget?task.token_budget+' Token':''].filter(Boolean)
  const direct=mode==='exec'&&(allowed?allowed.run==='allow':!d.command_review)
  const applied=d.live?d.applied_compute:undefined
  const network=commandNetwork(applied??d.compute,applied?.loopback??!!d.sandbox?.loopback,direct)
  const channel={offline:t('命令断网'),loopback:t('仅沙箱 TCP 回环'),packages:t('私有回环和白名单下载')}
  const resources:[string,string][]=[]
  if(d.sandbox){
    resources.push(['启动资源',d.sandbox.memory_gib+' GiB · '+(d.compute?.image??'default')])
    if(mode==='exec')resources.push([applied?'命令网络（已生效）':'命令网络（拟使用）',channel[network]],
      ['沙箱内回环',t(network==='offline'?'已关闭':'开启')],['白名单依赖下载',t(network==='packages'?'开启':'已关闭')])
    if(network==='packages')resources.push(['授权软件源',(d.compute?.package_hosts??packageHosts).join(' · ')])
    if(d.compute?.agents.max_threads)resources.push(['子代理',d.compute.agents.max_threads+' · '+t('并发')+' '+d.compute.agents.concurrency+' · '+t('最大层级')+' '+d.compute.agents.max_depth])
    if(direct&&d.compute?.workspace_cli)resources.push(['工作区 CLI',t('开启')])
    if(direct&&d.compute?.gpu_access)resources.push(['命令行 GPU',t('启动时检测')])
  }
  const controls=editable&&!d.from&&(mode!=='text'||d.network==='public-search'||task?.fallback)
  return `<section class="scopeCard"><div class="row"><strong>本次范围</strong>${live?btn('taskTools','工具 · '+live.enabled.length+' 开启 · '+live.pending.length+' 待生效'):""}${controls?btn('editTaskScope','缩小权限'):''}</div>
    ${notice?'<p'+(notice.strong?' class="alert"':'')+'>'+e(notice.text)+'</p>':''}
    ${pairs([['工作区',local?'本地演练':captions[mode]??mode],['可执行命令',!local&&mode==='exec'?(allowed?.run==='confirm'?'逐条确认':'允许 · 仅限隔离环境'):'不允许'],['公开检索',!local&&(allowed?allowed.web_search:d.network==='public-search')?'允许':'不允许'],
     ['原项目目录','不挂载'],...resources,
     ...(d.project?[['本机项目',d.project] as [string,string]]:[]),...(d.inputs?[['输入副本',files.length+' 个'] as [string,string]]:[]),[d.auto_destinations?.length?'自动切站范围':'接力候选',d.auto_destinations?.length?d.auto_destinations.join('、'):d.backup?label(d.backup)+' · 需另行确认':'无'],...(limits.length?[[d.backend==='sdk'?'SDK 任务限制':'交互任务提醒',limits.join(' · ')] as [string,string]]:[])])}
    ${network==='packages'&&d.sandbox?'<p>软件源会收到依赖名称和下载路径。</p>':''}
    ${d.bundle?`<p>已绑定项目包 <code>${e(d.bundle)}</code></p>`:''}
    ${copyReportMarkup(d.copy_report)}
    ${editable&&d.can_bind?`<div class="workBind">
      ${d.project_proposal?`<h3>助手建议的项目目录</h3><code>${e(d.project_proposal.folder)}</code>`:''}
      <div class="wrap">${btn('workspace',d.project_proposal?'核对并导入工作区':'导入或复用工作区','draft','primary')}
      ${d.project_proposal?.selected_files?'<small>仅导入指定文件</small>':btn('bindDraft','选择或拖入本地目录')+'<small>直接添加到当前草稿</small>'}</div></div>`:''}
    ${d.auto_destinations?.length?'<p class="alert">已允许自动切站。上列站点都可能收到本单副本内容、后续消息和工具输出。仅在可安全重发的临时故障时切换，保留当前模型和隔离环境。</p>':''}
    ${d.instruction_files?.length?`<p>${d.instruction_issue?'已失效的说明':'已选项目说明'} · ${e(d.instruction_files.join('、'))}</p>`:''}
    ${d.extension_issues?.map(issue=>`<small>${e(issue.id)} 未加载 · ${e(issue.reason)}</small>`).join('')??''}
    ${scopeFiles(files,editable)}
    ${local?'':`<p>${mode==='exec'?'允许隔离环境内的通用命令。':''}${files.length?'所选文件的内容和工具输出可能发往该站。':''}成果需另行审查和采用。</p>`}
   </section>`
}
function decisionLine(d:Detail){
  const stages=d.next_stages?.length?'<div class="wrap peerLinks"><small>后续任务</small>'+d.next_stages.map(r=>
    btn('job',(r.current?'本轮':'第 '+(r.reply||1)+' 轮')+' · '+label(r.role)+' · '+(r.assistant_id==='default'?'默认助手':r.assistant_id)+' · '+label(r.status),r.id)).join('')+'</div>':''
  const reviews=d.reviews?.length?'<div class="wrap peerLinks"><small>独立审查</small>'+d.reviews.map(r=>
    btn('job',(r.current?'本轮':'第 '+(r.reply||1)+' 轮')+' · '+(r.assistant_id==='default'?'默认助手':r.assistant_id)+' · '+label(r.status),r.id)).join('')+'</div>':''
  if(!d.answer||d.legacy||d.showing_previous||d.partial_manifest||d.export_error||
      !['answered','sleeping','completed'].includes(d.status)||!Number.isSafeInteger(d.reply))return reviews+stages
  const state=d.decision?.decision==='accepted'?'本人已接受':d.decision?'本人要求修改':'待本人验收'
  return `<div class="wrap decisionHint"><span>第 ${e(d.reply||1)} 次答复 · ${state}</span>${btn('compare','比较方案')}${btn('peerReview','独立审查')}${btn('nextStage',d.decision?.decision==='changes_requested'?'派发返工':'交给下一位')}${btn('decide',d.decision?'查看或更改决定':'本人验收')}</div>${reviews}${stages}`
}
function dependencyLinks(d:Detail){
  const deps=d.dependencies
  if(!deps?.items.length)return ''
  const policy=deps.requirement==='verified'?'核验通过':deps.requirement==='accepted'?'本人接受':'给出完整答复'
  const waiting=['queued','awaiting_confirmation'].includes(d.status)
  const nodes=deps.items.map((row,i)=>{
    const tone=row.reason==='dependency_failed'?'bad':row.reason?'warn':'live'
    const state=row.reason==='dependency_failed'?'已停止':row.reason==='dependency_verified'?'待核验':
      row.reason==='dependency_accepted'?'待本人接受':row.reason?'未完成':'已满足'
    const rowStatus=row.paused&&!ended(row.status)?t(row.stuck?'已软暂停':'已暂停'):label(row.status)
    return `<button type="button" class="dagNode dag-${tone}" data-do="job" data-arg="${e(row.id)}">
      <strong>#${i+1} · ${e(row.id.slice(0,8))}</strong>
      <small>${e(rowStatus)} · ${e(t(state))}${row.receipt?' · #'+e(row.receipt):''}</small></button>`
  }).join('')
  return `<details class="entry" ${waiting?'open':''}>
    <summary>${deps.items.length} 个前置任务 · ${waiting?'等待条件':'启动条件'}为全部${e(policy)}</summary>
    <small>仅控制启动顺序，未自动附加任何前置材料。以下显示前置任务的依赖拓扑与当前状态。</small>
    ${deps.changed?'<p class="alert">放行依据已经变化，请等待调度重新核对。</p>':''}
    <div class="dagFlow" role="region" aria-label="${e(t('任务依赖关系'))}">
      <div class="dagCol">${nodes}</div>
      <div class="dagEdge" aria-hidden="true"><span class="dagArrow">→</span><small>${e(t(policy))}</small><span class="dagArrow">→</span></div>
      <div class="dagTarget"><strong>${e(t('当前任务'))}</strong><small>${e(d.job_id.slice(0,8))} · ${e(label(d.status))}</small></div>
    </div>
    ${d.status==='queued'?btn('schedule','查看等待原因'):''}</details>`
}
function persistentTag(d:Detail){
  const plan=d.persistent
  return plan?'<span class="persistent">'+t('持久开发')+' · '+t('阶段')+' '+plan.stage+'/'+plan.stages+
    ' · '+t(({working:'进行中',complete:'已达成',limit:'已达限额',attention:'等待核对',stopped:'已停止'} as Record<string,string>)[plan.state]??'进行中')+'</span>':''
}
function taskFocus(d:Detail){
  if(d.demo||d.legacy||['awaiting_confirmation','queued'].includes(d.status))return ''
  const changes=liveChanges(d)
  const changed=changes?.count??d.collection?.changed??d.files?.length??0
  const elapsed=d.created?Math.max(0,Math.floor(((d.status==='running'?Date.now():new Date(d.updated).getTime())-Date.parse(d.created))/60000)):0
  const stats=[elapsed>0?t('已用时')+' '+elapsed+' '+t('分钟'):'',changed?changed+' '+t('个文件有变更'):''].filter(Boolean).join(' · ')
  const showChanges=!!(changes||changed>0||d.patch||d.manifest||d.status!=='failed')
  return '<div class="taskFocus">'+(stats?'<small>'+stats+'</small>':'')+
   '<div class="wrap">'+(!ended(d.status)?btn('addRequest','追加要求'):'')+(showChanges?btn('tab',changes?previewAction():'查看成果','changes'):'')+
   (d.collection?.pending?btn('collection','核对回收','inspect:0'):'')+'</div></div>'
}
function chat(d:Detail,lines:Line[]) {
  const log=lines.map((line,i)=>{
    const prev=lines[i-1]
    const divider=prev&&prev.generation!==line.generation?`<p class="divider">已接续到世代 ${e(line.generation)}</p>`:''
    if(line.kind==='tool')return prev?.kind==='tool'&&!divider?'':divider+toolGroup(lines,i)
    if(line.kind==='user' && line.seq===1 && line.text===d.task)return ''
    return divider+`<section class="${line.kind==='user'?'question':'response'}"><h3>${line.kind==='user'?'用户消息':e(label(d.role))} <small>#${e(line.seq)}</small></h3>${line.kind==='user'?pre(line.text):answerText(line.text,String(line.seq))}</section>`
  }).join('')
  const summary=d.answer && !lines.some(line=>line.kind==='answer' && line.text===d.answer)?`<section class="response"><h3>${e(label(d.role))} · ${d.showing_previous?'上轮答复':'返回内容'}</h3>${answerText(d.answer,'answer')}</section>`:''
  return `${d.previous_stage?'<div class="wrap peerLinks"><small>前一步第 '+e(d.previous_stage.reply||1)+' 次答复</small>'+btn('job','返回前一步',d.previous_stage.id)+'</div>':''}
    ${d.review_of?'<div class="wrap peerLinks"><small>独立审查 · 原任务第 '+e(d.review_of.reply||1)+' 次答复</small>'+btn('job','返回原任务',d.review_of.id)+'</div>':''}
    ${taskFocus(d)}
    <details class="technical taskMore"><summary>更多操作</summary><div class="wrap taskShortcuts">${processButton(d)}${btn('copyJob','复制任务编号')}${!d.legacy&&!d.demo?btn('cloneJob','基于此单配置再建一单'):''}
     ${d.tool_status&&!['queued','awaiting_confirmation'].includes(d.status)?btn('taskTools','工具 · '+d.tool_status.enabled.length+' 开启 · '+d.tool_status.pending.length+' 待生效'):''}
     ${d.tool_status?.last_denial?'<small>最近拒绝 · '+e(d.tool_status.last_denial.message)+'</small>':''}</div></details>
    ${d.tool_status?.terminal==='standalone'?'<p class="step">独立终端 · 请在原终端确认续作，工作台可调整权限和管理队列。</p>':''}
    ${d.tool_status?.command_running?'<p class="step">隔离命令正在运行，打开工具可单独中断。</p>':''}
    <section class="question"><h3>任务要求</h3>${pre(d.task)}</section>
    ${dependencyLinks(d)}
    ${d.status==='queued'&&d.task_scope?`<section class="check"><h3>排队中 · 轮到后仍需本人确认</h3>${!d.dependencies?btn('schedule','查看等待原因'):''}${scopeSummary(d,true)}</section>`:''}
    ${d.status==='awaiting_confirmation'?`<section class="check"><h3>请核对${d.demo?'演练':'发送'}内容 · 版本 ${e(d.revision)}</h3>
      ${d.demo?'<p>仅在本机运行。输入按规则统计，终端只接收文字，不执行命令。</p>':
        pairs([['站点',d.site??d.provider],['模型',d.model],['推理档位',d.effort],['访问',d.level?label(d.level):'仅文字'],['公开检索',label(d.network)],['工具',d.tools?.join('、')]])}
      ${scopeSummary(d,true)}
      ${d.demo?'<details><summary>查看完整演练输入</summary>'+pre(d.preview||'未收到演练预览')+'</details>':pre(d.preview||'未收到发送预览')}
      ${d.command_review?`<div class="alert">命令确认已开启 · ${d.command_review.rules?'按本单规则处理，未匹配时询问。':'每条命令都需本人确认。'}
       ${d.command_review.rules?'<details><summary>仅本机使用的规则</summary>'+pre(d.command_review.rules)+'</details>':''}</div>`:''}
      ${btn('confirm','核对并启动','','primary',d.scope_conflict||(d.dependencies?.changed?'前置任务已变化':'')||(!d.preview||!d.revision?'缺少预览或版本':''))}</section>`:''}
    ${log}${summary}
    ${d.files?.length?`<div class="wrap artifactHint"><span>本轮文件变更 · ${d.files.length} 项</span>${btn('tab','查看变更与下载','changes')}</div>`:''}
    ${decisionLine(d)}
    ${d.partial_text?`<details class="fragment"><summary>中断片段 · 未完成</summary>${pre(d.partial_text)}</details>`:''}
    ${d.preview_text?`<section class="preview"><h3>实时预览 · 尚未提交</h3>${answerText(d.preview_text,'preview')}</section>`:''}
    ${!d.preview_text && active(d.status) && !d.paused && d.status!=='awaiting_confirmation'?`<p class="step">${e(milestones(d).at(-1)??label(d.status))}</p>`:''}`
}
export function diffView(patch:string,layout:Layout='line-by-line') {
  const shown=numberedDiff(patch,layout)
  if(shown)return shown
  if(patch.length>500000)return pre(patch)
  try {
    const files=parsePatch(patch)
    if (!files.length || patch.length>500000) return pre(patch)
    return files.map(f=>`<h3>${e(f.oldFileName)} → ${e(f.newFileName)}</h3>`+f.hunks.map(h=>{
      const rows:string[]=[]
      let removed:string[]=[], added:string[]=[]
      const flush=()=>{
        for(let i=0;i<Math.max(removed.length,added.length);i++)
          rows.push(`<div class="minus">${e(removed[i])}</div><div class="add">${e(added[i])}</div>`)
        removed=[];added=[]
      }
      for (const line of h.lines) {
        if (line.startsWith('-')) removed.push(line)
        else if (line.startsWith('+')) added.push(line)
        else {flush();rows.push(`<div>${e(line)}</div>`.repeat(2))}
      }
      flush()
      return `<small>−${h.oldStart}　＋${h.newStart}</small><div class="diff">${rows.join('')}</div>`
    }).join('')).join('')
  } catch {return pre(patch)}
}

function patchPane(patch:string,layout:Layout,selected:number){
 const files=patchIndex(patch)
 const i=Number.isInteger(selected)&&files[selected]?selected:0
 const index=files.length?'<nav class="patchIndex" aria-label="补丁文件">'+
  btn('diffFile','上一份',String(i-1),'',i===0?'已是第一份':'')+
  '<label><small>补丁 '+(i+1)+' / '+files.length+'</small><select id="patchFile" aria-label="定位补丁文件">'+
  files.map((part,n)=>'<option value="'+n+'"'+(n===i?' selected':'')+'>'+e(part.file)+'　+'+part.added+' −'+part.removed+'</option>').join('')+
  '</select></label>'+btn('diffFile','下一份',String(i+1),'',i===files.length-1?'已是最后一份':'')+'</nav>':''
 return index+layoutControls(layout,'<small>预览已脱敏，应用时请核对下载的原始补丁。</small>')+
   diffView(files[i]?.text??patch,layout)
}
function layoutControls(layout:Layout,notice=''){
 return '<div class="wrap diffTools">'+btn('diffLayout','单栏','line-by-line',layout==='line-by-line'?'chosen':'')+
   btn('diffLayout','双栏','side-by-side',layout==='side-by-side'?'chosen':'')+notice+'</div>'
}
export function pane(d:Detail,name:string,extra?:Data,error?:string,lines:Line[]=[],layout:Layout='line-by-line',selected=0) {
  if (name==='chat'||name==='terminal') return chat(d,lines)
  const section=sectionTabs(name)+`<div class="row"><h2>${tabs[name]}</h2>${name==='changes'?btn('beside','并排对话'):''}${btn('read','刷新')}</div>`
  if(name==='usage')return section+gateway.usage(d,extra,error)
  if(name==='logs'||name==='recovery'||name==='execution'){
    const diagnosis=name==='recovery'?'<details class="technical"><summary>'+t('高级调试')+'</summary>'+gateway.diagnostics(d,extra,error)+'</details>':''
    const waitingNow=waiting(d)
    const notice=waitingNow?'':gateway.notice(d)
    const heading=section+(notice?'<p>'+notice+'</p>':'')
    if(name==='logs')return heading+(d.legacy?'':btn('taskEvents','查看任务事件'))+
      (d.export_error?'<p>回收文件时出现问题，请在变更页核对。</p>':'')+diagnosis+
      milestones(d).map(t=>`<div class="entry">${pre(t)}</div>`).join('')
    if(name==='execution')return heading+'<details class="technical"><summary>'+t('高级调试')+'</summary>'+pairs([['任务编号',d.job_id],['版本',d.revision],['事件',d.event],['世代',d.generation],
      ['终端',d.live?'在线':'离线'],['答复编号',d.reply]])+'</details>'+(d.tests?structured(d.tests):blank('尚无工具执行回执'))
    if(d.legacy)return heading+'<p>旧版归档 · 只读查看</p>'+diagnosis
    const canRetry=!d.retry&&!d.paused&&!d.scope_conflict&&d.status==='interrupted'&&
      d.capabilities?.retry!==false&&isRecord(extra?.capabilities)&&extra.capabilities.retry===true
    return heading+(waitingNow?gateway.waitCard(d):'<p>请先核对执行现场和保存状态，避免重复执行。</p>')+
      `<div class="wrap">${d.from?btn('job','来源会话',d.from.id):''}${d.handoff?btn('job','后续会话',d.handoff.id):''}
      ${!d.demo&&(d.backup||d.handoff||d.from)?btn('transfer','本人核对接力'):''}${btn('checkpoint','保存检查点')}${btn('handoff','交接预览')}
      ${d.recovery_files?btn('recoverFiles','取回中断副本'):''}${d.rebuild?btn('rebuild','核对同站恢复','','',d.rebuild.blocked??d.scope_conflict):''}
      ${waitingNow?'':btn('retry','请求重试','','',canRetry?'':'运行时未允许重试')}
      ${btn('recover','恢复核对')}${btn('compact','手动 Compact','','',d.capabilities?.compact===true?'':'运行时未声明该能力')}
      </div>`+diagnosis
  }
  const details=extra?.recent_attempts?Object.fromEntries(Object.entries(extra).filter(([key])=>key!=='recent_attempts')):extra
  const report=name==='changes'&&details?.patch?Object.fromEntries(Object.entries(details).filter(([k])=>k!=='patch')):details
  const result=error?blank(error):report?structured(report):name==='changes'?
    '<div class="fileProgress"><span role="status">正在读取文件变更…</span><progress aria-label="正在读取文件变更…"></progress></div>':blank('正在读取…')
  const patch=typeof d.patch==='string'?d.patch:typeof extra?.patch==='string'?extra.patch:''
  const patchActions=d.patch_sha256&&!d.partial_manifest&&!d.export_error&&!d.legacy?
   '<div class="wrap">'+btn('downloadPatch','下载 changes.patch')+btn('copyApply','复制检查命令','check')+btn('copyApply','复制应用命令','apply')+'</div>'+
   '<p>在项目根目录核对下载的 changes.patch。先运行检查命令，确认内容后再应用。'+(d.patch_skipped?'补丁未覆盖全部变更。':'')+'</p>':''
  const u=d.usage
  switch (name) {
    case 'changes':{
      const live=changesPanel(d,preview=>layoutControls(layout)+diffView(preview,layout))
      if(live&&!d.manifest&&!d.partial_manifest&&!d.files?.length&&!d.patch_sha256&&!d.export_error&&!d.excluded)
        return section+live+collectionPanel(d)
      return section+live+(live?'<h3>'+syncText('已回收的结果','Collected results')+'</h3>':'')+
      collectionPanel(d)+decisionLine(d)+pre(d.export_error)+excludedNotice(d.excluded)+
      (d.partial_manifest?'<p class="alert">中断时的工作副本，尚未完成或验收。请先检查再使用。</p>':'')+
      (d.manifest&&d.artifacts_enabled&&d.files?.length&&!d.export_error?
        '<div class="wrap">'+btn('downloadZip',d.partial_manifest?'下载中断变更 ZIP':'下载本轮变更 ZIP')+
        '<small>保留目录结构。只打包新增和修改的副本，删除项仅列入清单。</small></div>':'')+
      ((d.files?.length??0)>8?'<details class="fileManifest"><summary>变更文件与单独下载 · '+d.files!.length+' 项</summary>':'')+
      (d.files?.map(f=>`<section><h3>${e(f.file)}</h3>${pairs([['状态',label(f.status)],['字节',f.bytes],['SHA-256',f.sha256]])}
        ${f.status==='deleted'||d.artifacts_enabled===false?'':btn('download',d.partial_manifest?'下载中断副本':'下载副本',f.file,'',!f.sha256||!Number.isSafeInteger(d.reply)?'缺少文件校验信息':'')}</section>`).join('')||blank('详情尚无产物清单'))+
      ((d.files?.length??0)>8?'</details>':'')+
      patchActions+(patch?patchPane(patch,layout,selected):blank(d.patch_sha256?'补丁较大，请下载后查看':'无可显示的文本补丁'))+'<h3>副本比对 · 只读</h3>'+result
    }
    case 'tests':return section+decisionLine(d)+pairs([['存在成功退出记录',d.exit_ok===undefined?'—':d.exit_ok?'是':'否']])+
      (d.recorded_check?`<div class="wrap"><span>最近核验 · ${d.recorded_check.verified?'已通过':'有待核对项'}</span>${btn('lastCheck','查看已记录的核验')}</div>`:'')+
      '<p>退出码仅是执行证据。请核对测试命令、范围和验收结论。</p>'+btn('verify','按命令与范围核验')+(d.tests?structured(d.tests):'')+result
    case 'config':{
      const c=configuration(d,extra)
      return section+'<section><h3>本次任务配置</h3>'+
        pairs([['助手',d.assistant_id??'默认'],['渠道',label(d.provider)],['后端',d.backend],...c.details])+
        c.notices.map(text=>'<p class="alert">'+e(text)+'</p>').join('')+
        (processButton(d)||(d.status==='awaiting_confirmation'&&!d.legacy?btn('effort','修改本次档位'):''))+
        (c.options.length?'<h3>CLI 启动参数</h3>'+pairs(c.options):'')+
        (c.ignored.length?'<p>本次未应用的配置项 · '+e(c.ignored.join('、'))+'</p>':'')+
        (c.conflicts.length?'<details><summary>配置覆盖关系</summary>'+pairs(c.conflicts)+'</details>':'')+
        '<h3>推理档位记录</h3>'+pairs(c.effort)+
        (u.native_persistent?'<p>客户端原生 Persistent。请求字段为 disabled，无法据此判断实际推理强度。</p>':'')+
        (u.native_ultra?'<p>官方客户端的轮次记录为 ultra，实际请求字段为 xhigh。上游强度以回执为准。</p>':'')+
        (u.effort_conflict?'<p class="alert">请求或上报档位冲突，请核对记录</p>':'')+
        '</section><h2>助手当前设置</h2>'+
        (extra?'<p>'+(c.changed?'助手配置版本已变化。':'')+'在下方修改默认值会影响新任务，本次任务保留上方配置。</p>':result)
    }
    case 'extensions':return section+(extra?'':result)
    case 'permissions':return section+scopeSummary(d,['awaiting_confirmation','queued'].includes(d.status))+pairs([['分类',label(d.scope)],['公开检索',label(d.network)],['工作区',label(d.level)],['工具',d.tools?.join('、')]])+
      (extra?'':result)
    default:return section
  }
}

