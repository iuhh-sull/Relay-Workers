import {checkReceipt,lookupReceipt,type Receipt} from './actions.js'
import {validId,type Detail} from './protocol.js'

export type Draft={text:string,operation?:string}
export type Submission={
  job:string, operation:string, messageId?:string, submitted?:Draft, receipt?:Receipt,
  busy?:boolean, checking?:boolean, problem?:string
}

const latest=new Map<string,Submission>()
const storageKey=(job:string)=>'relay.receipt.'+location.pathname+job

// Keep only opaque IDs across a same-tab reload. Never save message contents,
// terminal control or a runnable request in browser storage.
export function latestSubmission(job:string) {
  if(!latest.has(job)) {
    try {
      const operation=sessionStorage.getItem(storageKey(job))
      if(operation&&validId(operation))latest.set(job,{job,operation})
    } catch {/* In-memory recovery still works if storage is unavailable. */}
  }
  return latest.get(job)
}

export function beginSubmission(job:string,submitted?:Draft,messageId?:string):Submission {
  const last=latestSubmission(job)
  if(last?.busy)throw Error('这条消息还在提交，请稍候')
  const retry=last&&!last.receipt&&messageId&&messageId===last.messageId
  const operation=retry?last.operation:submitted?.operation??crypto.randomUUID()
  if(submitted)submitted.operation=operation
  const record={job,operation,submitted,messageId,busy:true}
  latest.set(job,record)
  try {sessionStorage.setItem(storageKey(job),operation)} catch {/* Private browsing. */}
  return record
}

export function bindReceipt(record:Submission,result:Receipt) {
  if(latest.get(record.job)!==record)return false
  checkReceipt(result,record.job,record.operation,record.messageId)
  const prior=record.receipt
  if(prior&&(result.version<prior.version||
    result.state!==prior.state&&(result.version===prior.version||['accepted','removed'].includes(prior.state))))return false
  record.messageId=result.message_id
  record.receipt=result
  record.problem=undefined
  return true
}

// A reconnect can only read status. Retries always require an explicit action.
export async function reconcileReceipt(record:Submission) {
  if(record.checking)return false
  record.checking=true
  try {
    const result=await lookupReceipt(record.job,record.operation,record.messageId)
    return result?bindReceipt(record,result):false
  } finally {record.checking=false}
}

export function shouldCheck(record:Submission,d:Detail) {
  if(record.busy||record.checking||record.job!==d.job_id)return false
  const r=record.receipt
  return !r || (r.version<d.event && r.queued)
}

export function receiptStatus(record:Submission) {
  const r=record.receipt
  if(record.busy&&!r)return '正在提交…'
  if(!r)return record.problem?'未确认提交结果，草稿已保留':'等待核对上次提交'
  switch(r.state) {
    case 'accepted':return '已送达'
    case 'queued':return '已排队，尚未投递'
    case 'claimed':return '投递中，等待客户端回执'
    case 'uncertain':return '结果待核对，请勿重发'
    case 'rejected':return r.queued?'未送达，消息留在队列中':'本次投递未送达'
    case 'removed':return '消息已撤回'
  }
}
