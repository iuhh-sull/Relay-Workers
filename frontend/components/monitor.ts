import {action,isRecord,type Data} from './protocol.js'
import {btn,e,label,pairs} from './view.js'
import {t} from './i18n.js'
import {monitorAttempt} from './gateway-view.js'

type Dialog=(title:string,html:string,button?:string,submit?:(v:Record<string,string>)=>Promise<void>)=>void
const call=(op:string,args:Data={})=>action('local_monitor',{op,...args})
const entries=(rows:unknown):Data[]=>Array.isArray(rows)?rows.filter(isRecord):[]
const stamp=(at:unknown)=>at?new Date(Number(at)).toLocaleString('zh-CN',{hour12:false}):'—'
const span=(ms:unknown)=>{
  const seconds=Math.floor(Number(ms)/1000)
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':')
}
const targets:Record<string,string>={node:'Node.js',python:'Python'}
const marks:Record<string,string>={'502':'502','503':'503',stream:'断流',restored:'已恢复'}
const issue=(item:Data)=>item.outcome!=='complete'
const checked=(v:unknown)=>v===true?' checked':''

function records(data:Data){
  const rows=entries(data.rows),counts=entries(data.counts)
  const names=isRecord(data.names)?data.names:{}
  const site=(item:Data)=>label(String(names[String(item.site)]??item.site))
  const gateway=counts.filter(item=>item.source==='gateway')
  const sum=(k:string)=>gateway.reduce((n,item)=>n+Number(item[k]),0)
  const stats=[['请求尝试','total'],['HTTP 502','bad_gateway'],['HTTP 503','unavailable'],['断流','streams'],['重试成功','recovered']]
  const pulse=isRecord(data.pulse)?data.pulse:{}
  const row=(item:Data)=>{
    const attempt=monitorAttempt(item)
    const title=item.source==='gateway'?site(item)+' · '+attempt.kind:item.source==='manual'?'手动标记':
      item.source==='local'?'本机心跳':'公网对照 · '+targets[String(item.kind)]
    const outcome=item.source==='gateway'?attempt.outcome:item.source==='manual'?marks[String(item.kind)]:
      item.source==='local'?'间隔超过 20 秒':item.outcome==='complete'?'成功':item.outcome==='timeout'?'超时':'失败'
    const code=item.status?'HTTP '+item.status+' · ':''
    return `<div class="traceEntry"><div class="wrap"><time>${e(stamp(item.at))}</time>
      <strong>${e(title)}</strong><span class="${issue(item)?'issue':''}">${e(code+outcome)}</span>
      ${item.source==='manual'?'':e(item.duration_ms)+' 毫秒'}</div>
      ${item.source==='gateway'?'<small>'+e(attempt.detail)+' · 请求 '+e(item.request)+'</small>':''}</div>`
  }
  return `<div class="summary monitorStats">${stats.map(([title,k])=>`<div>${title}<strong>${sum(k)}</strong></div>`).join('')}</div>
    ${gateway.map(v=>`<p><strong>${e(site(v))}</strong> · 成功 ${e(v.succeeded)} / ${e(v.total)} · 502 有 ${e(v.bad_gateway)} 次 · 503 有 ${e(v.unavailable)} 次 · 断流 ${e(v.streams)} 次</p>`).join('')}
    ${counts.filter(v=>v.source==='control').map(v=>`<p>${e(targets[String(v.target)])} 对照 · 成功 ${e(v.succeeded)} / ${e(v.total)}</p>`).join('')}
    ${pulse.beats?'<details><summary>累计观察 '+span(pulse.observed_ms)+' · 最长连续心跳 '+span(pulse.longest_ms)+'</summary>'+pairs([
      ['最近心跳',stamp(pulse.pulse)],['本段时长',span(pulse.run_ms)],
      ['累计心跳',pulse.beats],['进程内存 / 峰值',pulse.rss+' / '+pulse.peak+' MiB'],
      ['心跳间隔超过 20 秒',counts.find(v=>v.source==='local')?.total??0]
    ])+'<small>内存取自当次写入心跳的 Relay 进程。休眠也会使心跳中断。</small></details>':''}
    ${Number(data.missed)?'<p class="alert">本次工作台有 '+e(data.missed)+' 次采样未完成，记录可能不全。</p>':''}
    <div class="monitorLog">${rows.length?'<h3>最近记录 · 本机时间</h3>'+rows.map(row).join(''):
      '<p>暂无记录。开启后，已结束的请求尝试会出现在这里。</p>'}</div>`
}

function show(dialog:Dialog,data:Data,notice=''){
  const c=data.config
  if(!isRecord(c)||!Number.isSafeInteger(c.revision))throw Error('请重新读取监测设置')
  const buttons=btn('monitor','刷新记录')+btn('monitorExport','导出 JSON')+
    (data.total||isRecord(data.pulse)&&data.pulse.beats?btn('monitorClear','清空记录',String(c.revision),'danger'):'')
  const mark=c.enabled?'<details><summary>手动标记其他窗口的故障</summary><p>只记当前时间和类型，不计入请求统计。</p><div class="wrap">'+
    Object.entries(marks).map(([k,v])=>btn('monitor',v,k)).join('')+'</div></details>':''
  dialog('连接监测',`<section id="monitorSettings">
    <div class="row"><strong role="status">${e(notice)}${c.enabled?'监测已开启':'监测已关闭'}</strong>${btn('settings','返回设置')}</div>
    <label><input type="checkbox" name="enabled"${checked(c.enabled)}>每次使用 Relay 时自动监测</label>
    <small>仅在本机记录请求状态、耗时和心跳。无需额外调用模型，不保存对话、文件、网址或密钥。</small>
    <label><input type="checkbox" name="public_checks"${checked(c.public_checks)}>同时进行公网对照</label>
    <small>勾选后会定时访问 nodejs.org 和 www.python.org 的 robots.txt。仅供对照，无法单凭结果确定故障来源。</small>
    <details><summary>采样与保留 · ${e(c.days)} 天，最多 ${e(c.max_events)} 条</summary>
      <div class="grid">
       <label>保留天数（1–30）<input name="days" type="number" min="1" max="30" required value="${e(c.days)}"></label>
       <label>条数上限（100–50,000）<input name="max_events" type="number" min="100" max="50000" required value="${e(c.max_events)}"></label>
       <label>公网对照间隔（30–3,600 秒）<input name="interval_seconds" type="number" min="30" max="3600" required value="${e(c.interval_seconds)}"></label>
      </div><small>缩短保留时间或降低上限，保存时会移除超出的记录。关闭后停止采集，历史可单独清空。</small>
    </details></section>
    <div id="monitorActions"><div class="wrap">${buttons}</div>${mark}</div>
    <small>共 ${e(data.total)} 条，显示最近 40 条，导出最近 2,000 条和全部保留记录的汇总。导出用代号替代站点名。</small>
    ${records(data)}`,'保存监测设置',async v=>{
      const options={enabled:!!v.enabled,public_checks:!!v.enabled&&!!v.public_checks,interval_seconds:Number(v.interval_seconds),
        days:Number(v.days),max_events:Number(v.max_events)}
      show(dialog,await call('save',{expected_version:c.revision,options}),'已保存 · ')
    })
  const form=document.getElementById('monitorSettings')!
  const enabled=form.querySelector<HTMLInputElement>('[name=enabled]')!
  const controls=form.querySelector<HTMLInputElement>('[name=public_checks]')!
  controls.disabled=!enabled.checked
  form.oninput=()=>{
    controls.disabled=!enabled.checked
    if(!enabled.checked)controls.checked=false
    form.querySelector('[role=status]')!.textContent=t('修改尚未保存')
    document.querySelectorAll<HTMLButtonElement>('#monitorActions button').forEach(b=>b.disabled=true)
  }
}
export async function monitorDialog(dialog:Dialog,kind:string){
  show(dialog,kind?await call('mark',{kind}):await call('get'),kind?'已标记 · ':'')
}
export function clearMonitor(dialog:Dialog,expected_version:number){
  dialog('清空连接监测记录','<p>将清空本机所有站点的监测记录和心跳统计。监测开关、任务和用量不会改变。此操作无法撤销。</p>'+
    btn('monitor','返回监测'),'确认清空',async()=>{
      show(dialog,await call('clear',{expected_version}),'已清空 · ')
    })
}
export async function exportMonitor(){
  const report=await call('export')
  const link=document.createElement('a')
  link.href=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}))
  link.download='Relay-monitor-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json'
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}
