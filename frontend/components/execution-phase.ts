import type {ExecutionPhase,Phase} from '../../shared/execution-phase.js'
import {locale} from './i18n.js'
import {escapeHTML as e} from './readable.js'
import type {Detail} from './protocol.js'
import {resourceBar} from './task-resources.js'

const tr=(zh:string,en:string)=>locale()==='zh'?zh:en
const names:Record<Phase,[string,string]>={
 starting:['正在启动终端','Starting the terminal'],
 preparing:['正在准备工作区','Preparing workspace'],
 waking:['消息已排队，等待唤醒终端','Message queued, waiting for the terminal to wake'],
 queued:['排队中，等待可用席位','Queued, waiting for capacity'],
 approval:['等待授权','Waiting for approval'],
 input:['等待你的输入','Waiting for your input'],
 network:['等待站点响应','Waiting for a response'],
 retry:['等待站点恢复或解除限流','Waiting for retry or rate limit'],
 stream:['正在接收站点事件','Receiving events'],
 thinking:['模型推理中','Model reasoning'],
 responding:['正在生成答复','Generating a reply'],
 remote_tool:['站点正在搜索','Searching the web'],
 tools:['正在执行工具','Running tools'],
 receipts:['等待工具或子代理回执','Waiting for tools or subagents'],
 handoff:['正在切换会话','Switching sessions'],
 collecting:['正在回收成果并核对写回','Collecting results and checking writeback'],
 waiting:['执行中，等待下一步','Running, waiting for the next step'],
 offline:['终端已离线','Terminal disconnected']
}
function retryLabel(v:ExecutionPhase){
 const scope=v.retry_scope==='site'?tr('站点','Site'):v.retry_scope==='model'?tr('模型','Model'):
  v.retry_scope==='request'?tr('本次请求','Request'):''
 const cause=v.retry_cause==='backoff'?tr('退避后自动重试','Automatic retry after backoff'):
  v.retry_cause==='retry_after'?tr('等待服务端指定的重试时间','Waiting for the server’s retry time'):
  v.retry_cause==='cooldown'?tr('冷却后自动重试','Automatic retry after cooldown'):
  v.retry_cause==='probe'?tr('等待恢复探测结果','Waiting for the recovery probe'):
  v.retry_cause==='window'?tr('等待限流窗口释放','Waiting for the rate limit window to reset'):''
 return [scope,cause||tr(...names.retry)].filter(Boolean).join(' · ')
}
export function costLabel(charges:unknown){
 const values=Array.isArray(charges)?charges.flatMap(v=>{
  if(typeof v?.currency!=='string'||!/^([A-Z]{3})$/.test(v.currency)||
   !Number.isFinite(v?.amount)||v.amount<0||!Number.isSafeInteger(v.receipts)||v.receipts<1)return []
  const amount=v.amount>0&&v.amount<1e-8?'<0.00000001':v.amount.toLocaleString('en-US',{maximumFractionDigits:8})
  return [v.currency+' '+amount+' ('+tr(v.receipts+' 笔',v.receipts+(v.receipts===1?' receipt':' receipts'))+')']
 }):[]
 return values.join(' · ')||tr('站点未上报','Not reported')
}
const fmt=(n?:number)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0?n.toLocaleString('en-US'):'—'
function tokens(title:string,used?:number,limit?:number){
 return resourceBar(title,fmt(used)+(limit?' / '+fmt(limit):''),used,limit)
}

export function executionPhase(d:Detail):string{
 const v=d.execution_phase
 if(!v||d.demo||d.legacy)return ''
 const active=d.status!=='cancelled'&&!d.paused&&d.status!=='paused'
 const kind=active&&d.command_review?.pending?'approval':active&&v.kind
 const label=kind==='retry'?retryLabel(v):kind&&Object.hasOwn(names,kind)?tr(...names[kind]):''
 const stamp=v.signal_at&&label?new Date(v.signal_at).toLocaleTimeString(locale()==='zh'?'zh-CN':'en-US',{hour12:false}):''
 const next=kind==='retry'&&v.retry_cause!=='probe'&&v.next_retry_at?new Date(v.next_retry_at).toLocaleTimeString(locale()==='zh'?'zh-CN':'en-US',{hour12:false}):''
 const state=label?'<div class="rwPhaseState"><strong role="status">'+e(label)+'</strong>'+
   (next?'<small>'+tr('下次重试 ','Next retry ')+e(next)+'</small>':'')+
   (stamp?'<small>'+tr('上次信号 ','Last signal ')+e(stamp)+'</small>':'')+'</div>':''
 const stale=active&&v.unresponsive?'<p class="alert">'+tr('终端轮询超时，可能停滞。请核对终端和日志。',
   'Terminal poll timed out. Check the terminal and logs for a possible stall.')+'</p>':''
 if(d.status==='awaiting_confirmation'||d.status==='queued'&&!v.total_tokens)return state
 const effort=d.usage.effort??d.usage.sent_effort
 const cacheRate=typeof v.cache_hit_ratio==='number'&&Number.isFinite(v.cache_hit_ratio)
   ?(v.cache_hit_ratio*100).toFixed(1)+'%':undefined
 return '<div class="rwPhase">'+state+stale+
   '<small data-user-content>'+e([d.model,effort].filter(Boolean).join(' · '))+'</small>'+
   tokens(tr('最近一次主请求的上下文','Last main request context'),v.context_tokens,v.context_limit)+
   tokens(tr('累计 Token','Total tokens'),v.total_tokens,d.task_scope?.token_budget)+
   (v.non_cached_tokens!==undefined?resourceBar(tr('非缓存 Token','Non-cached tokens'),
     fmt(v.non_cached_tokens)+(cacheRate?' · '+tr('缓存命中 ','Cache ')+cacheRate:'')):'')+
   '<small>'+tr('费用 · 已上报小计','Reported charges')+'</small><strong>'+e(costLabel(v.charges))+'</strong></div>'
}
