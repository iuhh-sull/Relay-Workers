import {isRecord,ended,type RetryNotice,type Detail,type Data} from './protocol.js'
import {costLabel} from './execution-phase.js'
import {locale,t} from './i18n.js'

// Only project known counters, status codes and categories. The server may
// be older than this page. Never print an unknown field or error envelope.
const kinds:Record<string,string>={models:'模型目录',title:'标题',sdk_title:'SDK 标题',sdk:'SDK 模型',responses:'交互模型'}
const outcomes:Record<string,string>={complete:'完整响应',failure:'请求失败',aborted:'已中止',rejected:'未通过本地检查'}
const categories:Record<string,string>={
  billing:'计费服务暂不可用',quota:'额度耗尽',group:'分组余额不足',site:'站点暂不可用',
  upstream:'上游不可用',capacity:'模型容量不足',rate:'请求限流',concurrency:'并发限制',
  stream:'响应中断',network:'连接失败',auth:'认证或权限错误',filtered:'内容策略中止',
  length:'达到长度上限',client:'客户端受限',config:'请求配置错误',model:'模型不可用',interrupted:'本轮中止'
}
const decisions:Record<string,string>={
  eligible:'允许自动重试',forbidden:'站方禁止重试',permanent:'不自动重试',unsafe:'无法确认可安全重发',
  exhausted:'自动重试已用完',aborted:'本地已中止',rejected:'本地已拒绝'
}
const rejectReasons:Record<string,string>={
  policy_changed:'策略或授权已变化',deadline_exceeded:'超过任务时限',capability_denied:'工具能力未授权',
  empty_or_duplicate_output:'上游返回空或重复内容',invalid_output_schema:'响应结构或工具协议异常',
  response_too_large:'响应体积超过上限',effort_conflict:'推理强度与要求冲突',
  model_unavailable:'所选模型不可用',rejected_unknown:'未分类本地拒绝'
}
const computeWarnLabels:Record<string,string>={
  gpu_fallback:'GPU 请求已回落为 CPU',packages_fallback:'白名单软件源已回落为离线'
}
const causes:Record<string,string>={backoff:'短暂退避',retry_after:'按站方要求等待',cooldown:'共享冷却',probe:'等待恢复名额',window:'滚动窗口'}
const scopes:Record<string,string>={request:'本次请求',site:'本站',model:'当前模型'}
const phaseNames:Record<string,string>={tracking:'已记录临时失败',cooldown:'冷却中',recovering:'等待下一次恢复请求',probing:'已有请求尝试恢复'}
const lookup=(map:Record<string,string>,v:unknown)=>typeof v==='string'&&Object.hasOwn(map,v)?map[v]:undefined
const count=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:undefined
const n=(v:unknown)=>count(v)??'—'
const num=(v:unknown)=>count(v)!==undefined?count(v)!.toLocaleString('en-US'):'—'
const pct=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1?(v*100).toFixed(1)+'%':'—'
const fields=(v:unknown):Data=>isRecord(v)?v:{}
const duration=(v:unknown)=>{
  const t=count(v)
  return t===undefined?'—':t>=1000?+(t/1000).toFixed(3)+' 秒':t+' 毫秒'
}
const stamp=(v:unknown)=>{
  const t=count(v)
  return t!==undefined&&t<=8640000000000000?new Date(t).toLocaleString('zh-CN',{hour12:false}):'—'
}
const samples=(extra?:Data)=>Array.isArray(extra?.recent_attempts)?extra.recent_attempts.filter(isRecord).slice(-12):[]
const joined=(...parts:(string|undefined)[])=>parts.filter(Boolean).join(' · ')
const translated=(...parts:(string|undefined)[])=>joined(...parts).split(' · ').map(part=>t(part)).join(' · ')
export function monitorAttempt(item:Data){
  return {
    kind:lookup(kinds,item.kind)??'请求',
    outcome:lookup(categories,item.category)??lookup(outcomes,item.outcome)??'未分类',
    detail:joined('第 '+n(item.attempt)+' 次尝试','等待 '+duration(item.wait_ms),'响应头 '+duration(item.headers_ms),
      '首事件 '+duration(item.first_event_ms),lookup(decisions,item.retry_decision),
      item.retry_after_ms?'建议等待 '+duration(item.retry_after_ms):undefined)
  }
}
function windows(value:unknown) {
  if(!Array.isArray(value))return ''
  return [value.includes('requests')?'请求次数':'',value.includes('tokens')?'Token 用量':''].filter(Boolean).join('和')
}
function waitCause(r:RetryNotice) {
  return r.cause==='window'||r.window?.length?(windows(r.window)||'滚动窗口')+'达到上限':lookup(causes,r.cause)
}
const paused=(d:Detail)=>d.paused===true||d.status==='paused'
export function waiting(d:Detail) {
  return !d.demo&&!d.legacy&&!ended(d.status)&&isRecord(d.retry)&&!paused(d)&&!d.scope_conflict&&
    !d.rebuild&&!d.recovery_files?d.retry:undefined
}
function retryNumber(r:RetryNotice) {
  const attempt=count(r.attempt),index=count(r.retry_index)??(attempt?attempt-1:undefined)
  if(index===undefined)return '等待发送'
  if(!index)return '首次发送前等待'
  const limit=count(r.retry_limit)
  if(r.retry_mode==='continuous'){
    const round=count(r.retry_round)||1
    const progress=index+' / '+(limit||5)
    return locale()==='en'?'Continuous · Round '+round+' · Retry '+progress:'持续重试 · 第 '+round+' 轮 · 重试 '+progress
  }
  return '自动重试 '+index+(limit&&index<=limit?' / '+limit:'')
}
// A legacy reason is free text. Recover only known labels and numeric error
// codes. Never echo the reason or infer eligibility from it.
export function shortFailure(reason:unknown,category?:string) {
  const text=typeof reason==='string'?reason.slice(0,256):''
  if(/执行(?:结果|状态)?(?:不明|未知|需核对)/.test(text))return '执行需核对，请先查看保存的副本和工具记录。'
  if(/成果保存失败/.test(text))return '成果保存失败，请先保留工作区。'
  if(/授权版本已变化/.test(text))return '授权已变化，请核对当前权限。'
  if(/任务已取消或超时/.test(text))return '任务已取消或超时。'
  const code=text.match(/\bHTTP\s+([45]\d\d)\b/i)?.[1]
  if(text.includes('站点要求重定向，未跟随'))return '站点要求重定向，未跟随。请填写最终 API 基础地址。'
  if(text.includes('交互任务需要 /v1/responses 流式接口'))return joined(
    code?'HTTP '+code:undefined,'请核对 API 基础地址和 /v1/responses 流式接口，仅有 Chat Completions 无法运行交互任务。')
  const name=lookup(categories,category)??Object.values(categories).find(v=>text.includes(v))
  if(!name&&/^计费\s+503\b/.test(text))return '计费 503'
  return joined(name,code?'HTTP '+code:undefined)
}
// Activity on older jobs can contain free-form provider messages. Preserve
// the local milestones without passing their raw text to a diagnostic page.
export function milestones(d:Detail) {
  const lines=(d.history??d.activity??[]).slice(-12)
  const known:[RegExp,string][]=[
    [/^(?:用户已确认|已确认|正在启动)/,'已确认启动'],[/^已核对工具回执/,'已核对工具回执'],
    [/^(?:已从检查点|已核对原站|核对检查点)/,'核对同站恢复进度'],[/^已切换同站/,'已切换同站会话'],
    [/^已收到答复/,'已收到答复，等待验收'],[/^已保存中断副本/,'已保存中断副本'],
    [/^已暂停/,'已暂停新请求'],[/^已解除暂停/,'已解除暂停'],[/^已停止等待/,'已停止等待'],
    [/^已校验第/,'已核对响应'],[/^(?:目录请求|模型目录)/,'查询模型目录'],
    [/^(?:请求 |模型请求)/,'发起模型请求'],[/^客户端生成标题/,'生成会话标题'],
    [/^本机检查/,'已执行本机检查'],[/^按要求在原会话/,'按要求在原会话重试']
  ]
  return lines.flatMap(line=>{
    if(typeof line!=='string')return []
    const value=shortFailure(line)||known.find(([pattern])=>pattern.test(line))?.[1]
    return value?[value]:[]
  })
}
const brief=(r:RetryNotice)=>shortFailure(r.reason,r.category)||waitCause(r)||'等待同站恢复'
export function remaining(at:unknown,now=Date.now()) {
  const t=count(at)
  if(t===undefined)return '时间未知'
  if(t<=now)return '正在复查'
  const seconds=Math.ceil((t-now)/1000)
  return (seconds>=3600?Math.floor(seconds/3600)+' 小时 ':'')+
    (seconds>=60?Math.floor(seconds%3600/60)+' 分 ':'')+seconds%60+' 秒后复查'
}
export function waitTime(r:RetryNotice,now=Date.now()) {
  if(r.in_flight)return '已发出，等待回复'
  return r.cause==='probe'?'等待中的请求完成':remaining(r.nextAt,now)
}
export function waited(r:RetryNotice,now=Date.now()) {
  if(r.in_flight)return
  const start=count(r.since)
  return start===undefined||start>now?undefined:Math.floor((now-start)/1000)
}

type Ui=Pick<typeof import('./view.js'),'btn'|'e'|'pairs'|'tab'|'label'|'blank'>
export function gatewayView({btn,e,pairs,tab,label,blank}:Ui) {
  const route=(d:Detail)=>joined(label(d.provider),d.model)
  const stop=(d:Detail,r:RetryNotice)=>d.capabilities?.stop_retry===true?
    btn('stopRetry',r.in_flight?'停止后续重试':'停止本次重试',r.retry_id??''):''
  function alert(d:Detail,r:RetryNotice) {
    const seconds=waited(r)
    const info=seconds!==undefined&&seconds>=30?
      joined('已等 '+seconds+' 秒',lookup(scopes,r.scope),waitCause(r)!==brief(r)?waitCause(r):undefined):''
    const legacy=!r.cause&&!r.category&&!r.window?.length
    const save=legacy?(d.saved===undefined?'保存状态未知':d.saved?'已保存':'尚未保存'):''
    const summary=translated(brief(r),retryNumber(r),waitTime(r),info,save)
    return '<div class="alert">↻ '+e(joined(label(d.provider),summary))+' '+stop(d,r)+tab('recovery')+tab('usage')+'</div>'
  }
  function notice(d:Detail) {
    const r=waiting(d)
    if(r)return e(translated(brief(r),retryNumber(r)))+' · <span'+(r.in_flight?'':' data-wait-time')+'>'+e(t(waitTime(r)))+'</span>'
    if(d.limit?.kind==='quota')return d.limit.scope==='group'?'分组余额不足，请核对站点。':'额度耗尽，请核对站点。'
    if(d.limit?.kind==='rate')return '请求受限，请核对恢复时间。'
    if(d.error||d.transfer_error){
      const short=shortFailure(d.error)
      if(short)return e(short)
      if(d.status==='failed'&&typeof d.error==='string'&&d.error.trim())return e(d.error.trim().slice(0,140))
      return e('任务需要核对，请查看恢复记录。')
    }
    return ''
  }
  function waitCard(d:Detail) {
    const r=waiting(d)
    if(!r)return ''
    const seconds=waited(r)
    const cause=joined(lookup(scopes,r.scope),r.in_flight?undefined:waitCause(r),lookup(kinds,r.kind))
    const saved=d.saved===true?'已保存':d.saved===false?'尚未保存':'保存状态未知'
    const queue=d.backend!=='sdk'&&Array.isArray(d.queue)
    const partial=!!(d.preview_text||d.partial_text)
    const attempt=count(r.attempt)
    const total=attempt&&r.retry_mode==='continuous'?(locale()==='en'?'Attempt '+attempt+' overall':'累计第 '+attempt+' 次请求'):''
    const note=r.in_flight?'停止后续重试不会打断已发出的请求。':'等待期间不会重复派单。'
    return `<section class="check" data-wait-card><h3>${e(translated(brief(r)))}</h3>
      <div>${e(route(d))}</div>
      <p>${e(translated(retryNumber(r),total,cause))}</p>
      <strong${r.in_flight?'':' data-wait-time'}>${e(t(waitTime(r)))}</strong>${seconds===undefined?'':' · <span data-wait-elapsed>'+e(t('已等 '+seconds+' 秒'))+'</span>'}
      <p>${e(translated(saved,partial?'有未完成片段':undefined,note,queue?'可以排队留言。':undefined))}</p>
      <div class="wrap">${stop(d,r)}${d.capabilities?.pause===true?btn('pause','暂停任务'):''}${partial?btn('preview','查看片段'):''}${d.live&&d.backend!=='sdk'?btn('tab','查看终端','terminal'):''}${tab('logs')}</div></section>`
  }
  function recent(d:Detail,extra?:Data) {
    const items=samples(extra).reverse()
    if(!items.length)return ''
    const traces=items.map(item=>{
      const status=count(item.status)
      const code=status&&status>=100&&status<=599?'HTTP '+status:'未收到响应头'
      const why=lookup(categories,item.category)??lookup(outcomes,item.outcome)??'未分类'
      const rejectWhy=lookup(rejectReasons,item.reason_code)
      const decision=lookup(decisions,item.retry_decision)??(item.forbidden===true?'站方禁止重试':undefined)
      const source=item.token_source==='reported'?'站方上报':item.token_source==='estimated'?'本机估算输入':''
      const usage=source?source+' '+num(item.tokens)+' Token':'用量未知'
      const cache=item.token_source==='reported'&&count(item.cached_tokens)!==undefined?'含缓存 '+num(item.cached_tokens):undefined
      const attempt=count(item.attempt)
      const site=typeof item.provider==='string'&&d.auto_destinations?.includes(item.provider)?item.provider:undefined
      const mode=attempt&&attempt>1?'自动重试 '+(attempt-1):site&&item.switched===true?'自动切站':item.resumed===true?'手动重试':''
      return `<div class="traceEntry"><div class="wrap"><time>${stamp(item.at)}</time><strong>${lookup(kinds,item.kind)??'请求'}</strong>
        ${site?'<span>'+e(site)+'</span>':''}
        <span class="status ${item.outcome==='complete'?'live':'warn'}">${code} · ${why}${rejectWhy?' · '+rejectWhy:''}</span></div>
        <div>${joined('尝试 '+n(attempt),mode,decision,usage,cache)}</div>
        <small>之前等待 ${duration(item.wait_ms)} · 响应头 ${duration(item.headers_ms)} ·
          首事件 ${duration(item.first_event_ms)} · 本次耗时 ${duration(item.duration_ms)}
          ${count(item.retry_after_ms)?' · 站方要求等待 '+duration(item.retry_after_ms):''}</small></div>`
    })
    return '<h3>本任务最近的请求</h3><p>按本机时间倒序，含目录和标题。仅展示已结束的尝试。</p>'+traces.join('')
  }
  function shared(extra?:Data) {
    const state=fields(extra?.channel).shared
    if(!isRecord(state))return ''
    if(state.site===null&&state.model===null)return '<p>本站和当前模型均无共享冷却记录。</p>'
    function layer(name:string,value:unknown) {
      if(value===null)return ''
      const v=fields(value)
      const until=v.phase==='cooldown'?count(v.until):undefined
      return `<div class="traceEntry"><strong>${name} · ${lookup(phaseNames,v.phase)??'状态未知'}</strong>
        ${until===undefined?'':' · <span data-recheck="'+until+'">'+remaining(until)+'</span>'}
        <p>${joined(lookup(categories,v.category)??'原因未知','连续临时失败 '+n(v.streak)+' 次','冷却级别 '+n(v.level))}</p></div>`
    }
    return '<h3>共享冷却</h3>'+layer('本站',state.site)+layer('当前模型',state.model)+
      '<small>同一数据目录内的请求共用。时间到后先放行一个请求，恢复时间取决于站点。</small>'
  }
  function rolling(value:unknown) {
    if(!isRecord(value)||value.unavailable)return '<p>本站滚动用量暂时未知，请刷新或核对站点设置。</p>'
    const limit=(used:unknown,max:unknown)=>n(used)+(max===null?' · 未设限':' / '+n(max))
    const filled=windows(value.reasons)
    return '<section><h3>本站滚动用量</h3>'+pairs([
      ['请求 · 最近 '+duration(value.requestWindowMs),limit(value.requests,value.requestLimit)],
      ['Token · 最近 '+duration(value.tokenWindowMs),limit(value.tokens,value.tokenLimit)],
      ['站方上报 / 本机估算',n(value.reported)+' / '+n(value.estimated)],
      ['缓存已含在上报内',n(value.cached)],
      ['未知 / 待结算',n(value.unknown)+' 次 / '+n(value.pending)+' 次']
    ])+(filled?'<p class="alert">'+filled+'已满。预计复查时间 '+stamp(value.nextAt)+'</p>':'')+
      '<small>包括同一数据目录内所有任务和目录查询。估算只含输入，结算时优先采用站方上报。</small></section>'
  }
  function channel(extra?:Data) {
    const c=fields(extra?.channel)
    if(!isRecord(extra?.channel))return ''
    const errorRate=typeof c.error_rate==='number'&&c.error_rate>=0&&c.error_rate<=1?
      +(c.error_rate*100).toFixed(2)+'%':'—'
    return '<details><summary>当前进程的站点统计</summary>'+pairs([
      ['成功 / 失败',n(c.success)+' / '+n(c.errors)],['错误率',errorRate],
      ['尝试 / 重试',n(c.attempts)+' / '+n(c.retries)],['最近失败',lookup(categories,c.last_failure)],
      ['最近成功耗时',duration(c.last_success_ms)],['站方上报剩余请求',n(c.last_requests_remaining)]
    ])+'<p>仅统计当前进程。其他进程的调用量、余额和费用无法从这里推算。</p></details>'
  }
  function usage(d:Detail,extra?:Data,error?:string) {
    const l=fields(extra?.local),u=d.usage
    const old=!isRecord(extra?.tokens)
    const t=fields(extra?.tokens)
    const items=samples(extra)
    const local=(key:string,fallback:unknown)=>n(Object.hasOwn(l,key)?l[key]:fallback)
    const automatic=items.filter(item=>(count(item.attempt)??0)>1).length
    const autoKnown=items.length>0&&items.every(item=>!!count(item.attempt))
    const all=items.length===count(l.attempts)
    const tokens=old?num(u.used):num(t.total)
    const inputCount=count(old?u.input:t.input),cachedCount=count(old?u.cached:t.cached),totalCount=count(old?u.used:t.total)
    const nonCached=count(t.non_cached)??(totalCount!==undefined&&cachedCount!==undefined?Math.max(0,totalCount-cachedCount):undefined)
    const cacheRatio=typeof t.cache_hit_ratio==='number'?t.cache_hit_ratio:(inputCount&&cachedCount!==undefined?cachedCount/inputCount:undefined)
    const statistics=pairs([
      ['用户 / 助手消息',n(l.user_messages)+' / '+n(l.assistant_messages)],
      ['工具调用',local('tool_calls',u.tools)],['累计交互项',local('interactions',d.interactions)],
      ['当前窗口交互项',local('current_window',d.window)],['逻辑轮 / 标题',local('logical_turns',u.turns)+' / '+local('auxiliary_turns',u.titles)],
      ['压缩 / 交接',local('compactions',u.compactions)+' / '+local('handoffs',u.handoffs)]
    ])
    const issue=error?blank('暂时无法读取本次用量，请刷新。'):!extra?blank('正在读取…'):''
    if(d.demo)return '<p>本机演练 · 仅本地规则统计，未调用模型。</p>'+statistics+pairs([['本地统计',n(u.attempts)]])+issue
    const gateway=d.upstream_gateway||extra?.upstream_gateway===true?'<p>仅统计 Relay 与网关之间的请求。底层重试和实际账单以上游网关为准。</p>':''
    const multi=d.auto_destinations?.length?'<p>任务累计包含所有获准站点。滚动窗口和共享冷却只显示当前站点，最近的请求按实际站点标注。</p>':''
    return waitCard(d)+issue+gateway+multi+'<section><h3>本任务 · '+e(route(d))+'</h3>'+pairs([
      ['网络尝试',local('attempts',u.attempts)],['近 60 秒尝试',n(l.attempts_last_60s)],
      ['重试总数（含手动）',local('retries',u.retries)],
      [!all&&items.length?'近 '+items.length+' 次中的自动重试':'自动重试',autoKnown?automatic:'—'],
      ['总 Token',tokens],['非缓存 Token',num(nonCached)],['缓存命中率',pct(cacheRatio)],
      [d.backend==='sdk'?'SDK 剩余 Token':'距 Token 提醒',t.budget===null?'未设置':num(t.remaining_budget)]
    ])+'<small>按本机记录统计。网络尝试包括目录与标题，同一请求重试不增加逻辑轮。</small></section>'+
    (t.budget?'<small>'+(d.backend==='sdk'?'SDK 按站点已报告用量检查，单次响应可能超过剩余额度。':'提醒值不限制执行或费用。')+'</small>':'')+
    shared(extra)+recent(d,extra)+
    '<section><h3>站方上报 · 本任务</h3>'+pairs([
      ['输入 Token',num(old?u.input:t.input)],['输出 Token',num(old?u.output:t.output)],
      ['缓存 Token',num(old?u.cached:t.cached)],['非缓存 Token',num(nonCached)],['缓存命中率',pct(cacheRatio)],
      [d.backend==='sdk'?'SDK Token 限制':'Token 提醒',t.budget===null?'未设置':num(t.budget)],
      ['余额','—'],['分组余额','—'],[locale()==='en'?'Reported charges':'费用 · 已上报小计',
        costLabel(fields(extra?.billing).reported_charges??d.execution_phase?.charges)]
    ])+'<small>'+(locale()==='en'?'A dash means unknown. Input includes cached tokens. Only charges with a reported amount and currency are included. Check the provider invoice for the final cost.':
      '— 表示未知。缓存包含在输入中。只累计站点明确上报金额和币种的费用，实际费用以站点账单为准。')+'</small></section>'+
    '<section><h3>本任务 · 本地统计</h3>'+statistics+
    '<h3>本地计时</h3>'+pairs([['排队时间',duration(l.queue_wait_ms)],['收到响应头',duration(l.first_response_ms)],
      ['首个流式事件',duration(l.first_event_ms)],['完整响应',duration(l.full_response_ms)],
      ['累计等待',duration(l.retry_and_window_wait_ms)],['累计工具耗时',duration(l.tool_duration_ms)],['已计时的工具',n(l.timed_tools)]])+
    '<small>响应计时取最近一次成功的主请求。累计等待只包括已有尝试记录的重试、冷却与窗口等待。</small></section>'+
    (extra?rolling(extra.rolling)+channel(extra):'')
  }
  function diagnostics(d:Detail,extra?:Data,error?:string) {
    if(error)return blank('暂时无法读取诊断，请刷新。')
    if(!extra)return blank('正在读取…')
    if(d.demo)return '<p>本机演练，无站点请求。</p>'
    const b=fields(extra.provider_budget),g=fields(extra.resources),metrics=fields(g.observed)
    const percent=typeof metrics.cpuPercent==='number'&&Number.isFinite(metrics.cpuPercent)&&metrics.cpuPercent>=0?
      +metrics.cpuPercent.toFixed(2)+'%':'—'
    const memory=(v:unknown)=>count(v)===undefined?'—':+(Number(v)/1048576).toFixed(1)+' MiB'
    const warnings=Array.isArray(extra.compute_warnings)?extra.compute_warnings:d.compute_warnings
    const warnHtml=Array.isArray(warnings)&&warnings.length?'<section class="check"><h3>算力与隔离降级告警</h3>'+
      warnings.map((w:any)=>'<p class="alert">! '+e(t(lookup(computeWarnLabels,w.code)??String(w.code)))+' · '+e(t('原因'))+'：'+e(String(w.reason??t('未知')))+'</p>').join('')+'</section>':''
    const stuckHtml=d.stuck?'<section class="check"><h3>卡死检测记录</h3><p class="alert" data-user-content>! '+e(d.stuck.hint)+'</p>'+
      pairs([['模式',d.stuck.pattern],['工具',d.stuck.tool],['连续次数',d.stuck.count],['级别',t(d.stuck.level==='pause'?'软暂停':'换路提示')]])+'</section>':''
    return stuckHtml+warnHtml+shared(extra)+recent(d,extra)+channel(extra)+
      '<details><summary>本机调度诊断</summary>'+pairs([
        ['站点可用名额',n(extra.provider_slots)],['站点总额 / 外部预留',n(b.ceiling)+' / '+n(b.external)],
        ['插件可用上限',n(b.limit)],['排队时间',duration(extra.queue_wait_ms)],['全局占用 / 可用',n(g.occupied)+' / '+n(g.free)],
        ['进程 CPU',percent],['进程内存',memory(metrics.rssBytes)],['磁盘可用',memory(metrics.diskFreeBytes)]
      ])+(d.status==='queued'?btn('schedule','查看等待原因'):'')+'</details>'
  }
  return {alert,notice,waitCard,usage,diagnostics}
}
