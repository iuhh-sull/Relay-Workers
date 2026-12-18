import {locale} from './i18n.js'
import {escapeHTML as e} from './readable.js'
import type {Detail} from './protocol.js'

type Thread=NonNullable<Detail['agents']>['threads'][number]
const tr=(zh:string,en:string)=>locale()==='en'?en:zh
const count=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0?n:0
const fmt=(n:unknown)=>count(n).toLocaleString('en-US')
const usage=(turns:unknown,tokens:unknown)=>[
 tr(fmt(turns)+' 轮',fmt(turns)+(turns===1?' turn':' turns')),(tokens===undefined?'—':fmt(tokens))+' tokens'
].join(' · ')

function phase(status:string,paused:boolean){
 if(paused&&(status==='running'||status==='queued'))return tr('已暂停','Paused')
 switch(status){
  case 'running':return tr('进行中','Running')
  case 'queued':return tr('排队中','Queued')
  case 'answered':case 'completed':case 'done':return tr('已完成','Done')
  case 'failed':return tr('失败','Failed')
  case 'interrupted':return tr('已中断','Interrupted')
  case 'cancelled':case 'closed':return tr('已停止','Stopped')
  case 'sleeping':return tr('已休眠','Sleeping')
  case 'paused':return tr('已暂停','Paused')
  default:return tr('待开始','Pending')
 }
}

export function agentTree(d:Detail):string{
 const report=d.agents
 if(!report?.threads.length)return ''
 const rows=report.threads
 const limits=(d.applied_compute??d.compute)?.agents
 const paused=!!d.paused||d.status==='paused'
 const done=rows.filter(row=>row.status==='done').length
 const failed=rows.filter(row=>row.status==='failed').length
 const active=fmt(report.active)+(limits?'/'+fmt(limits.concurrency):'')
 const stats=[
  tr('并发请求 '+active,'Requests '+active),
  report.queued?tr('排队 '+fmt(report.queued),'Queued '+fmt(report.queued)):'',
  tr('峰值 '+fmt(report.peak),'Peak '+fmt(report.peak))
 ].filter(Boolean).join(' · ')
 const members=new Map<string,Thread[]>()
 for(const row of rows){
  const parent=row.name.slice(0,row.name.lastIndexOf('/'))
  const children=members.get(parent)??[]
  children.push(row)
  members.set(parent,children)
 }
 function branch(parent:string):string{
  const children=members.get(parent)
  if(!children)return ''
  return '<ul>'+children.map(row=>{
   const name=row.name.slice(parent.length+1)
   const detail=usage(row.turns,row.reported||row.used?row.used:undefined)
   const badge=row.status==='running'&&!paused?'working':row.status==='failed'?'failed':''
   return `<li><div class="agentLine"><code data-user-content title="${e(row.name)}" tabindex="0">${e(name)}</code>
    <span class="agentState ${badge}">${phase(row.status,paused)}</span></div>
    <small>${detail}</small>${branch(row.name)}</li>`
  }).join('')+'</ul>'
 }
 const progress=done+'/'+rows.length
 const state=tr('已完成 '+progress,progress+' done')+(failed?tr(' · 失败 '+failed,' · '+failed+' failed'):'')
 return `<details class="agentTree" open>
  <summary>${tr('子代理','Subagents')}<small>${state}</small></summary>
  <small class="agentCounts">${stats}</small>
  <div class="agentLine"><strong>${tr('主任务','Main task')}</strong><span class="agentState">${phase(d.status,paused)}</span></div>
  <small>${tr('合计','Total')} ${usage(d.usage?.turns,d.execution_phase?.total_tokens??(d.usage?.used||undefined))}</small>
  ${branch('/root')}
 </details>`
}
