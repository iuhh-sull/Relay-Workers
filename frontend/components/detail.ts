import {post,validateDetail,isRecord,type Detail,type Data} from './protocol.js'

export function mergeDetail(id:string,response:Data,base?:Detail){
 if(response.view!=='live')return validateDetail(response as Detail,id)
 if(!base?.live_key||response.live_key!==base.live_key||id!==base.job_id||response.job_id!==id||
    response.status!=='running'||base.status!=='running'||!isRecord(response.fields)||
    !Number.isSafeInteger(response.event)||Number(response.event)<base.event)throw Error('详情与当前任务不匹配')
 const fields=Object.fromEntries(Object.entries(response.fields).map(([k,v])=>[k,v===null?undefined:v]))
 const next=validateDetail({...base,...fields},id)
 if(next.event!==response.event||next.revision!==base.revision||next.live_key!==base.live_key)
  throw Error('详情与当前任务不匹配')
 return next
}

// Serialize all detail readers, including comparison and confirmation dialogs.
// A stale navigation can abort its own read without losing an unrelated one.
let tail:Promise<void>=Promise.resolve()
const pending=new Map<string,{request:Promise<Detail>,signal?:AbortSignal}>()
export function readDetail(id:string,base?:Detail,signal?:AbortSignal){
 const live=base?.job_id===id&&base.status==='running'&&base.live_key
 const body=live?{id,view:'live',live_key:live,event:base.event}:{id}
 const key=JSON.stringify(body)
 const prior=pending.get(key)
 if(prior&&prior.signal===signal&&!signal?.aborted)return prior.request
 const request=tail.then(async()=>{
  signal?.throwIfAborted()
  return mergeDetail(id,await post('detail',body,undefined,signal),base)
 })
 pending.set(key,{request,signal})
 const finish=()=>{if(pending.get(key)?.request===request)pending.delete(key)}
 tail=request.then(finish,finish)
 return request
}
