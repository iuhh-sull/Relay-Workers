import type {AgentReport,Applied,Compute,ComputeInput,ResourceSample} from '../../shared/compute.js'
import type {GatewayFlags} from '../../shared/gateway.js'
import type {CopyReview} from '../../shared/copy-review.js'
import {confirmCopy,reviewedUpload} from './copy-review.js'
export type Data = Record<string, unknown>
export type Provider = GatewayFlags & {effective_continuity?:Data;id:string; model:string; efforts?:string[]; host?:string; paused?:boolean; models?:string[]}
export type Bucket='main'|'archive'|'trash'
export type Job = {
  id:string; title:string; status:string; role:string; provider:string; model:string
  event?:number; bucket?:Bucket; record_version?:number
  awaiting_input?:boolean; paused?:boolean; stuck?:boolean; updated:string|number; project?:string; assistant_id?:string; effort?:string; demo?:boolean
  tokens?:number; non_cached?:number; cache_hit_ratio?:number; changed?:number
}
export type StorageSummary={folder:string;fallback?:'occupied'|'space'|'unavailable'}
export type WorkspaceAccess='read'|'write'|'exec'
export type WorkspaceMode='auto'|'commands'|'confirm'
type ProjectCapacity=import("../../shared/project-capacity.js").ProjectCapacity
export type WorkspaceSummary={persistent_default?:boolean,compute?:ComputeInput,lock_manifest?:boolean,capacity?:ProjectCapacity,include_skills?:boolean,trust_instructions?:boolean,public_search?:boolean,files_only?:boolean,bundle:string,assistant_id:string,provider:string,access:WorkspaceAccess,mode:WorkspaceMode,version:number,count:number,bytes:number}
type CopyFinding={file:string,reason:string,line?:number,column?:number}
export type CopyReport={warnings:CopyFinding[],restricted:CopyFinding[],warning_count:number,restricted_count:number}
export type ProjectProposal={compute?:ComputeInput,ignore?:string,include?:string,lock_manifest?:boolean,capacity?:ProjectCapacity,public_search?:boolean,selected_files?:{file:string}[],folder:string,bundle?:string,access:WorkspaceAccess,mode:WorkspaceMode}
export type Page = {finite_token_pool?:boolean;compute_defaults?:ComputeInput;storage?:StorageSummary;workspaces?:WorkspaceSummary[];profile_issue?:string; jobs:Job[]; roles:string[]; providers:Provider[]; total?:number; hasMore?:boolean; demo?:boolean
  bucket?:Bucket; history_version?:number; reset_history?:boolean; moves?:{id:string;bucket:Bucket|'purged';version:number}[]
  cleanup?:{id:string;version:number}[]}
export type Message = {id:string; message:string; delivery_state?:'claimed'|'uncertain'; delivery_id?:string;upgrading?:boolean}
export type Exclusions={restricted:number;limits:number;unreadable:number}
export type WorkspaceSync={
  revisit?:boolean
  available:boolean; state?:'queued'|'applying'|'done'|'failed'; added?:number; refreshed?:number
  review_required?:number; missing?:string[]; missing_count?:number; unknown?:number; unsent?:number
  conflicts?:string[]; skipped?:number; warnings?:number; message?:string; operation?:string
}
// Older workbenches supplied only the next attempt, time and a reason.
export type RetryNotice={
  attempt:number;nextAt:number;reason?:string;window?:string[]
  since?:number;kind?:string;category?:string
  cause?:'backoff'|'retry_after'|'cooldown'|'probe'|'window'
  scope?:'request'|'site'|'model';retry_index?:number;retry_limit?:number
  retry_mode?:'continuous'|'limited';retry_round?:number;in_flight?:boolean;retry_id?:string
}
export type Detail = Omit<Job,'id'|'title'> & GatewayFlags & {
  changes?:import('../../shared/change-preview.js').ChangePreview
  execution_phase?:import('../../shared/execution-phase.js').ExecutionPhase
  stuck?:{level:'nudge'|'pause',pattern:string,count:number,tool:string,hint:string,at?:number}
  compute_warnings?:{code:'gpu_fallback'|'packages_fallback',requested:true,applied:false,reason:string}[]
  rejected_reason?:string
  compute?:Compute;applied_compute?:Applied;resources?:ResourceSample;agents?:AgentReport
  oom?:{at:number,memory_gib?:number,attempted:boolean,checkpoint?:number}
  collection?:import('./collection.js').CollectionSummary
  recovery?:{mode:'manual'|'safe'|'autonomous',saved:boolean,pending:number,uncertain:boolean,messages:number,can_recover:boolean,can_owner_resume?:boolean,blocked?:string,previous_error?:string,attempts:number,next_at?:number}
  persistent?:{state:string,advances:number,stage:number,stages:number,limit:number,reason?:string,next_at?:number}
  staging?:{files:number,bytes:number,total_bytes:number,reused_bytes:number,remaining_ms?:number}
  created?:string;timing?:{prepare_ms?:number,total_ms?:number};live_key?:string
  native_terminal?:boolean;can_native_attach?:boolean;native_attached?:boolean
  can_after_reply?:boolean;can_steer_live?:boolean;after_reply_id?:string
  can_reopen?:boolean;can_upgrade?:boolean
  reopen_blocked?:string
  reopen_limits?:('timeout'|'max_turns'|'token_budget')[]
  workspace_sync?:WorkspaceSync
  copy_report?:CopyReport
  project_proposal?:ProjectProposal
  bucket?:Bucket; record_version?:number
  auto_destinations?:string[];job_id:string; task:string; revision:number; event:number; live:boolean; reply?:number
  usage:Record<string,number|string|boolean>; interactions?:number; preview_text?:string
  history?:string[]; activity?:string[]; preview?:string; answer?:string; showing_previous?:boolean
  partial_text?:string; queue?:Message[]; draft?:Message; error?:string; export_error?:string
  inputs?:{file:string,bytes:number,sha256:string,text:boolean}[]
  command_review?:{rules_digest?:string;rules?:string;pending?:{digest:string;execution_id:string;argv:string[];seconds:number;cwd?:string;matched:boolean}}
  config_snapshot?:Data
  process_settings?:{pending:string[];restart:boolean}
  task_scope?:{access:string;fallback:boolean;approved_providers:string[];timeout?:number;token_budget?:number;token_reservation?:number;max_turns?:number}
  backup?:string
  scope_conflict?:string
  workspace_notice?:string
  instruction_files?:string[];instruction_issue?:string;extension_issues?:{id:string;reason:string}[]
  rebuild?:{at:number;changed:number;blocked?:string;review?:boolean;uncertain?:boolean;pending?:number;source?:string}
  recovery_files?:{at:number;point:string;changed:number;uncertain?:boolean;excluded?:Exclusions}
  manifest?:string;partial_manifest?:string;excluded?:Exclusions;artifacts_enabled?:boolean
  decision?:{decision:'accepted'|'changes_requested';event:number;reply:number;at:string;proof:string}
  recorded_check?:{event:number;at:string;digest:string;verified:boolean;tests_passed:boolean}
  dependencies?:{requirement:string;changed:boolean;items:{id:string;status:string;reason?:string;reply:number;receipt?:number;paused?:boolean;stuck?:boolean}[]}
  previous_stage?:{id:string;reply:number}
  next_stages?:{id:string;reply:number;assistant_id:string;provider:string;role:string;current:boolean;status:string}[]
  review_of?:{id:string;reply:number}
  reviews?:{id:string;reply:number;assistant_id:string;provider:string;current:boolean;status:string}[]
  permission_notice?:{alternative:string,allowed:string[],replanned:boolean,executed?:boolean|null,message?:string,reason?:string}
  tool_status?:{version:number,enabled:string[],pending:string[],connected:boolean,terminal:string,adapter?:string,declared:string[],
    code_entries?:{name:string,call_type:string}[],
    native_exec?:boolean,dynamic_steps?:boolean,parallel_steps?:boolean,command_running:boolean,reload?:{state:string,message?:string},requested:{list_files:boolean,read_file:boolean,write_file:boolean,run:string,web_search:boolean},
    effective:{list_files:boolean,read_file:boolean,write_file:boolean,run:string,web_search:boolean},
    last_denial?:{tool:string,stage:string,message:string,reason:string,alternative:string,executed:boolean|null}}
  sandbox?:{memory_gib:number,loopback:boolean}
  site?:string; level?:string; can_bind?:boolean; bundle?:string; tools?:string[]; scope?:string; network?:string; exit_ok?:boolean
  retry?:RetryNotice; limit?:{kind:string;retry_after:number;scope?:string}
  files?:{file:string;bytes:number;status:string;sha256:string}[]; patch?:string;patch_sha256?:string;patch_skipped?:number
  from?:{id:string}; handoff?:{id:string}; transfer_error?:string; generation?:number
  saved?:boolean; paused?:boolean; turnId?:string; capabilities?:Data; plan?:string[]
  window?:number; threshold?:number; reminder?:boolean
  terminal_snapshot?:{data:string; generation:number; seq:number}
  approvals?:unknown[]; tests?:unknown[]; backend?:string; legacy?:boolean; restorable?:boolean
}
export type Lease = {owner:string; generation:number; expiresAt:number}
export const isRecord = (v:unknown):v is Data => !!v && typeof v==='object' && !Array.isArray(v)
export const validId = (id:string) => /^[a-z0-9_-]{1,128}$/i.test(id)
export const ended = (s:string) => ['cancelled','completed','closed','archived','failed'].includes(s)
export const pending = (s:string) => ['awaiting_confirmation','awaiting_approval','interrupted','paused','failed','uncertain','waiting_approval'].includes(s)
export const idle = (s:string) => ['answered','interrupted'].includes(s)
export const active = (s:string) => !ended(s) && !['sleeping','hibernating','answered'].includes(s)
export const direct = (d:Detail) => d.live && !d.native_attached && (d.status==='answered'||d.status==='interrupted'&&d.awaiting_input===true) && !d.paused && !d.retry && !d.legacy && !d.scope_conflict
export const restorable=(d:Detail)=>!d.live && d.restorable===true && (d.status==='answered'||d.status==='sleeping') && !d.paused && !d.legacy && !d.scope_conflict
export const upgradeOnSend=(d:Detail)=>d.can_upgrade===true&&!d.live&&!d.paused&&!d.scope_conflict&&!queue(d).length
export const afterReply=(d:Detail,text:string,lease?:Lease)=>d.can_after_reply===true&&d.live&&d.backend==='codex'&&
  d.status==='running'&&!d.paused&&!d.retry&&!d.legacy&&!d.scope_conflict&&!d.native_attached&&!lease&&
  !queue(d).length&&!/^\s*[!/]/.test(text)
export function queue(d:Detail) {
  const entries = [...(d.queue ?? [])]
  if (d.draft && !entries.some(m=>m.id===d.draft!.id)) entries.unshift(d.draft)
  return entries
}
export function credentials(lease?:Lease, now=Date.now()) {
  if (lease && Number.isSafeInteger(lease.generation) && lease.generation>=0 &&
      lease.owner && Number.isFinite(lease.expiresAt) && lease.expiresAt>now)
    return {owner:lease.owner,generation:lease.generation}
}
export function draft(d:Detail,text:string,lease?:Lease,messageId?:string) {
  if (!(direct(d)||restorable(d)) || !text.trim() || text.length>8000) throw Error('当前不能直接发送')
  const auth=credentials(lease)
  if (lease && !auth) throw Error('控制权已过期，请重新核对')
  if (queue(d).length && (queue(d)[0].delivery_state || queue(d)[0].id!==messageId) || messageId && !queue(d).some(m=>m.id===messageId && m.message===text))
    throw Error('队列已变化，请核对消息')
  return {id:d.job_id,text,expected_version:d.event,...(messageId?{messageId}:{}),...auth}
}

// Limit HTTP calls to the current panel instance. Never retry a write on transport failure.
type Route='renderFile'|'storage'|'shutdown'|'list'|'detail'|'confirm'|'new'|'bind'|'screen'|'keys'|'control'|'draft'|'close'|'cancel'|'action'|'effort'|'rebuild'|'recover'|'progress'|'attach'
export class UnconfirmedResponse extends Error {}
export async function post<T=Data>(route:Route, body:Data={}, upload?:Blob, cancel?:AbortSignal):Promise<T> {
  if(upload&&route!=='new'&&route!=='bind')throw Error('仅可提交任务副本')
  const raw=upload?'':JSON.stringify(body)
  if (raw.length>(route==='new'||route==='bind'?12*1024*1024:route==='action'?(body.action==='local_workspace'?16*1024*1024:262144):65536)) throw Error('输入超过面板长度限制')
  const timeout=AbortSignal.timeout(
    upload?120000:route==='detail'?60000:
    route==='action'&&body.action==='local_images'?3600000:
    route==='action'&&body.action==='local_render'?90000:
    route==='storage'?(body.op==='apply'?3600000:body.op==='pick'?190000:60000):
    route==='action'&&(body.action==='local_workspace'||body.action==='local_workspace_sync'||body.action==='local_collection')?(body.op==='pick'?190000:3600000):
    route==='action'&&['local_rebuild_preview','local_reopen'].includes(String(body.action))||route==='rebuild'||route==='recover'?3600000:
    route==='attach'?180000:
    route==='action'&&body.action==='local_disk'?(body.op==='prune'?300000:60000):
    route==='action'&&['local_environment','local_doctor','local_site_catalog'].includes(String(body.action))?40000:15000)
  let response:Response,result:unknown
  try {
    response=await fetch('./'+route,{
      method:'POST', mode:'same-origin', credentials:'same-origin', redirect:'error',
      headers:{'Content-Type':upload?'application/octet-stream':'application/json'},body:upload??raw,
      signal:cancel?AbortSignal.any([timeout,cancel]):timeout
    })
    result=await response.json()
  } catch(error) {
    // A lost reply says nothing about whether the server committed a write.
    if(!cancel?.aborted && error instanceof Error &&
        ['TypeError','SyntaxError','AbortError','TimeoutError'].includes(error.name))
      throw new UnconfirmedResponse('尚未收到完整回执，操作结果未知')
    throw error
  }
  if (!response.ok || !isRecord(result) || result.ok===false || result.isError===true ||
      (typeof result.error==='string' && result.error && !result.job_id))
    throw Error(isRecord(result) && typeof result.error==='string' ? result.error : `面板请求异常（${response.status}）`)
  if(result.copy_review&&(route==='new'||route==='bind'||route==='action'&&['local_workspace','local_workspace_sync'].includes(String(body.action)))){
    if(body.copy_choice)throw Error('文件已变化，请重新核对清单')
    const copy_choice=await confirmCopy(result.copy_review as CopyReview,cancel)
    return post<T>(route,{...body,copy_choice},upload?await reviewedUpload(upload,copy_choice):undefined,cancel)
  }
  return result as T
}
export function validateDetail(d:Detail,id:string) {
  if (d.job_id!==id || typeof d.status!=='string' || typeof d.task!=='string' || !isRecord(d.usage) ||
      !d.legacy&&(!Number.isSafeInteger(d.event)||d.event<0||!Number.isSafeInteger(d.revision)||d.revision<1))
    throw Error('详情与当前任务不匹配')
  return d
}
export async function acknowledge(route:Route,body:Data) {
  if ((await post(route,body)).ok!==true) throw Error('未收到操作回执，请核对状态')
}
export const action=(name:string,params:Data={})=>post('action',{...params,action:name})

export function mergeJobs(old:Job[],page:Job[],first:boolean) {
  const rows=new Map((first?page:old).map(r=>[r.id,r]))
  for(const row of first?old:page)if(!first||!rows.has(row.id))rows.set(row.id,row)
  return [...rows.values()]
}
// Keep the pages the user explicitly loaded. A refreshed first page must
// neither collect every past row nor count a pinned draft as a server offset.
export class JobPages {
  private history=new Set<string>()
  offset=0
  more=false
  forget(old:Job[],id:string){
    const index=old.findIndex(row=>row.id===id)
    if(index>=0&&index<this.offset)this.offset--
    this.history.delete(id)
    if(index>=0)old.splice(index,1)
  }
  merge(old:Job[],page:Page,append:boolean,pinned:Set<string>,size:number) {
    const incoming=page.jobs.map(row=>({...row,demo:page.demo===true}))
    const prefix=old.slice(0,this.offset)
    const more=page.hasMore??(page.total!==undefined?
      (append?this.offset:0)+incoming.length<page.total:incoming.length===size)
    if(append) {
      const loaded=mergeJobs(prefix,incoming,false)
      this.offset=loaded.length
      this.more=more
      for(const row of loaded)this.history.add(row.id)
      return mergeJobs(old,loaded,true)
    }
    const prior=new Set(prefix.map(r=>r.id))
    const joined=incoming.some(r=>prior.has(r.id))
    const rows=mergeJobs(old,incoming,true)
    this.offset=incoming.length
    // Only advance past contiguous history. A burst of new rows can leave
    // a gap between the fresh head and the pages already on screen.
    while(joined&&this.offset<rows.length&&prior.has(rows[this.offset].id)&&this.history.has(rows[this.offset].id))
      this.offset++
    const complete=joined&&!this.more&&this.offset===prior.size+incoming.filter(r=>!prior.has(r.id)).length
    this.more=more&&!complete
    return rows.filter((row,i)=>i<this.offset||this.history.has(row.id)||pinned.has(row.id))
  }
}
export function visibleRange(length:number,top:number,height:number) {
  const start=Math.max(0,Math.min(length-1,Math.floor(top/74)-4))
  return {start,end:Math.min(length,start+Math.ceil(height/74)+9)}
}
export function countdown(nextAt:number,now=Date.now()) {
  return nextAt>now ? Math.ceil((nextAt-now)/1000)+' 秒后重试' : '等待服务更新'
}
export function onUpdate(raw:string,receive:(id:string,event:number)=>void) {
  try {
    const data=JSON.parse(raw)
    if (typeof data?.id==='string' && validId(data.id) && Number.isSafeInteger(data.event))
      receive(data.id,data.event)
  } catch { /* Snapshot reconciliation covers invalid or dropped SSE frames. */ }
}
