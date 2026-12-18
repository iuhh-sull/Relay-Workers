import {action,post,draft,queue,direct,restorable,afterReply,upgradeOnSend,isRecord,ended,type Data,type Detail,type Lease} from './protocol.js'
import {readConfig} from './config-snapshot.js'
export function writeParams(d:Detail,fields:Data={},operation:string=crypto.randomUUID()) {
  if (!Number.isSafeInteger(d.event)) throw Error('缺少事件版本，请刷新详情')
  return {...fields,job_id:d.job_id,expected_version:d.event,operation_id:operation}
}
export function queueChange(d:Detail,op:string,id:string,message?:string) {
  const ids=d.queue?.map(m=>m.id)??[]
  const index=ids.indexOf(id)
  if(d.queue?.[index]?.delivery_state || ((op==='up'||op==='down') && d.queue?.some(m=>m.delivery_state))) throw Error('投递结果待核对')
  if(index<0) throw Error('消息不在当前队列中')
  if(op==='up' || op==='down') {
    const next=index+(op==='up'?-1:1)
    if(next<0 || next>=ids.length) throw Error('无法继续移动')
    ;[ids[index],ids[next]]=[ids[next],ids[index]]
    return writeParams(d,{op:'reorder',ids})
  }
  if(op==='edit' && !message?.trim()) throw Error('消息不能为空')
  return writeParams(d,{op,message_id:id,message})
}
export function canSend(d:Detail) {
  return !d.legacy && d.backend!=='sdk' && (direct(d)||restorable(d)||canContinue(d)||
    d.status==='interrupted'&&!!d.project||
    (!ended(d.status) && d.status!=='awaiting_confirmation' && Array.isArray(d.queue)))
}
export const canContinue=(d:Detail)=>d.status==='completed'&&d.can_reopen===true&&!d.live&&!d.paused&&
  !d.legacy&&!d.scope_conflict&&!queue(d).length
export type Receipt={
  job_id:string; operation_id:string; message_id:string; version:number
  state:'queued'|'claimed'|'accepted'|'uncertain'|'rejected'|'removed'
  queued:boolean; delivered:boolean; delivery_id?:string
}
// A matching message body is never proof of delivery, even for an identical retry.
export function checkReceipt(result:Data,job:string,operation:string,messageId?:string) {
  const {job_id,operation_id,message_id,state,version,queued,delivered}=result
  if(job_id!==job || operation_id!==operation || typeof message_id!=='string' || !message_id ||
    (messageId && message_id!==messageId) || (result.messageId!==undefined && result.messageId!==message_id) ||
    !Number.isSafeInteger(version) || Number(version)<0 ||
    !['queued','claimed','accepted','rejected','uncertain','removed'].includes(String(state)) ||
    typeof queued!=='boolean' || delivered!==(state==='accepted') ||
    (state!=='rejected' && queued!==(state!=='accepted' && state!=='removed')))
    throw Error('未收到匹配的消息回执，请先核对队列')
  return result as Receipt
}
export async function lookupReceipt(job:string,operation:string,messageId?:string) {
  const result=await action('local_message_receipt',{job_id:job,operation_id:operation})
  if(result.job_id===job&&result.operation_id===operation&&result.state==='unknown')return
  return checkReceipt(result,job,operation,messageId)
}
export async function sendMessage(d:Detail,text:string,lease?:Lease,messageId?:string,operation:string=crypto.randomUUID(),schedule=false,steer=false) {
  if(!text.trim() || text.length>8000 || !canSend(d)) throw Error('无法发送，请检查状态或消息内容')
  if(upgradeOnSend(d)&&!messageId&&!schedule&&!steer){
    const result=await post('draft',{id:d.job_id,text,expected_version:d.event,operation_id:operation,upgrade:true})
    return checkReceipt(result,d.job_id,operation)
  }
  if(canContinue(d)&&!messageId&&!schedule&&!steer){
    const resumed=await action('local_reopen',writeParams(d,{revision:d.revision}))
    if(resumed.ok!==true||resumed.job_id!==d.job_id)throw Error('请刷新任务状态')
    // Any intervening change invalidates the send. The server checks the
    // exact reopened cursor, and can never deliver a different queue head.
    const result=await post('draft',{id:d.job_id,text,expected_version:d.event+1,operation_id:operation})
    return checkReceipt(result,d.job_id,operation)
  }
  if(d.status==='interrupted'&&!d.live&&d.project&&!messageId&&!schedule&&!steer){
    const result=await action('local_continue',{job_id:d.job_id,message:text,operation_id:operation,wait_ms:30000})
    if(result.action==='review'||!result.message_id)throw Error(String(result.reason??'正在核对恢复状态，请稍后查看任务'))
    return checkReceipt(result,d.job_id,operation)
  }
  if(messageId && (!(direct(d)||restorable(d)) || queue(d)[0]?.id!==messageId)) throw Error('当前不能发送这条排队消息')
  if((schedule||steer)&&(!afterReply(d,text,lease)||messageId||steer&&!d.can_steer_live))throw Error('请核对当前终端，或只将消息加入队列')
  if(steer || schedule || messageId || ((direct(d)||restorable(d)) && !queue(d).length)) {
    const params=steer||schedule?{id:d.job_id,text,expected_version:d.event,revision:d.revision,
      session:d.generation??0,reply:d.reply??0,...(steer?{steer_now:true}:{after_reply:true})}:draft(d,text,lease,messageId)
    const response=await post('draft',{...params,operation_id:operation})
    if(response.ok!==true)throw Error('缺少投递回执，请核对后再操作')
    return checkReceipt(response,d.job_id,operation,messageId)
  }
  const result=await action('worker_enqueue',writeParams(d,{message:text},operation))
  return checkReceipt(result,d.job_id,operation)
}
export function readView(d:Detail,tab:string) {
  const params={job_id:d.job_id}, assistant={assistant_id:d.assistant_id??'default'}
  switch(tab) {
    case 'changes':return action('worker_review',params)
    case 'tests':return action('worker_verify',params)
    case 'usage':return action('worker_usage',params)
    case 'config':return readConfig(d)
    case 'extensions':return action('local_extensions',{...assistant,op:'list'})
    case 'permissions':return action('local_permissions',{...assistant,op:'list'})
    default:return action('worker_diagnostics',params)
  }
}
export function values(text:string) {
  const parsed:unknown=JSON.parse(text)
  if(!isRecord(parsed)) throw Error('请使用 JSON 对象')
  return parsed
}

export function continuityOptions(threshold:string,token_ratio:string,provider_reserve:string){
  const values:Record<string,number>={}
  for(const [key,raw,min,max] of [
    ['threshold',threshold,20,10000],['token_ratio',token_ratio,.1,.95],['provider_reserve',provider_reserve,1,50]
  ] as const){
    if(!raw)continue
    const n=Number(raw)
    if(!Number.isFinite(n)||n<min||n>max||key!=='token_ratio'&&!Number.isInteger(n))throw Error('请核对接续参数范围')
    values[key]=n
  }
  return Object.keys(values).length?values:undefined
}
